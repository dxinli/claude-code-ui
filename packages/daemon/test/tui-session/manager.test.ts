// @module-tag user-visible
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTuiManager, type TuiListener, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TmuxError, TmuxRunner } from "../../src/tui-session/tmux.ts";

/** The fake runner: records argv, answers tmux probes and canned pane text. */
const recording = (stdout = "") => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[argv.length - 1] === "tmux" || argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

const REAL = mkdtempSync(join(tmpdir(), "tui-real-"));
const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-mgr-"));
  const dir2 = mkdtempSync(join(tmpdir(), "tui-mgr2-"));
  const broadcasts: ServerMessage[] = [];
  const pty = {
    fd: 3,
    _socket: { destroyed: false },
    writes: [] as Buffer[],
    onData: () => {},
    onExit: (cb?: (code: number) => void) => {
      if (cb) ptyDeaths.x.push(cb);
    },
    resize: () => {},
    kill: () => {},
  };
  const ptyDeaths = { x: [] as ((code: number) => void)[] };
  const base: TuiManagerOptions = {
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    allowed: () => REAL,
    claudeBin: () => process.execPath,
    // A fake tmux by default: no create may start a real tmux server (C11); a test that records passes its own run.
    run: recording().run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (_fd, chunk) => ((pty.writes.push(chunk), chunk.length)),
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
  };
  const mgr = createTuiManager({ ...base, ...o });
  return { mgr, calls: recording().calls, broadcasts, pty, dir, ptyDeaths };
};

describe("tui.create sequence (DESIGN section 6.1)", () => {
  it("runs config, new-session, mkfifo, pipe-pane, session options, capture seed, then the Attach PTY", async () => {
    const r = recording();
    const { mgr } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    expect(created).toMatchObject({
      session: {
        id: expect.any(String),
        cwd: REAL,
        state: "running",
        model: "default",
        permissionMode: "default",
        effort: "default",
        mode: "tui",
        permissionModes: [],
        terminalId: expect.stringMatching(/^tui:/),
        title: "demo",
      },
    });
    // A TUI row is live by the wire's own convention (an absent `live` = a process runs); it is never idle-closed (R15).
    expect((created as { session: Record<string, unknown> }).session.live).toBeUndefined();
    // The argv order: config first, the session on the private socket with the quoted start command, the FIFO and
    // pipe-pane next, session options, then the capture backfill.
    expect(r.calls.some((c) => c.includes("new-session"))).toBe(true);
    const newSession = r.calls.find((c) => c.includes("new-session"))!;
    expect(newSession.slice(0, 8)).toEqual(["tmux", "-S", expect.stringContaining("tmux.sock"), "-f", expect.stringContaining("tmux.conf"), "new-session", "-d", "-s"]);
    expect(newSession[newSession.length - 1]).toContain("exec");
    expect(newSession[newSession.length - 1]).toContain("--session-id");
    const pipe = r.calls.find((c) => c.includes("pipe-pane"))!;
    expect(pipe[pipe.length - 1]).toContain(".fifo");
    expect(r.calls.some((c) => c.includes("set"))).toBe(true);
    expect(r.calls.some((c) => c.includes("capture-pane"))).toBe(true);
  });

  it("refuses resume: \"last\" until M1 metadata exists, and answers tmux_missing", async () => {
    const { mgr } = setup();
    const refused = await mgr.create({ cwd: REAL, name: "demo", resume: "last" });
    expect(refused).toEqual({ code: "bad_request", message: expect.any(String) });
    const missing = setup({ run: async () => ({ status: 127, stdout: "", stderr: "not found" }) });
    const gone = await missing.mgr.create({ cwd: REAL, name: "demo" });
    expect(gone).toEqual({ code: "tmux_missing", message: expect.any(String) });
  });

  it("refuses a cwd outside the roots", async () => {
    const { mgr } = setup({ allowed: () => undefined });
    const gone = await mgr.create({ cwd: "/etc", name: "demo" });
    expect(gone).toEqual({ code: "cwd_not_allowed", message: expect.any(String) });
  });
});

describe("registry, attach and the tui: terminal routing", () => {
  it("a created session attaches atomically and detaches; the tmux session is not touched", async () => {
    const r = recording();
    const { mgr } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    const records = mgr.list();
    expect(records.length).toBeGreaterThanOrEqual(1);
    const id = records[0]!.id;
    const seen: string[] = [];
    const l: TuiListener = { onOutput: (d) => seen.push(d) };
    const attached = mgr.attach(id, {}, l);
    expect(attached && "scrollback" in attached ? attached.scrollback : undefined).toBe("");
    mgr.detach(id, {});
    // terminal.id routes input and resize into the Attach PTY of that session.
    const term = mgr.terminal(`tui:${id}`);
    expect(term?.sessionId).toBe(id);
    expect(term?.write("k")).toBeUndefined();
    expect(term?.resize(80, 24)).toBeUndefined();
    expect(mgr.terminal("11111111-2222-3333-4444-555555555555")).toBeUndefined();
  });

  it("attach of an unknown session is session_not_found", () => {
    const { mgr } = setup();
    expect(mgr.attach("nope", {}, { onOutput: () => {} })).toEqual({ code: "session_not_found", message: expect.any(String) });
  });

  it("list rows carry the mode for the protocol merge, the cwd and no live:false", async () => {
    const { mgr } = setup();
    await mgr.create({ cwd: REAL, name: "demo" });
    const row = mgr.list()[0]!;
    expect(row.mode).toBe("tui");
    expect(row.live).toBeUndefined();
    expect(row.cwd).toBe(REAL);
    expect(row.archived).toBe(false);
    expect(row.transcript).toBe(false);
  });
});

describe("state and teardown", () => {
  it("broadcasts tui.state running on create and sessions.changed once", async () => {
    const { mgr, broadcasts } = setup();
    await mgr.create({ cwd: REAL, name: "demo" });
    expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "running")).toBe(true);
    expect(broadcasts.filter((m) => m.type === "sessions.changed").length).toBe(1);
  });

  it("close stops the pollers; it never kills tmux", async () => {
    const r = recording();
    const { mgr, pty } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.close();
    expect(pty).toBeTruthy();
    // No kill-session in the recorded commands.
    expect(r.calls.every((c) => c[1] !== "kill-session")).toBe(true);
  });

  it("A1 closeSession kills a running session, keeps the row exited (restartable, no attach) and broadcasts", async () => {
    const r = recording();
    const { mgr, broadcasts } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    r.calls.length = 0;
    broadcasts.length = 0;
    const closed = await mgr.closeSession(id);
    expect(closed).toMatchObject({ session: { id, state: "idle", tuiState: "exited", terminalId: `tui:${id}` } });
    expect(r.calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited" }));
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "sessions.changed" }));
    // An exited record has no runtime, so a stale tab cannot attach; the record itself stays, so Restart is available.
    expect(mgr.attach(id, {}, { onOutput: () => {} })).toMatchObject({ code: "session_not_found" });
    expect(mgr.list()).toHaveLength(1);
    expect(mgr.list()[0]!.tuiState).toBe("exited");
    // Closing again answers not_running (the same meaning as tui.restart's not_exited, from the other side).
    expect(await mgr.closeSession(id)).toMatchObject({ code: "not_running" });
    // Restarting is unchanged: only an exited session restarts.
    expect(await mgr.restart(id)).toMatchObject({ session: { id, state: "running" } });
  });

  it("A1 closeSession of an unknown session is session_not_found", async () => {
    const { mgr } = setup();
    expect(await mgr.closeSession("nope")).toMatchObject({ code: "session_not_found" });
  });
});

describe("the persisted registry (M1)", () => {
  // The M2 hookToken is covered by manager-hooks.test.ts; these M1 row assertions compare the metadata.
  const registryOf = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions.map((r: Record<string, unknown>) => {
      delete r.hookToken;
      return r;
    }) as Record<string, unknown>[];

  it("create saves the row 0600 with the session's ids and cwd", async () => {
    const { mgr, dir } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    expect(statSync(join(dir, "tui-sessions.json")).mode & 0o777).toBe(0o600);
    expect(registryOf(dir)).toEqual([{ sessionId: id, claudeSessionId: expect.any(String), name: "demo", cwd: REAL, createdAt: expect.any(Number), state: "running" }]);
  });

  it("a pane_dead exit persists state exited with its exit code; the poll's display-message reads pane_dead as 0/1", async () => {
    // Real tmux reports pane_dead as 1/0 (not true/false): the poll must see the dead pane.
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "120 36 1 9 /repo\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(true), { timeout: 3_000 });
    const [row] = registryOf(dir);
    expect(row).toMatchObject({ sessionId: id, state: "exited", exitCode: 9, exitedAt: expect.any(Number) });
    // The record is kept (a restart target): the row is still listed.
    expect(mgr.list().map((r) => r.id)).toEqual([id]);
  });

  it("a dead pane whose status is not readable yet is recorded on a later poll, with its exit code", async () => {
    // Observed in M1's manual run: polled right at the exit, tmux answered pane_dead=1 with an empty status. Recording
    // exited there lost the code; the poll must wait for it.
    let calls = 0;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) {
        calls++;
        return { status: 0, stdout: calls <= 2 ? "120 36 1  /repo\n" : "120 36 1 4 /repo\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(registryOf(dir)[0]?.exitCode).toBe(4), { timeout: 4_000 });
    expect(registryOf(dir)[0]).toMatchObject({ sessionId: id, state: "exited", exitCode: 4 });
    expect(broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toHaveLength(1);
  });

  it("closeProcess (a signal's process exit) stops the Attach PTY of every live session and never kills tmux", async () => {
    const r = recording();
    const kills: number[] = [];
    const pty = { fd: 3, _socket: { destroyed: false }, kill: () => void kills.push(1), onData: () => {}, onExit: () => {}, resize: () => {} };
    const { mgr } = setup({ run: r.run, spawnPty: vi.fn(() => pty) as never });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.closeProcess();
    expect(kills).toHaveLength(1);
    expect(r.calls.every((c) => !c.includes("kill-session"))).toBe(true);
  });

  it("close saves and never kills tmux", async () => {
    const r = recording();
    const { mgr, dir } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.close();
    expect(r.calls.every((c) => !c.includes("kill-session"))).toBe(true);
    expect(registryOf(dir)).toHaveLength(1);
    expect(registryOf(dir)[0]!.state).toBe("running");
    // Idempotent: a second graceful close (stopAll) and the process-exit hook must not write an empty registry.
    mgr.close();
    mgr.closeProcess();
    expect(registryOf(dir)).toHaveLength(1);
  });
});

describe("SHOULD-FIX regressions (manager)", () => {
  it("the full ccui_<sessionId> name and the capture-pane backfill seeded into the ring", async () => {
    const r = recording("BACKFILL-TEXT");
    const { mgr } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    // DESIGN section 7: the tmux name is the whole session id (M1's reconcile maps it unambiguously).
    expect(r.calls.some((c) => c.includes(`ccui_${id}`))).toBe(true);
    const attached = mgr.attach(id, {}, { onOutput: () => {} });
    expect(Buffer.from((attached as { scrollback: string }).scrollback, "base64").toString("utf8")).toBe("BACKFILL-TEXT");
  });

  it("a second Attach PTY death marks the session exited (while tmux is alive)", async () => {
    const { mgr, broadcasts, ptyDeaths } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    ptyDeaths.x.forEach((cb) => cb(1));
    await new Promise((res) => setTimeout(res, 0));
    ptyDeaths.x.forEach((cb) => cb(1));
    expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(true);
    expect(mgr.list()[0]!.state).toBe("idle"); // exited is the idle base state in M0's row
  });

  it("re-attach by the same owner replaces its listener; detach leaves none", async () => {
    const { mgr } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const owner = {};
    const first: string[] = [];
    const second: string[] = [];
    mgr.attach(id, owner, { onOutput: (d) => first.push(d) });
    mgr.attach(id, owner, { onOutput: (d) => second.push(d) });
    mgr.onFifoChunk(id, Buffer.from("x"));
    expect(first).toEqual([]); // the old listener is gone
    expect(second).toEqual([Buffer.from("x").toString("base64")]);
    mgr.detach(id, owner);
    mgr.onFifoChunk(id, Buffer.from("y"));
    expect(second).toEqual([Buffer.from("x").toString("base64")]);
  });

  it("a partial failure after new-session kills the tmux session before answering the error", async () => {
    const calls: string[][] = [];
    const run: TmuxRunner = async (argv) => {
      calls.push(argv);
      // pipe-pane fails: the session exists, the FIFO does not get wired.
      if (argv.includes("pipe-pane")) return { status: 1, stdout: "", stderr: "boom" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const res = await mgr.create({ cwd: REAL, name: "demo" });
    expect(res).toMatchObject({ code: expect.any(String) });
    expect(calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(mgr.list()).toEqual([]);
  });
});

describe("M1 review regressions", () => {
  it("a signal-killed pane (no exit status ever) still exits, with an unknown code", async () => {
    // tmux 3.4 reports "80 24 1" for a signal-killed pane; waiting forever for a code would leave the row running.
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "80 24 1\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(mgr.list()[0]!.state).toBe("idle"), { timeout: 4_000 });
    const [row] = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions;
    expect(row).toMatchObject({ sessionId: id, state: "exited" });
    expect(row.exitCode).toBeUndefined();
    expect(broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toHaveLength(1);
  });

  it("the list row carries the TUI base state for a page load (running, then exited)", async () => {
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "1 0\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    expect((created as { session: { tuiState?: string } }).session).toMatchObject({ tuiState: "running" });
    await vi.waitFor(() => expect(mgr.list()[0]!.tuiState).toBe("exited"), { timeout: 4_000 });
  });
});
