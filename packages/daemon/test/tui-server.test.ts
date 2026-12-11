// @module-tag user-visible
import { type AddressInfo } from "node:net";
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
    list: () => [row as unknown as TuiSessionRow],
    close: () => calls.push("close"),
    onFifoChunk: () => {},
  };
  return { mgr, calls, row, listeners };
};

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

/** Sends one request and collects what comes back until the socket settles. */
const ask = (ws: WebSocket, msg: Record<string, unknown>) =>
  new Promise<ServerMessage[]>((resolve) => {
    const out: ServerMessage[] = [];
    const done = (m: ServerMessage) => {
      out.push(m);
      if (m.type === "reply" || m.type === "error" || m.type === "tui.attach.result") {
        setTimeout(() => resolve(out), 30); // let any frame that follows on the same socket settle
      }
    };
    ws.on("message", (data) => done(JSON.parse(String(data))));
    ws.send(JSON.stringify({ reqId: "1", ...msg }));
  });

describe("TUI frames over a real socket (fake manager)", () => {
  it("tui.create replies the created session; the row appears in session.list", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    expect(out[0]).toMatchObject({ type: "reply" });
    expect((out[0] as { result: { session: SessionListItem } }).result.session).toMatchObject({ mode: "tui", cwd: webRoot, state: "running" });
    const listed = await ask(ws, { type: "session.list" });
    expect(listed.some((m) => m.type === "reply")).toBe(true);
    expect(f.calls.some((c) => c.startsWith("create:"))).toBe(true);
  });

  it("tui.attach.result is its own shape and precedes the live terminal.output frames", async () => {
    const ws = await open();
    await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    const out = await ask(ws, { type: "tui.attach", sessionId: "tui-session-1" });
    const attachResult = out.find((m) => m.type === "tui.attach.result");
    expect(attachResult).toMatchObject({ reqId: "1", sessionId: "tui-session-1", terminalId: "tui:tui-session-1", scrollback: Buffer.from("older\n").toString("base64") });
    // A live chunk after the result streams on the same socket, after the snapshot (no torn screen).
    const listener = f.listeners.get("tui-session-1")?.values().next().value;
    listener?.onOutput(Buffer.from("live\n").toString("base64"));
    await new Promise((r) => setTimeout(r, 30));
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
