// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { TuiHookEvent } from "../../src/tui-hooks/events.ts";
import { expireCard, initialHookState, reduce, type HookLiveState } from "../../src/tui-hooks/state.ts";

// The hook→state reducer (GH-7 plan §2.3): pure, idempotent, out-of-order safe. It derives the runtime base state
// (`running` / `needs_input` / `idle`) plus one display-only permission card; `attached` is never part of it. It does
// not publish `exited` itself (the manager's one exit path does) but reports a real SessionEnd as an effect.

const now = 1_000;
const newId = () => "card-1";
const ctx = { now, newId };
const ev = (kind: TuiHookEvent["kind"], extra: Partial<TuiHookEvent> = {}): TuiHookEvent => ({ kind, promptId: "p1", ...extra });
const run = (prev: HookLiveState, e: TuiHookEvent) => reduce(prev, e, ctx);
const start = (extra: Partial<TuiHookEvent> = {}) => run(initialHookState(), ev("SessionStart", { source: "startup", ...extra }));

describe("SessionStart", () => {
  it("enters running, adopts the hook's session and transcript, and clears a stale card", () => {
    const prev: HookLiveState = { live: "needs_input", card: { cardId: "old", tool: "Bash", summary: "Bash: x" } };
    const { next, effect } = run(prev, ev("SessionStart", { source: "startup", sessionId: "s-new", transcriptPath: "/t.jsonl" }));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("started");
    expect(next.card).toBeUndefined();
    expect(effect.adopt).toEqual({ claudeSessionId: "s-new", transcriptPath: "/t.jsonl" });
    expect(effect.resolveCard).toEqual({ cardId: "old", decision: "timeout" });
    expect(effect.state).toBe("running");
    expect(effect.exited).toBeUndefined();
  });

  it("a /clear start resets the title and the transcript, and keeps the session running", () => {
    const { next, effect } = run(initialHookState(), ev("SessionStart", { source: "clear", sessionId: "s2", transcriptPath: "/t2.jsonl", cwd: "/repo/slug" }));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("cleared");
    expect(effect.adopt).toEqual({ claudeSessionId: "s2", transcriptPath: "/t2.jsonl" });
    expect(effect.titleReset).toBe("slug");
    expect(effect.transcriptChanged).toBe(true);
    expect(effect.exited).toBeUndefined();
  });
});

describe("turn events", () => {
  it("UserPromptSubmit runs the turn and closes an open card as timeout", () => {
    const prev: HookLiveState = { live: "needs_input", card: { cardId: "c", tool: "Bash", summary: "Bash: x" } };
    const { next, effect } = run(prev, ev("UserPromptSubmit"));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("prompt");
    expect(next.card).toBeUndefined();
    expect(effect.resolveCard).toEqual({ cardId: "c", decision: "timeout" });
  });

  it("PreToolUse shows the tool's summary; a late one for a stopped prompt is ignored", () => {
    const { next } = run(initialHookState(), ev("PreToolUse", { toolName: "Bash", summary: "Bash: echo hi" }));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("Bash: echo hi");

    const stopped = run(initialHookState(), ev("Stop", { promptId: "p1" })).next;
    const late = run(stopped, ev("PreToolUse", { promptId: "p1", toolName: "Bash", summary: "late" }));
    expect(late.next).toBe(stopped);
    expect(late.changed).toBe(false);
  });

  it("PreToolUse arriving after PermissionRequest keeps needs_input (the TUI dialog is still open)", () => {
    // A2 on the real CLI: the async PreToolUse command hook can land after the PermissionRequest HTTP hook.
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x" })).next;
    const pre = run(open, ev("PreToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(pre.next).toBe(open);
    expect(pre.next.live).toBe("needs_input");
    expect(pre.changed).toBe(false);
    // The tool running ends the wait.
    const done = run(pre.next, ev("PostToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(done.next.live).toBe("running");
    expect(done.effect.resolveCard?.decision).toBe("allow");
  });
});

describe("PermissionRequest and the card", () => {
  it("opens one display-only card and needs_input; a second request closes the first as timeout", () => {
    const first = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x", toolInput: { command: "touch /tmp/x" } }));
    expect(first.next.live).toBe("needs_input");
    expect(first.next.card).toMatchObject({ cardId: "card-1", tool: "Bash", summary: "Bash: touch /tmp/x", requestedAt: now, input: { command: "touch /tmp/x" } });
    expect(first.effect.openCard).toEqual(first.next.card);

    const second = run(first.next, ev("PermissionRequest", { toolName: "Read", summary: "Read: /x" }));
    expect(second.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(second.next.card!.tool).toBe("Read");
  });

  it("PostToolUse allows the open card (the tool ran) and returns to running; PostToolUseFailure does too", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const done = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: x" }));
    expect(done.next.live).toBe("running");
    expect(done.next.card).toBeUndefined();
    expect(done.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
    expect(done.next.activity).toBe("Bash: x done");

    const failed = run(open, ev("PostToolUseFailure", { toolName: "Bash", summary: "Bash: x" }));
    expect(failed.next.live).toBe("running");
    expect(failed.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
    expect(failed.next.activity).toBe("Bash: x failed");
  });

  it("PermissionDenied resolves the open card as deny and returns to running (A6)", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" })).next;
    const denied = run(open, ev("PermissionDenied", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" }));
    expect(denied.next.live).toBe("running");
    expect(denied.next.card).toBeUndefined();
    expect(denied.effect.resolveCard).toEqual({ cardId: "card-1", decision: "deny" });
    expect(denied.next.activity).toBe("Bash: rm -rf /tmp/x denied");
    // PostToolUseFailure is never a denial.
    expect(run(open, ev("PostToolUseFailure", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" })).effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
  });

  it("a PostToolUse of another tool (or another call of the same tool) leaves the open card alone", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x" })).next;
    const other = run(open, ev("PostToolUse", { toolName: "Read", summary: "Read: /repo/a.ts" }));
    expect(other.next).toBe(open);
    expect(other.changed).toBe(false);
    expect(other.effect.resolveCard).toBeUndefined();
    // A parallel Bash call with a different input is not the card's call either.
    const parallel = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: echo other" }));
    expect(parallel.next).toBe(open);
    // The card's own call still resolves it.
    const mine = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(mine.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
  });

  it("the 5 s TTL closes the card as timeout but keeps needs_input (the TUI dialog may still be open)", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const expired = expireCard(open);
    expect(expired.next.card).toBeUndefined();
    expect(expired.next.live).toBe("needs_input");
    expect(expired.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(expireCard(expired.next).changed).toBe(false);
  });
});

describe("Notification", () => {
  it("idle_prompt makes a session that never ran a turn idle (the fresh pane at its prompt)", () => {
    const started = run(initialHookState(), ev("SessionStart", { source: "startup" }));
    expect(started.next.live).toBe("running");
    const { next, effect } = run(started.next, ev("Notification", { notificationType: "idle_prompt" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBeUndefined();
    expect(effect.state).toBe("idle");
  });

  it("another notification type changes nothing, and a running turn stays running", () => {
    const running = run(run(initialHookState(), ev("UserPromptSubmit")).next, ev("Notification", { notificationType: "permission_prompt" }));
    expect(running.changed).toBe(false);
    expect(running.next.live).toBe("running");
  });
});

describe("Stop, SubagentStop and SessionEnd", () => {
  it("Stop is idle, clears activity and remembers the prompt for the late-hook guard", () => {
    const prev = run(initialHookState(), ev("PreToolUse", { summary: "Bash: x" })).next;
    const { next, effect } = run(prev, ev("Stop", { promptId: "p9" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBeUndefined();
    expect(next.stoppedPromptId).toBe("p9");
    expect(effect.activity).toBeNull();
  });

  it("SubagentStop is idle with the subagent activity", () => {
    const { next } = run(initialHookState(), ev("SubagentStop"));
    expect(next.live).toBe("idle");
    expect(next.activity).toBe("subagent done");
  });

  it("SessionEnd reason clear/resume does not exit or change the state; a missing/unknown reason is not an exit either", () => {
    const prev = run(initialHookState(), ev("PreToolUse", { summary: "Bash: x" })).next;
    for (const reason of ["clear", "resume", undefined, "future"]) {
      const r = run(prev, ev("SessionEnd", { reason }));
      expect(r.effect.exited).toBeUndefined();
      expect(r.next).toBe(prev);
      expect(r.changed).toBe(false);
    }
  });

  it("a real SessionEnd exits and closes a needs_input card as timeout", () => {
    const prev = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const { next, effect } = run(prev, ev("SessionEnd", { reason: "other" }));
    expect(effect.exited).toBe(true);
    expect(effect.state).toBe("exited");
    expect(effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(next.card).toBeUndefined();
    expect(next.live).toBe("needs_input"); // the manager publishes exited; the reducer does not invent the base state
  });

  it("is idempotent: a repeated Stop or PermissionRequest is the same state and no change", () => {
    const stop = run(initialHookState(), ev("Stop", { promptId: "p1" }));
    const again = run(stop.next, ev("Stop", { promptId: "p1" }));
    expect(again.changed).toBe(false);
    expect(again.next).toBe(stop.next);

    const card = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" }));
    // A repeat with a fresh generated id is a new request; the one-card rule closes the old one explicitly.
    const repeat = run(card.next, ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" }));
    expect(repeat.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
  });
});

it("never carries an attached state (the overlay lives outside the reducer)", () => {
  const { next } = start();
  expect("attached" in next).toBe(false);
});
