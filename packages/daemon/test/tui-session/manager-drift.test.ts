// @module-tag user-visible
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";
import { SEVEN_DAYS } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// The /clear drift watcher (plan Q5): while a session runs, the newest transcript of its cwd, held by a live CLI, is
// the conversation it is really in. A `/clear` writes a new one within one tick; the registry is reconciled so a later
// restart resumes the new conversation, not the old one.

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const C = "cccccccc-1111-2222-3333-444444444444";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tui-drift-root-")));
const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };

const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-drift-"));
  const broadcasts: { type: string }[] = [];
  const run: TmuxRunner = async (argv) => {
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const state = { newest: undefined as string | undefined, held: new Set<string>() };
  const transcript = {
    newestFor: vi.fn(async () => state.newest),
    // The newest the live CLI holds: the fake's newest when it is in `held`.
    newestHeldFor: vi.fn(async () => (state.newest && state.held.has(state.newest) ? state.newest : undefined)),
    heldBy: vi.fn(async (_cwd: string, id: string) => state.held.has(id)),
    heldByAny: vi.fn(async (_cwd: string, id: string) => state.held.has(id)),
  };
  const manager = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    projectsDir: join(dir, "projects"),
    claudeDir: join(dir, "claude"),
    allowed: () => ROOT,
    claudeBin: () => process.execPath,
    run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    transcript,
    driftMs: 5,
    now: () => 100 * SEVEN_DAYS,
    ...o,
  });
  const registry = join(dir, "tui-sessions.json");
  const rows = (): TuiMeta[] => JSON.parse(readFileSync(registry, "utf8")).sessions;
  return { manager, dir, broadcasts, transcript, state, registry, rows };
};

const row = (claudeSessionId: string): TuiMeta => ({ sessionId: "11111111-2222-3333-4444-555555555555", claudeSessionId, name: "demo", cwd: ROOT, createdAt: 1_000, state: "running" });

describe("the /clear drift watcher", () => {
  it("a newer held transcript changes the Claude Session ID and is persisted (a later restart resumes it)", async () => {
    const s = setup();
    await s.manager.create({ cwd: ROOT, name: "demo" });
    s.state.newest = B;
    s.state.held.add(B);
    await vi.waitFor(() => expect(s.rows()[0]!.claudeSessionId).toBe(B));
    // The floor is the record's creation minus 60 s, not "now" (a long-running session's transcript is minutes old).
    expect(s.transcript.newestHeldFor).toHaveBeenCalledWith(ROOT, expect.any(Number));
    const floor = (s.transcript.newestHeldFor as unknown as { mock: { calls: [string, number][] } }).mock.calls[0]![1];
    expect(floor).toBeLessThan(Date.now() - 60_000); // far below now: the session was created at epoch-ish 1000
    // The row keeps running (drift is metadata only; no wire frame is needed).
    expect(s.manager.list()[0]!.state).toBe("running");
  });

  it("a newer transcript no live CLI holds (a sibling conversation) is not picked", async () => {
    const s = setup();
    await s.manager.create({ cwd: ROOT, name: "demo" });
    const before = s.rows()[0]!.claudeSessionId;
    s.state.newest = C; // not held
    await new Promise((r) => setTimeout(r, 50)); // several ticks
    expect(s.rows()[0]!.claudeSessionId).toBe(before);
    expect(s.manager.list()[0]!.state).toBe("running");
  });

  it("close() stops the watcher", async () => {
    const s = setup();
    await s.manager.create({ cwd: ROOT, name: "demo" });
    const before = s.rows()[0]!.claudeSessionId;
    s.manager.close();
    const calls = s.transcript.newestHeldFor.mock.calls.length;
    s.state.newest = B;
    s.state.held.add(B);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.transcript.newestHeldFor.mock.calls.length).toBe(calls); // no tick after close()
    expect(s.rows()[0]!.claudeSessionId).toBe(before);
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toHaveLength(1); // the create's, never a drift's
  });

  it("a running row whose stored id is already the newest is left alone", async () => {
    const s = setup();
    await s.manager.create({ cwd: ROOT, name: "demo" });
    const id = s.rows()[0]!.claudeSessionId;
    s.state.newest = id;
    s.state.held.add(id);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.rows()[0]!.claudeSessionId).toBe(id);
  });
});

describe("close() and an in-flight drift tick", () => {
  it("a tick awaiting the holder probe cannot save the empty records after close()", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const enteredP = new Promise<void>((r) => (entered = r));
    const transcript = {
      newestFor: async () => B,
      newestHeldFor: async () => {
        entered();
        await gate;
        return B;
      },
      heldBy: async () => true,
      heldByAny: async () => true,
    };
    const s = setup({ transcript });
    await s.manager.create({ cwd: ROOT, name: "demo" });
    await enteredP;
    s.manager.close(); // saves the row, then clears records
    release();
    await new Promise((r) => setTimeout(r, 40));
    // The regression: the resumed tick's commit() wrote `sessions: []` over the last-good row.
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]!.state).toBe("running");
  });
});
