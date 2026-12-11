// The startup reconcile (ADR-0002, DESIGN section 5): what the registry and tmux reality say, as a pure decision
// table (plan section 2, rows 1-10). `decide` classifies every registry row and every `ccui_*` tmux session without
// touching fs or tmux; the manager applies the plans (rebuild runtime, kill a tombstone, adopt, prune).
// Only `ccui_*` sessions are ever looked at (a foreign tmux session is never touched).
import { randomUUID } from "node:crypto";
import { UUID } from "../claude-catalogue.ts";
import type { TuiMeta } from "./registry.ts";

/** A tmux session's session name (derived, never stored twice). */
export const tmuxNameOf = (sessionId: string): string => `ccui_${sessionId}`;

/** One `ccui_*` tmux session as the reconcile probe sees it. */
export type PaneInfo = { dead: boolean; exitCode?: number; cwd: string; command: string };

/** The prune's measure: an exited row older than this is cleaned at startup. */
export const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

/** One classified row or orphan: what the manager does with it. */
export type Plan =
  /** Row 1: tmux alive, pane alive: rebuild the runtime, state running. */
  | { kind: "live"; sessionId: string; meta: TuiMeta }
  /** Row 2: dead pane tombstone: record its exit code, kill it, state exited. */
  | { kind: "dead"; sessionId: string; exitCode: number | undefined }
  /** Rows 3/4/10: tmux name absent or the cwd is no longer usable: state exited, no kill. */
  | { kind: "gone"; sessionId: string; exitCode: number | undefined }
  /** Row 5: a live `ccui_*` with no registry row: adopt it as a running session. */
  | { kind: "adopt"; sessionId: string; cwd: string; pane: PaneInfo }
  /** Row 6: an orphan in a forbidden cwd: kill it, nothing is listed. */
  | { kind: "refuse"; tmuxName: string; cwd: string }
  /** Row 8: an exited row older than 7 days: remove it (and kill a leftover tombstone). */
  | { kind: "prune"; sessionId: string };

export type DecideOptions = {
  now: number;
  /** Whether a remembered cwd is still a usable working directory (exists, inside the allowlisted roots). */
  cwdOk?: (cwd: string) => boolean;
  /** A fresh Session ID for an orphan whose tmux name is not `ccui_<uuid>`. */
  newId?: () => string;
};

/** The startup plan for every registry row and every live `ccui_*` name (rows 1-10 of the decision table). */
export function decide(entries: readonly TuiMeta[], live: ReadonlyMap<string, PaneInfo>, o: DecideOptions): Plan[] {
  const cwdOk = o.cwdOk ?? (() => true);
  const newId = o.newId ?? randomUUID;
  const plans: Plan[] = [];
  const known = new Set<string>();
  for (const e of entries) {
    known.add(tmuxNameOf(e.sessionId));
    // Row 8 before any tmux call: a stale exited row is pruned; its tombstone, if still there, is killed by the apply.
    // Measure: exitedAt; an exited row without it is measured from createdAt (the time it could have exited).
    if (e.state === "exited" && o.now - (e.exitedAt ?? e.createdAt) > SEVEN_DAYS) {
      plans.push({ kind: "prune", sessionId: e.sessionId });
      continue;
    }
    const pane = live.get(tmuxNameOf(e.sessionId));
    // Rows 3 and 10: the tmux name is absent (or there is no tmux server at all).
    if (!pane) {
      plans.push({ kind: "gone", sessionId: e.sessionId, exitCode: e.state === "exited" ? e.exitCode : undefined });
      continue;
    }
    // Row 2: a dead pane leaves a tombstone (remain-on-exit): its exit code, then it is cleaned.
    if (pane.dead) {
      plans.push({ kind: "dead", sessionId: e.sessionId, exitCode: pane.exitCode ?? (e.state === "exited" ? e.exitCode : undefined) });
      continue;
    }
    // Row 4: the cwd is gone or outside the roots: never adopt it back.
    if (!cwdOk(e.cwd)) {
      plans.push({ kind: "gone", sessionId: e.sessionId, exitCode: undefined });
      continue;
    }
    plans.push({ kind: "live", sessionId: e.sessionId, meta: e });
  }
  // Orphans: live ccui_* sessions no row knows (row 5; row 6 refuses a forbidden cwd; row 7 never touches others).
  for (const [name, pane] of live) {
    if (!name.startsWith("ccui_") || known.has(name)) continue;
    if (!cwdOk(pane.cwd)) {
      plans.push({ kind: "refuse", tmuxName: name, cwd: pane.cwd });
      continue;
    }
    const id = name.slice("ccui_".length);
    plans.push({ kind: "adopt", sessionId: UUID.test(id) ? id : newId(), cwd: pane.cwd, pane });
  }
  return plans;
}
