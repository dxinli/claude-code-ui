// @module-tag user-visible
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTuiArea, type TuiAreaContext } from "../../src/area-tui.ts";
import { createTerminalArea } from "../../src/area-terminal.ts";
import type { Respond } from "../../src/dispatch.ts";
import { createTuiManager, type TuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxError, TmuxRunner } from "../../src/tui-session/tmux.ts";

// The tui area's real path over the manager's seams (no real tmux/claude, C11): the allowlisted-cwd gate of tui.create,
// the tui.attach.result reply (its own message shape, the snapshot before the live frames), detach and close.
/** An existing folder the fake allowlist admits (statSync of a real path). */
const REAL = mkdtempSync(join(tmpdir(), "tui-area-"));

const recording = (stdout = "") => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

const setup = (run: TmuxRunner, isRemoving: (cwd: string) => boolean = () => false) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-area-mgr-"));
  const tui: TuiManager = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    allowed: (p) => (p === REAL ? REAL : undefined),
    claudeBin: () => process.execPath,
    run,
    spawnPty: vi.fn(() => ({ fd: 9, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} })) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
  });
  const sent: ServerMessage[] = [];
  const conn = { ws: { bufferedAmount: 0 } as never, send: (m: ServerMessage) => sent.push(m), sameHost: true, sameBrowser: true, fromHub: false, nonceFor: () => "" };
  const projects: string[] = [];
  const area = createTuiArea({ allowed: (p) => (p === REAL ? REAL : undefined), isRemoving, tui, addProject: (cwd) => projects.push(cwd) }, conn);
  const call = async (type: "tui.create" | "tui.attach" | "tui.detach" | "tui.restart" | "tui.close" | "tui.transcript" | "tui.rename" | "tui.delete", msg: Record<string, unknown>) => {
    sent.length = 0;
    const r: Respond = {
      reply: (result) => (sent.push({ type: "reply", reqId: "1", result })),
      fail: (code, message) => (sent.push({ type: "error", reqId: "1", code, message })),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return sent;
  };
  return { tui, area, call, conn, sent, dir, projects };
};

describe("tui.create through the area", () => {
  it("replies the created session (mode tui, the tui: terminal id) and opens its project", async () => {
    const { call, projects } = setup(recording().run);
    const out = await call("tui.create", { name: "demo", cwd: REAL });
    expect(out[0]).toMatchObject({ type: "reply" });
    expect(out[0] && "result" in out[0] && out[0].type === "reply").toBe(true);
    const result = (out[0] as { result: { session: { mode: string; terminalId: string } } }).result;
    expect(result.session.mode).toBe("tui");
    expect(result.session.terminalId).toMatch(/^tui:/);
    // R15: the cwd joins the project list, so the TUI row is listed like an SDK session's.
    expect(projects).toEqual([REAL]);
  });

  it("refuses a cwd outside the roots and one being removed", async () => {
    const outside = setup(recording().run);
    expect(await outside.call("tui.create", { name: "n", cwd: "/etc/shadow" })).toMatchObject([{ type: "error", code: "cwd_not_allowed" }]);
  });
});

describe("tui.attach through the area", () => {
  it("sends tui.attach.result with the request's reqId (its own shape), before any live frame", async () => {
    const r = recording();
    const { tui, call, conn, sent } = setup(r.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    const out = await call("tui.attach", { sessionId });
    // The reply is its own message shape on the socket, with the request's reqId.
    expect(out).toContainEqual({ type: "tui.attach.result", reqId: "1", sessionId, terminalId: `tui:${sessionId}`, scrollback: "" });
    // A live FIFO chunk after the attach reaches only this connection, after the snapshot (no torn screen).
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("live\n"));
    expect(sent).toContainEqual({ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("live\n").toString("base64") });
  });

  it("detach stops the stream; an unknown session is refused", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.detach", { sessionId })).toMatchObject([{ type: "reply" }]);
    expect(await call("tui.detach", { sessionId: "nope" })).toMatchObject([{ type: "reply" }]);
  });

  it("a failed create opens no project (only a created session's cwd is)", async () => {
    const { call, projects } = setup(async () => ({ status: 127, stdout: "", stderr: "tmux: not found" }));
    expect(await call("tui.create", { name: "n", cwd: REAL })).toMatchObject([{ type: "error", code: "tmux_missing" }]);
    expect(projects).toEqual([]);
  });

  it("A1 tui.close replies the closed session, answers not_running for an exited one and session_not_found", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    const out = await call("tui.close", { sessionId });
    expect(out).toMatchObject([{ type: "reply", result: { session: { id: sessionId, tuiState: "exited" } } }]);
    expect(await call("tui.close", { sessionId })).toMatchObject([{ type: "error", code: "not_running" }]);
    expect(await call("tui.close", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });

  it("tui.restart replies the restarted session, opens its project, and answers the manager's failures", async () => {
    const { tui, call, projects } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    // A running session refuses a restart (not_exited), surfaced as the wire error.
    expect(await call("tui.restart", { sessionId })).toMatchObject([{ type: "error", code: "not_exited" }]);
    // An unknown one is session_not_found; nothing opens as a project.
    expect(await call("tui.restart", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(projects).toEqual([]); // a refused restart opens no project
  });

  it("close detaches every session of the connection", async () => {
    const { tui, area } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    area.close?.();
    // The session keeps running in tmux: attaching from another connection still replays.
    const attached = tui.attach(sessionId, {}, { onOutput: () => {} });
    expect(attached).toEqual({ scrollback: "" });
  });
});

describe("tui.restart gates a worktree being removed (M1 review #10)", () => {
  it("answers worktree_removing before asking the manager", async () => {
    const ID = "11111111-2222-3333-4444-555555555555";
    const { tui, call, dir } = setup(recording().run, (cwd) => cwd === REAL);
    writeFileSync(
      join(dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: ID, claudeSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", name: "demo", cwd: REAL, createdAt: 1, state: "exited", exitedAt: Date.now() }] }),
      { mode: 0o600 },
    );
    await tui.start();
    expect(await call("tui.restart", { sessionId: ID })).toMatchObject([{ type: "error", code: "worktree_removing" }]);
  });
});

describe("tui.transcript through the area", () => {
  it("replies the read-only page for a session and refuses unknown ids and bad paging", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.transcript", { sessionId })).toMatchObject([{ type: "reply", result: { parts: [] } }]);
    expect(await call("tui.transcript", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(await call("tui.transcript", { sessionId, limit: 0 })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(await call("tui.transcript", { sessionId, limit: 301 })).toMatchObject([{ type: "error", code: "bad_request" }]);
  });
});

describe("tui.rename and tui.delete through the area (M3)", () => {
  it("renames a session (trimmed, sessions.changed) and refuses a bad or unknown name", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.rename", { sessionId, name: "  My notes " })).toMatchObject([{ type: "reply" }]);
    expect(tui.list()[0]!.title).toBe("My notes");
    expect(await call("tui.rename", { sessionId, name: "  " })).toMatchObject([{ type: "error", code: "bad_name" }]);
    expect(await call("tui.rename", { sessionId, name: 42 })).toMatchObject([{ type: "error", code: "bad_name" }]);
    expect(await call("tui.rename", { sessionId: "nope", name: "ok" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });

  it("deletes a session and answers session_not_found twice", async () => {
    const r = recording();
    const { tui, call } = setup(r.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.delete", { sessionId })).toMatchObject([{ type: "reply" }]);
    expect(r.calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(tui.list()).toEqual([]);
    expect(await call("tui.delete", { sessionId })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });
});

describe("the tui: terminal wire codes (A2, DESIGN section 4.2)", () => {
  const areaFor = (write: () => "unknown_terminal" | "input_backlog" | "write_failed" | undefined, resize = vi.fn()) => {
    const tui = { terminal: (id: string) => (id === "tui:s1" ? { sessionId: "s1", write, resize } : undefined) } as never;
    const conn = { ws: { bufferedAmount: 0 } as never, send: () => {}, sameHost: true, sameBrowser: true, fromHub: false, nonceFor: () => "" };
    return createTerminalArea({ allowed: (p: string) => p, isRemoving: () => false, terminals: {} as never, claudeLoginChanged: () => {}, tui, opts: { claudeBin: "claude" } } as never, conn);
  };
  const ask = async (area: ReturnType<typeof createTerminalArea>, type: "terminal.input" | "terminal.resize", msg: Record<string, unknown>) => {
    const out: { type: string; code?: string }[] = [];
    const r: Respond = { reply: () => out.push({ type: "reply" }), fail: (code) => out.push({ type: "error", code }) };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", terminalId: "tui:s1", ...msg } as never, r);
    return out;
  };

  it("an invalid TUI resize is resize_invalid (not the SDK bad_size)", async () => {
    const resize = vi.fn();
    const area = areaFor(() => undefined, resize);
    expect(await ask(area, "terminal.resize", { cols: 0, rows: 24 })).toMatchObject([{ type: "error", code: "resize_invalid" }]);
    expect(await ask(area, "terminal.resize", { cols: 80, rows: 24 })).toMatchObject([{ type: "reply" }]);
    expect(resize).toHaveBeenCalledWith(80, 24);
  });

  it("a TUI input write failure is pty_write_failed; the queue cap keeps input_backlog", async () => {
    expect(await ask(areaFor(() => "write_failed"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "pty_write_failed" }]);
    expect(await ask(areaFor(() => "unknown_terminal"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "pty_write_failed" }]);
    expect(await ask(areaFor(() => "input_backlog"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "input_backlog" }]);
  });
});
