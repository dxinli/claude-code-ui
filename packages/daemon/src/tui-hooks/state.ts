// The hook→state reducer (GH-7 plan §2.3): pure, idempotent and out-of-order safe. It derives the runtime base state
// (`running` / `needs_input` / `idle`) and at most one display-only permission card. It never holds `attached` (that is the
// manager's overlay) and never publishes `exited` itself: a real SessionEnd is reported as an effect for the manager's one
// exit path, so `SessionEnd reason=clear|resume` cannot exit the pane.
import type { PermissionCard } from "@claude-ui/protocol";
import { isExitReason, type TuiHookEvent } from "./events.ts";

export type HookLive = "running" | "needs_input" | "idle";

/** The runtime base state of one TUI session (never persisted; the registry keeps M1's running/exited). */
export type HookLiveState = {
  live: HookLive;
  /** The latest activity line; undefined = none. */
  activity?: string;
  /** The one open display-only permission card. */
  card?: PermissionCard;
  /** The prompt id of the current turn (for the late-hook guard). */
  promptId?: string;
  /** The prompt id a Stop ended: a PreToolUse of that prompt arriving late is ignored. */
  stoppedPromptId?: string;
};

export const initialHookState = (): HookLiveState => ({ live: "running" });

/** What the manager does after a reduction besides storing `next`. */
export type HookEffect = {
  /** The base state to broadcast (a real SessionEnd reports "exited"; the manager still finalizes). */
  state?: "running" | "needs_input" | "idle" | "exited";
  /** The activity to broadcast; null clears it (undefined = not part of this event). */
  activity?: string | null;
  openCard?: PermissionCard;
  resolveCard?: { cardId: string; decision: "allow" | "deny" | "timeout" };
  /** Adopt the hook's authoritative Claude Session ID / transcript path (immediate /clear drift). */
  adopt?: { claudeSessionId: string; transcriptPath?: string };
  /** Reset the title to the cwd's basename (SessionStart source=clear). */
  titleReset?: string;
  transcriptChanged?: boolean;
  /** A SessionEnd with a real reason: the manager's exit path runs. */
  exited?: boolean;
};

export type ReduceResult = { next: HookLiveState; effect: HookEffect; changed: boolean };

export type ReduceContext = { now: number; newId: () => string };

const same = (a: HookLiveState, b: HookLiveState) => a.live === b.live && a.activity === b.activity && a.card?.cardId === b.card?.cardId;

const basename = (cwd: string | undefined) => (cwd ? (cwd.split("/").filter(Boolean).pop() ?? cwd) : undefined);

/** Resolve the open card as `decision` (the reducer keeps the rest of the state). */
const closeCard = (prev: HookLiveState, decision: "allow" | "deny" | "timeout"): { next: HookLiveState; effect: HookEffect } =>
  prev.card ? { next: { ...prev, card: undefined }, effect: { resolveCard: { cardId: prev.card.cardId, decision } } } : { next: prev, effect: {} };

/** Reduce one accepted hook event. `{ next: prev, changed: false }` is a no-op (a late or idempotent event). */
export function reduce(prev: HookLiveState, ev: TuiHookEvent, ctx: ReduceContext): ReduceResult {
  switch (ev.kind) {
    case "SessionStart": {
      const cleared = ev.source === "clear";
      let next: HookLiveState = { live: "running", activity: cleared ? "cleared" : "started" };
      const effect: HookEffect = { state: "running", activity: next.activity };
      if (prev.card) {
        effect.resolveCard = { cardId: prev.card.cardId, decision: "timeout" };
      }
      if (ev.sessionId) effect.adopt = { claudeSessionId: ev.sessionId, ...(ev.transcriptPath !== undefined && { transcriptPath: ev.transcriptPath }) };
      if (cleared) {
        const title = basename(ev.cwd);
        if (title) effect.titleReset = title;
        effect.transcriptChanged = true;
      }
      next = { ...next };
      return { next, effect, changed: !same(prev, next) || !!effect.resolveCard || !!effect.adopt };
    }

    case "UserPromptSubmit": {
      const closed = closeCard(prev, "timeout");
      const next: HookLiveState = { ...closed.next, live: "running", activity: "prompt", ...(ev.promptId !== undefined && { promptId: ev.promptId }) };
      return { next, effect: { ...closed.effect, state: "running", activity: "prompt" }, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "PreToolUse": {
      // The async command hook can arrive after Stop (R5): a tool of the stopped prompt is stale, not a new turn.
      if (ev.promptId !== undefined && prev.stoppedPromptId !== undefined && ev.promptId === prev.stoppedPromptId) return { next: prev, effect: {}, changed: false };
      // Observed on the real CLI (A2): PreToolUse can arrive AFTER PermissionRequest while the TUI's dialog is still
      // open. The dialog owns the answer, so the base state stays needs_input (the card and its TTL do not change).
      if (prev.card) return { next: prev, effect: {}, changed: false };
      const activity = ev.summary ?? ev.toolName ?? "tool";
      const next: HookLiveState = { ...prev, live: "running", activity };
      return { next, effect: { state: "running", activity }, changed: !same(prev, next) };
    }

    case "PermissionRequest": {
      const closed = closeCard(prev, "timeout");
      const card: PermissionCard = {
        cardId: ctx.newId(),
        tool: ev.toolName ?? "tool",
        summary: ev.summary ?? ev.toolName ?? "tool",
        requestedAt: ctx.now,
        ...(ev.toolInput !== undefined && { input: ev.toolInput }),
      };
      const activity = ev.toolName ? `${ev.toolName} needs input` : "needs input";
      const next: HookLiveState = { ...closed.next, live: "needs_input", activity, card };
      return { next, effect: { ...closed.effect, state: "needs_input", activity, openCard: card }, changed: true };
    }

    case "PermissionDenied": {
      // The CLI's own answer: the tool was denied (the TUI dialog or a rule). It resolves the display-only card as
      // `deny` and returns the sidebar to running. PostToolUseFailure is a tool run that failed, never a denial: it is
      // deliberately not mapped here. If an older CLI never emits PermissionDenied, the card TTL closes it as `timeout`.
      const closed = closeCard(prev, "deny");
      const activity = `${ev.summary ?? ev.toolName ?? "tool"} denied`;
      const next: HookLiveState = { ...closed.next, live: "running", activity };
      return { next, effect: { ...closed.effect, state: "running", activity }, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "PostToolUse":
    case "PostToolUseFailure": {
      // A background/subagent PostToolUse for another tool must not close this session's card. The hook summary is built
      // from the same tool input as the card, so a differing summary is a different call (parallel calls of one tool).
      const card = prev.card;
      if (card && ev.toolName !== undefined && (card.tool !== ev.toolName || (ev.summary !== undefined && card.summary !== ev.summary))) return { next: prev, effect: {}, changed: false };
      const closed = closeCard(prev, "allow");
      const activity = `${ev.summary ?? ev.toolName ?? "tool"} ${ev.kind === "PostToolUse" ? "done" : "failed"}`;
      const next: HookLiveState = { ...closed.next, live: "running", activity };
      return { next, effect: { ...closed.effect, state: "running", activity }, changed: !same(prev, next) || !!closed.effect.resolveCard };
    }

    case "Stop": {
      const closed = closeCard(prev, "timeout");
      const next: HookLiveState = { ...closed.next, live: "idle", activity: undefined, ...(ev.promptId !== undefined && { stoppedPromptId: ev.promptId }) };
      const effect: HookEffect = { ...closed.effect, state: "idle", activity: null };
      const changed = !same(prev, next) || !!closed.effect.resolveCard;
      return { next: changed ? next : prev, effect, changed };
    }

    case "SubagentStop": {
      const next: HookLiveState = { ...prev, live: "idle", activity: "subagent done" };
      return { next, effect: { state: "idle", activity: "subagent done" }, changed: !same(prev, next) };
    }

    case "Notification": {
      // `idle_prompt`: the CLI finished and waits for the user's next input. It is the only signal a TUI session that never
      // ran a turn has of its own idleness (Stop only comes after a turn), and the reason a fresh session used to spin.
      if (ev.notificationType !== "idle_prompt") return { next: prev, effect: {}, changed: false };
      if (prev.live === "idle" && prev.activity === undefined) return { next: prev, effect: {}, changed: false };
      return { next: { ...prev, live: "idle", activity: undefined }, effect: { state: "idle", activity: null }, changed: true };
    }

    case "SessionEnd": {
      if (!isExitReason(ev.reason)) return { next: prev, effect: {}, changed: false };
      const closed = closeCard(prev, "timeout");
      return { next: closed.next, effect: { ...closed.effect, state: "exited", exited: true }, changed: true };
    }
  }
}

/** The 5 s card TTL (matches the CLI's PermissionRequest HTTP timeout): close the card as timeout, keep needs_input. */
export function expireCard(prev: HookLiveState): ReduceResult {
  const closed = closeCard(prev, "timeout");
  return { next: closed.next, effect: closed.effect, changed: !!closed.effect.resolveCard };
}
