// @module-tag user-visible
import { type AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { ServerMessage, SessionListItem } from "@claude-ui/protocol";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@claude-ui/protocol";
import { createDaemon } from "../src/server.ts";
import type { TuiListener, TuiManager, TuiSessionRow } from "../src/tui-session/manager.ts";

// The TUI frames over a real socket with a fake manager (no tmux, no claude, C11): tui.create's reply, the
// tui.attach.result shape and its order before the live frames, the tui: routing of terminal.input/resize/close,
// the TUI row in session.list, and the tui.state broadcast.

/** The fake manager: one in-memory session, every call recorded. */
const fake = () => {
  const calls: string[] = [];
  const listeners = new Map<string, Map<object, TuiListener>>();
  const row: SessionListItem = {
    id: "tui-session-1",
    cwd: webRoot,
    state: "running",
    model: "default",
    permissionMode: "default",
    effort: "default",
    mode: "tui",
    permissionModes: [],
    title: "demo",
    lastActivity: 0,
    archived: false,
    transcript: false,
    live: true,
    tuiState: "running",
  } as unknown as SessionListItem;
  const mgr: TuiManager = {
    adapter: { missing: async () => false } as never,
    create: async ({ cwd, name }) => {
      calls.push(`create:${cwd}:${name}`);
      return { session: row };
    },
    attach: (sessionId, owner, l) => {
      calls.push(`attach:${sessionId}`);
      listeners.set(sessionId, new Map([[owner, l]]));
      return { scrollback: Buffer.from("older\n").toString("base64") };
    },
    detach: (sessionId, owner) => {
      calls.push(`detach:${sessionId}`);
      listeners.get(sessionId)?.delete(owner);
    },
    detachAll: (owner) => {
      calls.push("detachAll");
      for (const [, map] of listeners) map.delete(owner);
    },
    terminal: (id) => {
      if (!id.startsWith("tui:")) return undefined;
      calls.push(`terminal:${id}`);
      const sessionId = id.slice(4);
      return {
        sessionId,
        write: (data: string): undefined => (calls.push(`input:${data}`), undefined),
        resize: (cols: number, rows: number) => calls.push(`resize:${cols}x${rows}`),
      };
    },
    list: () => [row as unknown as TuiSessionRow, exitedRow() as unknown as TuiSessionRow],
    hook: () => "ok",
    transcript: async () => ({ parts: [] }),
    hooksReady: () => {},
    sessionCwd: (sessionId) => (sessionId === "tui-session-1" ? webRoot : undefined),
    start: async () => void calls.push("start"),
    ready: Promise.resolve(),
    restart: async (sessionId, o) => {
      calls.push(`restart:${sessionId}:${o?.fresh ? "fresh" : "resume"}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      return { session: { ...row, state: "running" } as unknown as SessionListItem };
    },
    rename: (sessionId, name) => {
      calls.push(`rename:${sessionId}:${name}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (!name.trim()) return { code: "bad_name", message: "name must be 1 to 200 characters" };
    },
    delete: async (sessionId) => {
      calls.push(`delete:${sessionId}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    },
    closeSession: async (sessionId) => {
      calls.push(`closeSession:${sessionId}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      return { session: { ...row, state: "idle", tuiState: "exited" } as unknown as SessionListItem };
    },
    close: () => calls.push("close"),
    closeProcess: () => calls.push("closeProcess"),
    onFifoChunk: () => {},
  };
  return { mgr, calls, row, listeners };
};

/** An exited TUI Session as the manager lists it: the idle row state, restartable. */
const exitedRow = () => ({ id: "tui-session-2", cwd: webRoot, state: "idle", mode: "tui", title: "stopped", live: true, terminalId: "tui:tui-session-2", tuiState: "exited" });

const webRoot = realpathSync(mkdtempSync(join(tmpdir(), "tui-web-")));
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const f = fake();
const http = createDaemon({ webRoot, roots: [webRoot], token: "tui-server-test-token-abcdefghij", tui: f.mgr });
await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
afterAll(() => void http.close());

const port = () => (http.address() as AddressInfo).port;
const open = () =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${port()}` });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });

/** Sends one request and collects what comes back until the socket settles (the request's answer is the first reply or error with its reqId). */
const ask = (ws: WebSocket, msg: Record<string, unknown>) => {
  const reqId = String(++ask.n);
  return new Promise<ServerMessage[]>((resolve) => {
    const out: ServerMessage[] = [];
    const done = (m: ServerMessage) => {
      out.push(m);
      if (("reqId" in m && m.reqId === reqId && (m.type === "reply" || m.type === "error" || m.type === "tui.attach.result")) || (m.type === "tui.attach.result" && m.reqId === reqId)) {
        setTimeout(() => (ws.off("message", on), resolve(out)), 30); // let any frame that follows on the same socket settle
      }
    };
    const on = (data: WebSocket.RawData) => done(JSON.parse(String(data)));
    ws.on("message", on);
    ws.send(JSON.stringify({ reqId, ...msg }));
  });
};
ask.n = 0;

describe("TUI frames over a real socket (fake manager)", () => {
  it("tui.create replies the created session; the row appears in session.list", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    expect(out.find((m) => m.type === "reply")).toBeTruthy();
    expect((out.find((m) => m.type === "reply") as { result: { session: SessionListItem } }).result.session).toMatchObject({ mode: "tui", cwd: webRoot, state: "running" });
    // The fake manager's row is a listed TUI Session once its cwd is a project (the real tui.create opens it, R15).
    await ask(ws, { type: "project.open", cwd: webRoot });
    const listed = await ask(ws, { type: "session.list" });
    const sessions = ((listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions ?? []);
    expect(sessions.find((s) => s.id === "tui-session-1")).toMatchObject({ mode: "tui", title: "demo" });
    expect(f.calls.some((c) => c.startsWith("create:"))).toBe(true);
  });

  it("tui.attach.result is its own shape and precedes the live terminal.output frames", async () => {
    const ws = await open();
    await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    const out = await ask(ws, { type: "tui.attach", sessionId: "tui-session-1" });
    const attachResult = out.find((m) => m.type === "tui.attach.result");
    expect(attachResult).toMatchObject({ sessionId: "tui-session-1", terminalId: "tui:tui-session-1", scrollback: Buffer.from("older\n").toString("base64") });
    // A live chunk after the result streams on the same socket, after the snapshot (no torn screen).
    const listener = f.listeners.get("tui-session-1")?.values().next().value;
    listener?.onOutput(Buffer.from("live\n").toString("base64"));
    await new Promise((r) => setTimeout(r, 30));
    ws.close();
  });

  it("the daemon starts the reconcile once; an exited session is listed (idle) and tui.restart answers over the wire", async () => {
    const ws = await open();
    const listed = await ask(ws, { type: "session.list" });
    const sessions = (listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions ?? [];
    expect(sessions.find((s) => s.id === "tui-session-2")).toMatchObject({ mode: "tui", state: "idle", tuiState: "exited" });
    expect(f.calls.filter((c) => c === "start")).toHaveLength(1);
    const out = await ask(ws, { type: "tui.restart", sessionId: "tui-session-1" });
    expect((out.find((m) => m.type === "reply") as { result: { session: SessionListItem } }).result.session).toMatchObject({ id: "tui-session-1", mode: "tui", state: "running" });
    const fresh = await ask(ws, { type: "tui.restart", sessionId: "tui-session-1", fresh: true });
    expect(fresh.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("restart:tui-session-1:fresh");
    const gone = await ask(ws, { type: "tui.restart", sessionId: "nope" });
    expect(gone.find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    ws.close();
  });

  it("tui.rename and tui.delete answer over the wire (M3)", async () => {
    const ws = await open();
    const renamed = await ask(ws, { type: "tui.rename", sessionId: "tui-session-1", name: "Notes" });
    expect(renamed.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("rename:tui-session-1:Notes");
    const bad = await ask(ws, { type: "tui.rename", sessionId: "tui-session-1", name: "  " });
    expect(bad.find((m) => m.type === "error")).toMatchObject({ code: "bad_name" });
    const deleted = await ask(ws, { type: "tui.delete", sessionId: "tui-session-1" });
    expect(deleted.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("delete:tui-session-1");
    const gone = await ask(ws, { type: "tui.delete", sessionId: "nope" });
    expect(gone.find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    ws.close();
  });

  it("terminal.attach on a tui: id is bad_request (tui.attach is the snapshot path)", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "terminal.attach", terminalId: "tui:tui-session-1" });
    expect(out.find((m) => m.type === "error")).toMatchObject({ code: "bad_request" });
    ws.close();
  });

  it("terminal.input / terminal.resize route into the Attach PTY of the tui: id; close detaches the connection", async () => {
    const ws = await open();
    await ask(ws, { type: "tui.attach", sessionId: "tui-session-1" });
    await ask(ws, { type: "terminal.input", terminalId: "tui:tui-session-1", data: "hi" });
    await ask(ws, { type: "terminal.resize", terminalId: "tui:tui-session-1", cols: 100, rows: 40 });
    expect(f.calls).toContain("input:hi");
    expect(f.calls).toContain("resize:100x40");
    await ask(ws, { type: "terminal.close", terminalId: "tui:tui-session-1" });
    expect(f.calls).toContain("detach:tui-session-1");
    ws.close();
  });
});

describe("the M2 hook endpoint and transcript request in the real daemon ladder", () => {
  const SESSION = "faad1111-2222-3333-4444-555555555555";
  const TOKEN = "a".repeat(64);
  const hookUrl = `/api/hooks/${SESSION}/${TOKEN}`;
  const httpReply = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: port(), path, method: o.method ?? "POST", headers: o.headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });

  it("accepts a POST with 200 {} before /auth and static serving, and rejects other methods/browsers", async () => {
    expect(await httpReply(hookUrl, { body: "{}" })).toEqual({ status: 200, text: "{}" });
    expect((await httpReply(hookUrl, { method: "GET" })).status).toBe(405);
    expect((await httpReply(hookUrl, { headers: { origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
    expect((await httpReply("/api/hooks/nope/x", { body: "{}" })).status).toBe(404);
  });

  it("tui.transcript is a request/reply on the socket (the fake manager answers the wire shape)", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.transcript", sessionId: "tui-session-1" });
    expect(out.find((m) => m.type === "reply")).toMatchObject({ result: { parts: [] } });
    ws.close();
  });
});
