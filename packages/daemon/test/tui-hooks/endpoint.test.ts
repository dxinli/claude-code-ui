// @module-tag user-visible
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHookEndpoint, MAX_HOOK_BODY_BYTES } from "../../src/tui-hooks/endpoint.ts";

// The loopback hook endpoint (GH-7 plan §2.2, C9/C6) over a real 127.0.0.1 server: the auth matrix, body caps, 200 `{}`,
// and that a valid hook can never fail the CLI. No CLI/tmux here (C11).

const SESSION = "faad1111-2222-3333-4444-555555555555";
const TOKEN = "a".repeat(64);
const PATH = `/api/hooks/${SESSION}/${TOKEN}`;
const logs: string[] = [];
const hook = vi.fn<(sessionId: string, token: string, payload: unknown) => "ok" | "not_found" | "unauthorized" | never>(() => "ok");

/** The server's loopback rule (server.ts sameMachine): loopback Host AND loopback peer. */
const sameMachine = (req: import("node:http").IncomingMessage) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(`http://${req.headers.host}`).hostname) && /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? "");
  } catch {
    return false;
  }
};

const endpoint = createHookEndpoint({ hook, sameMachine, log: (m) => logs.push(m) });
const server: Server = createServer((req, res) => {
  if (!endpoint(req, res)) res.writeHead(404).end("fallthrough");
});
let port = 0;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
const request = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer; chunks?: Buffer[] } = {}) =>
  new Promise<Reply>((resolve, reject) => {
    let answered = false;
    let settled = false;
    const finish = (status: number, headers: Reply["headers"], text: string) => {
      if (settled) return;
      settled = true;
      resolve({ status, headers, text });
    };
    const req = httpRequest({ host: "127.0.0.1", port, path, method: o.method ?? "POST", headers: o.headers }, (res) => {
      answered = true;
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => finish(res.statusCode ?? 0, res.headers, text));
      // The daemon closes the socket after a rejected request; a post-response reset is not the status.
      res.on("error", () => finish(res.statusCode ?? 0, res.headers, text));
    });
    req.on("error", (e) => {
      if (!answered && !settled) {
        settled = true;
        reject(e);
      }
    });
    if (o.chunks) for (const c of o.chunks) req.write(c);
    else if (o.body !== undefined) req.write(o.body);
    req.end();
  });

beforeAll(() => {
  hook.mockImplementation(() => "ok");
});

describe("the auth matrix", () => {
  it("answers 405 to a non-POST and allows only POST", async () => {
    const r = await request(PATH, { method: "GET" });
    expect(r.status).toBe(405);
    expect(r.headers.allow).toBe("POST");
    expect(hook).not.toHaveBeenCalled();
  });

  it("rejects a non-loopback Host even from a loopback peer, and a browser-shaped request", async () => {
    expect((await request(PATH, { headers: { host: "example.com" } })).status).toBe(403);
    expect((await request(PATH, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await request(PATH, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    // A forwarding proxy (Tailscale serve and friends) can rewrite Host: its headers are refused.
    expect((await request(PATH, { headers: { "x-forwarded-host": "hub.example" } })).status).toBe(403);
    expect((await request(PATH, { headers: { forwarded: "host=hub.example;proto=https" } })).status).toBe(403);
    expect(hook).not.toHaveBeenCalled();
  });

  it("answers 404 for a malformed path, 404 for an unknown session and 401 for a bad token", async () => {
    expect((await request("/api/hooks/x/y", { body: "{}" })).status).toBe(404);
    hook.mockReturnValueOnce("not_found");
    expect((await request(PATH, { body: "{}" })).status).toBe(404);
    hook.mockReturnValueOnce("unauthorized");
    expect((await request(PATH, { body: "{}" })).status).toBe(401);
  });

  it("does not handle unrelated paths (the daemon ladder continues)", async () => {
    const r = await request("/auth");
    expect(r.status).toBe(404);
    expect(r.text).toBe("fallthrough");
  });
});

describe("body limits and parsing", () => {
  it("rejects > 512 KiB by Content-Length and while streaming (chunked)", async () => {
    const big = Buffer.alloc(MAX_HOOK_BODY_BYTES + 1, 0x20);
    expect((await request(PATH, { headers: { "content-length": String(big.length) }, body: big })).status).toBe(413);
    expect((await request(PATH, { chunks: [big.subarray(0, 300_000), big.subarray(300_000)] })).status).toBe(413);
    expect(hook).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON with 400", async () => {
    expect((await request(PATH, { body: "{not json" })).status).toBe(400);
    expect(hook).not.toHaveBeenCalled();
  });

  it("accepts a valid payload with 200 {}, application/json and no-store", async () => {
    hook.mockClear();
    const payload = { hook_event_name: "Stop", session_id: SESSION };
    const r = await request(PATH, { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    expect(r.status).toBe(200);
    expect(r.text).toBe("{}");
    expect(r.headers["content-type"]).toBe("application/json");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    expect(hook).toHaveBeenCalledWith(SESSION, TOKEN, payload);
  });

  it("still answers 200 when the manager's handler throws (a valid hook never fails the CLI)", async () => {
    hook.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect((await request(PATH, { body: "{}" })).status).toBe(200);
  });
});

it("logs only redacted reasons: never the path, token or body", async () => {
  logs.length = 0;
  await request(PATH, { headers: { origin: "http://evil.example" }, body: JSON.stringify({ secret: "body-secret" }) });
  await request(`/api/hooks/${SESSION}/bad`, { body: "{}" });
  const all = logs.join("\n");
  expect(all).toContain("event=hook.rejected");
  expect(all).not.toContain(TOKEN);
  expect(all).not.toContain(SESSION);
  expect(all).not.toContain("body-secret");
});
