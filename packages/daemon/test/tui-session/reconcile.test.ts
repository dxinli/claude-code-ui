// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { decide, SEVEN_DAYS, tmuxNameOf, type PaneInfo } from "../../src/tui-session/reconcile.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";

// The startup reconcile decision table (plan section 2, rows 1-10) as a pure function: every registry row and every
// ccui_* tmux session classified without fs or tmux. A wrong call loses a live session or leaves a dead tombstone.

const ID = "11111111-2222-3333-4444-555555555555";
const CLAUDE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const entry = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, claudeSessionId: CLAUDE, name: "demo", cwd: "/repo", createdAt: 1_000, state: "running", ...o });
const pane = (o: Partial<PaneInfo> = {}): PaneInfo => ({ dead: false, cwd: "/repo", command: "claude", ...o });
const live = (...items: [string, PaneInfo][]) => new Map(items);
const NOW = 100 * SEVEN_DAYS;

describe("decide: a registry row against tmux reality", () => {
  it("row 1: a live pane rebuilds the runtime, unchanged state", () => {
    expect(decide([entry()], live([tmuxNameOf(ID), pane()]), { now: NOW })).toEqual([{ kind: "live", sessionId: ID, meta: entry() }]);
  });

  it("row 2: a dead pane is a tombstone with its exit code", () => {
    expect(decide([entry()], live([tmuxNameOf(ID), pane({ dead: true, exitCode: 7 })]), { now: NOW })).toEqual([{ kind: "dead", sessionId: ID, exitCode: 7 }]);
    // A dead pane whose status is unknown keeps the row's last known code, if any.
    expect(decide([entry({ exitCode: 3 })], live([tmuxNameOf(ID), pane({ dead: true, exitCode: 5 })]), { now: NOW })).toEqual([{ kind: "dead", sessionId: ID, exitCode: 5 }]);
  });

  it("row 3: an absent tmux name is gone (exited, no kill)", () => {
    expect(decide([entry({ createdAt: NOW - 1_000, state: "exited", exitCode: 4 })], live(), { now: NOW })).toEqual([{ kind: "gone", sessionId: ID, exitCode: 4 }]);
    expect(decide([entry({ createdAt: NOW - 1_000 })], live(), { now: NOW })).toEqual([{ kind: "gone", sessionId: ID, exitCode: undefined }]);
  });

  it("row 4: an entry whose cwd is gone or outside the roots is gone, never adopted back", () => {
    const goneCwd = (cwd: string) => cwd !== "/repo";
    expect(decide([entry()], live([tmuxNameOf(ID), pane()]), { now: NOW, cwdOk: goneCwd })).toEqual([{ kind: "gone", sessionId: ID, exitCode: undefined }]);
  });

  it("row 9: a running row is never pruned, however old; row 8: an exited row older than 7 days is", () => {
    const old = { createdAt: 1, exitedAt: 1 };
    expect(decide([entry({ ...old, state: "running" })], live(), { now: NOW })).toEqual([{ kind: "gone", sessionId: ID, exitCode: undefined }]);
    expect(decide([entry({ ...old, state: "exited" })], live(), { now: NOW })).toEqual([{ kind: "prune", sessionId: ID }]);
    // A tombstone still in tmux is cleaned too.
    expect(decide([entry({ ...old, state: "exited" })], live([tmuxNameOf(ID), pane({ dead: true })]), { now: NOW })).toEqual([{ kind: "prune", sessionId: ID }]);
    // An exited row newer than 7 days stays (as gone when its tmux is absent).
    expect(decide([entry({ createdAt: NOW - 1_000, exitedAt: NOW - 1_000, state: "exited" })], live(), { now: NOW })).toEqual([{ kind: "gone", sessionId: ID, exitCode: undefined }]);
  });

  it("row 8 fallback: an exited row without exitedAt is measured from createdAt", () => {
    // Created 6 days ago (no exitedAt): not stale yet.
    expect(decide([entry({ createdAt: NOW - 6 * 24 * 60 * 60 * 1000, state: "exited" })], live(), { now: NOW })).toEqual([{ kind: "gone", sessionId: ID, exitCode: undefined }]);
    // Created 8 days ago: stale.
    expect(decide([entry({ createdAt: NOW - 8 * 24 * 60 * 60 * 1000, state: "exited" })], live(), { now: NOW })).toEqual([{ kind: "prune", sessionId: ID }]);
  });

  it("row 10: no tmux server at all marks every row exited (stale ones pruned)", () => {
    expect(decide([entry(), entry({ sessionId: "99999999-8888-7777-6666-555555555555", state: "exited", createdAt: 1, exitedAt: 1 })], live(), { now: NOW })).toEqual([
      { kind: "gone", sessionId: ID, exitCode: undefined },
      { kind: "prune", sessionId: "99999999-8888-7777-6666-555555555555" },
    ]);
  });
});

describe("decide: a ccui_* tmux session against the registry", () => {
  it("row 5: an orphan ccui_<uuid> is adopted with that id (a lost registry keeps M0's session ids)", () => {
    const name = tmuxNameOf(ID);
    expect(decide([], live([name, pane({ cwd: "/repo/work tree" })]), { now: NOW })).toEqual([
      { kind: "adopt", sessionId: ID, cwd: "/repo/work tree", pane: pane({ cwd: "/repo/work tree" }) },
    ]);
  });

  it("row 5: an orphan with a non-UUID name gets a fresh Session ID", () => {
    expect(decide([], live(["ccui_legacy", pane()]), { now: NOW, newId: () => "NEW" })).toEqual([{ kind: "adopt", sessionId: "NEW", cwd: "/repo", pane: pane() }]);
  });

  it("row 6: an orphan in a forbidden cwd is refused (killed)", () => {
    expect(decide([], live([tmuxNameOf(ID), pane({ cwd: "/etc" })]), { now: NOW, cwdOk: (cwd) => cwd === "/repo" })).toEqual([{ kind: "refuse", tmuxName: tmuxNameOf(ID), cwd: "/etc" }]);
  });

  it("row 7: a non-ccui tmux session is never touched", () => {
    expect(decide([], live(["work", pane()]), { now: NOW })).toEqual([]);
  });

  it("an orphan whose tmux name is also a registry row is the row's business, not an adoption", () => {
    expect(decide([entry()], live([tmuxNameOf(ID), pane()]), { now: NOW })).toEqual([{ kind: "live", sessionId: ID, meta: entry() }]);
  });
});
