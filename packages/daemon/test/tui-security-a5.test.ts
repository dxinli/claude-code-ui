// @module-tag user-visible
// @module-tag contract
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { afterAll, describe, expect, it, vi } from "vitest";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@claude-ui/protocol";
import { APP_CSP } from "../src/static.ts";
import { createDaemon } from "../src/server.ts";
import { createTuiManager } from "../src/tui-session/manager.ts";
import { createTmuxAdapter, startCommand } from "../src/tui-session/tmux.ts";
import type { TmuxRunner } from "../src/tui-session/tmux.ts";
import { canSymlink } from "./symlink-support.ts";
import { fakeQuery } from "./fake-query.ts";

// A5 security matrix (R9/Q6): forged Origin on WS and the hook endpoint, cwd traversal/`..`/symlink escape through the
// real allowlist and tui area, command injection through the one shell-quoting path and the tmux argv boundary, no
// token/body/typed input in TUI logs, and no inline script with the app CSP intact. The hook endpoint's non-loopback /
// bad-token / oversized-chunked matrix and the daemon's HTTP /media origin rules already live in
// tui-hooks/endpoint.test.ts and server.test.ts ("origin rules"); this file covers the TUI write surface they missed.
const token = "a5-token_for-tests_abcdefghijklmnopqrstuvwxyz";
const base = realpathSync(mkdtempSync(join(tmpdir(), "a5-")));
const root = join(base, "root");
const inside = join(root, "inside");
const outside = join(base, "outside");
const webRoot = join(base, "web");
const state = join(base, "state");
for (const d of [inside, outside, webRoot, state]) mkdirSync(d, { recursive: true });
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");

/** The real tui area, with the manager replaced: every create that passes the allowlist is recorded. */
const created: string[] = [];
const fakeTui = {
  create: vi.fn(async (o: { cwd: string }) => {
    created.push(o.cwd);
    return { session: { id: "11111111-2222-3333-4444-555555555555", cwd: o.cwd } };
  }),
  attach: () => ({ scrollback: "" }),
  detach: () => {},
  detachAll: () => {},
  terminal: () => undefined,
  list: () => [],
  hook: () => "ok" as const,
  transcript: async () => ({ parts: [] }),
  hooksReady: () => {},
  sessionCwd: () => undefined,
  start: async () => {},
  ready: Promise.resolve(),
  restart: async () => ({ session: {} }),
  rename: () => undefined,
  delete: async () => undefined,
  onFifoChunk: () => {},
  close: () => {},
  closeProcess: () => {},
  adapter: {},
};
const http = createDaemon({ webRoot, roots: [root], query: fakeQuery as never, token, privateDir: state, tui: fakeTui as never });
await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
const port = (http.address() as AddressInfo).port;
const origin = `http://127.0.0.1:${port}`;
afterAll(async () => {
  http.close();
  rmSync(base, { recursive: true, force: true });
});

/** A rejected WebSocket upgrade exposes its status through `unexpected-response`; `open` is the accepted case. */
const attempt = (headers: Record<string, string>) =>
  new Promise<number | "open">((resolveStatus) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers });
    ws.on("open", () => (resolveStatus("open"), ws.close()));
    ws.on("unexpected-response", (_req, res) => resolveStatus(res.statusCode ?? 0));
    ws.on("error", () => {});
  });

const connect = () =>
  new Promise<WebSocket>((resolveOpen, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers: { origin } });
    ws.once("open", () => resolveOpen(ws));
    ws.once("error", reject);
  });

const request = (ws: WebSocket, msg: Record<string, unknown>) =>
  new Promise<{ type: string; code?: string; result?: unknown }>((resolveReply) => {
    const reqId = `a5-${Math.random().toString(36).slice(2)}`;
    const onMessage = (data: unknown) => {
      const m = JSON.parse(String(data)) as { reqId?: string; type: string; code?: string; result?: unknown };
      if (m.reqId !== reqId) return;
      ws.off("message", onMessage);
      resolveReply(m);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ ...msg, reqId }));
  });

describe("A5: forged Origin is rejected", () => {
  it("a foreign Origin cannot open the WebSocket even with the valid token; the own origin can", async () => {
    expect(await attempt({ origin: "http://evil.example" })).toBe(403);
    expect(await attempt({ origin: `http://localhost:${port + 1}` })).toBe(403);
    expect(await attempt({ origin: "null" })).toBe(403);
    expect(await attempt({ origin })).toBe("open");
  });

  it("a forged Origin on the hook endpoint is refused over HTTP (the CLI sends no Origin)", async () => {
    // A valid UUID + 64-hex token shape, so only the Origin rule can reject it.
    const r = await fetch(`${origin}/api/hooks/11111111-2222-3333-4444-555555555555/${"a".repeat(64)}`, {
      method: "POST",
      headers: { origin: "http://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain(token);
  });
});

describe("A5: cwd traversal, `..` and symlink escape", () => {
  it("refuses an outside path, `..` escapes, and a symlink that resolves outside the roots", async () => {
    const ws = await connect();
    try {
      const cases = [outside, join(root, "..", "outside"), join(inside, "..", "..", "outside")];
      if (canSymlink) {
        const link = join(root, "escape");
        symlinkSync(outside, link);
        cases.push(link);
      }
      for (const cwd of cases) {
        const reply = await request(ws, { type: "tui.create", name: "n", cwd });
        expect(reply, cwd).toMatchObject({ type: "error", code: "cwd_not_allowed" });
      }
      expect(fakeTui.create).not.toHaveBeenCalled();
      // Control: the same daemon accepts the real directory (the gate is the path, not a blanket refusal).
      expect(await request(ws, { type: "tui.create", name: "n", cwd: inside })).toMatchObject({ type: "reply" });
      expect(fakeTui.create).toHaveBeenCalledWith(expect.objectContaining({ cwd: resolve(inside) }));
    } finally {
      ws.close();
    }
  });
});

describe("A5: command injection through tmux/shell arguments", () => {
  it("a folder or session id with shell metacharacters stays data when the start command runs", () => {
    const work = mkdtempSync(join(tmpdir(), "a5-work-"));
    try {
      const evilDir = join(base, "repo'$(touch pwned-dir)'");
      mkdirSync(evilDir);
      const commands = [
        startCommand({ cwd: evilDir, claudeBin: "/bin/true", sessionId: "abc" }),
        startCommand({ cwd: work, claudeBin: "/bin/true", sessionId: "abc'; touch pwned-id; #" }),
        startCommand({ cwd: work, claudeBin: "/bin/true'; touch pwned-bin; #", sessionId: "abc" }),
      ];
      for (const command of commands) {
        // The one start command path, executed by a real shell: nothing may escape quote() (C9). A correctly quoted exec
        // may still fail (the injected binary name does not exist); only the marker files matter.
        try {
          execFileSync("/bin/sh", ["-c", command], { cwd: work, env: { ...process.env, SHELL: "/bin/sh" }, stdio: "ignore", timeout: 10_000 });
        } catch {}
      }
      expect(["pwned-dir", "pwned-id", "pwned-bin"].filter((f) => existsSync(join(work, f)))).toEqual([]);
      expect(existsSync(join(evilDir, "pwned-dir"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("tmux receives the quoted start command as one argv element (no shell string concatenation)", async () => {
    const calls: string[][] = [];
    const run: TmuxRunner = async (argv) => (calls.push(argv), { status: 0, stdout: "", stderr: "" });
    const adapter = createTmuxAdapter({ socket: "/state/tmux.sock", configFile: "/conf/tmux.conf", run });
    const evil = "/repo/it's $(touch /tmp/x); `id`\n";
    await adapter.newSession("ccui_x", evil, 80, 24, startCommand({ cwd: evil, claudeBin: "/bin/true", sessionId: "s" }));
    const argv = calls[0]!;
    // One `new-session` word list; the cwd is its own element and the start command is one whole element.
    expect(argv).toContain(evil);
    expect(argv.filter((a) => a === "touch").length).toBe(0);
    expect(argv[argv.length - 1]).toContain("unset PATH");
    expect(argv[argv.length - 1]).toContain("exec");
  });
});

describe("A5: TUI logs carry no token, hook body or typed input", () => {
  it("a permission hook with a secret tool command logs only structure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a5-log-"));
    const real = mkdtempSync(join(tmpdir(), "a5-log-ws-"));
    try {
      const pty = { fd: 3, _socket: { destroyed: false }, writes: [] as Buffer[], onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
      const mgr = createTuiManager({
        socket: join(dir, "tmux.sock"),
        configFile: join(dir, "tmux.conf"),
        stateDir: dir,
        allowed: () => real,
        claudeBin: () => process.execPath,
        run: async (argv) => (argv[1] === "-V" ? { status: 0, stdout: "tmux 3.4\n", stderr: "" } : { status: 0, stdout: "", stderr: "" }),
        spawnPty: vi.fn(() => pty) as never,
        writeMaster: () => 0,
        makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      });
      const created = await mgr.create({ cwd: real, name: "log-scan" });
      const sessionId = (created as { session: { id: string } }).session.id;
      const token2 = (JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")) as { sessions: { hookToken: string }[] }).sessions[0]!.hookToken;
      const lines: string[] = [];
      const log = console.log;
      const warn = console.warn;
      console.log = ((...a: unknown[]) => void lines.push(a.map(String).join(" "))) as typeof console.log;
      console.warn = ((...a: unknown[]) => void lines.push(a.map(String).join(" "))) as typeof console.warn;
      try {
        expect(mgr.hook(sessionId, token2, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "SECRET-COMMAND-MARKER" } })).toBe("ok");
      } finally {
        console.log = log;
        console.warn = warn;
      }
      const all = lines.join("\n");
      expect(all).toContain("event=state");
      expect(all).toContain(`session=${sessionId}`);
      expect(all).not.toContain(token2);
      expect(all).not.toContain("SECRET-COMMAND-MARKER");
      mgr.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe("A5: no new inline script and the CSP is intact", () => {
  it("index.html loads one external module script and has no inline handler", () => {
    const html = readFileSync(new URL("../../web-svelte/index.html", import.meta.url), "utf8");
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatch(/\bsrc=/);
    expect(scripts[0]).toMatch(/type="module"/);
    expect(html).not.toMatch(/\bon[a-z]+\s*=/i);
  });

  it("script-src stays bundle-only (no unsafe-inline/eval) and framing stays denied", () => {
    const scriptSrc = APP_CSP.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src"))!;
    const tokens = scriptSrc.split(/\s+/);
    expect(tokens).toContain("'self'");
    expect(tokens).toContain("'wasm-unsafe-eval'");
    expect(tokens).not.toContain("'unsafe-inline'");
    expect(tokens).not.toContain("'unsafe-eval'");
    expect(APP_CSP).toContain("frame-ancestors 'none'");
    expect(APP_CSP).toContain("object-src 'none'");
  });
});
