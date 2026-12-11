// The loopback hook endpoint (GH-7 plan §2.2, ADR-0008, C9/C6): `POST /api/hooks/<sessionId>/<token>` in the daemon's
// HTTP ladder. Loopback Host AND peer, no browser Origin/Sec-Fetch-Site, a per-session token compared timing-safely, and a
// 512 KiB body cap. The accepted request is answered in microseconds (the manager's `hook` is in-memory only): the CLI
// waits on this path, so nothing here touches fs/tmux. A rejected or unknown hook only degrades the sidebars.
import type { IncomingMessage, ServerResponse } from "node:http";
import { formatTuiLog } from "../tui-log.ts";

/** The largest accepted hook payload; a bigger one is `413` (the TUI is unaffected, one activity line is lost). */
export const MAX_HOOK_BODY_BYTES = 512 * 1024;

/** A UUID path segment (the TUI Session id) and a 64 lowercase hex token (GH-7 §2.1). */
const HOOK_PATH = /^\/api\/hooks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{64})$/;

export type HookEndpointOptions = {
  /** The manager's synchronous token check and state update; `ok`, `not_found` or `unauthorized`. */
  hook(sessionId: string, token: string, payload: unknown): "ok" | "not_found" | "unauthorized";
  /** The server's loopback check: a loopback Host header AND a loopback peer address. */
  sameMachine(req: IncomingMessage): boolean;
  /** Optional structured log (never the path, token or body): one line per reason per minute. */
  log?: (message: string) => void;
  now?: () => number;
};

/** Returns true when the request is a hook path (handled), false otherwise (the ladder continues). */
export type HookEndpoint = (req: IncomingMessage, res: ServerResponse) => boolean;

/** No CORS headers, ever; the response is not cached and carries no body data. */
const accept = (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end("{}");
};

export function createHookEndpoint({ hook, sameMachine, log, now = Date.now }: HookEndpointOptions): HookEndpoint {
  let lastRejectAt = 0;
  let lastReason = "";
  /** One redacted warning per minute per reason: a scanner must not be able to fill the log. The body (if any) is
   *  discarded, not parsed, and the socket closes only after the response is flushed: destroying before `finish` sends
   *  ECONNRESET to the client instead of the status (the review reproduced that race). */
  const reject = (req: IncomingMessage, res: ServerResponse, status: number, reason: string, headers: Record<string, string> = {}) => {
    if (res.headersSent) return;
    const at = now();
    if (reason !== lastReason || at - lastRejectAt >= 60_000) {
      lastReason = reason;
      lastRejectAt = at;
      log?.(formatTuiLog("hook.rejected", { reason }));
    }
    res.writeHead(status, { connection: "close", ...headers });
    res.end();
    req.resume();
    const close = () => {
      try {
        req.socket?.destroy();
      } catch {}
    };
    res.once("finish", close);
    res.once("close", close);
  };

  /** The bounded body read: the cap is checked on Content-Length and while streaming; the body is never JSON-logged. */
  const readBody = (req: IncomingMessage, res: ServerResponse, done: (body: Buffer | undefined) => void) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_HOOK_BODY_BYTES) {
      reject(req, res, 413, "body too large");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let finished = false;
    req.on("data", (chunk: Buffer) => {
      if (finished) return;
      size += chunk.length;
      if (size > MAX_HOOK_BODY_BYTES) {
        finished = true;
        chunks.length = 0;
        reject(req, res, 413, "body too large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!finished) done(Buffer.concat(chunks));
    });
    req.on("error", () => {
      finished = true;
      if (!res.headersSent) res.destroy();
    });
  };

  return (req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "";
    // Not our route: the daemon's `/auth` and static ladder continues.
    if (!rawPath.startsWith("/api/hooks/")) return false;
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return true;
    }
    // Only this machine may reach the endpoint; a browser-shaped request is refused even on loopback (the CLI sends
    // neither header). A forwarding proxy can rewrite Host, so its headers are refused too.
    if (!sameMachine(req)) {
      reject(req, res, 403, "not loopback");
      return true;
    }
    const forwarded = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded"].some((h) => req.headers[h] !== undefined);
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined || forwarded) {
      reject(req, res, 403, "browser request");
      return true;
    }
    const m = HOOK_PATH.exec(rawPath);
    if (!m) {
      reject(req, res, 404, "bad path");
      return true;
    }
    const [, sessionId, token] = m as unknown as [string, string, string];
    readBody(req, res, (body) => {
      if (!body) return;
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        reject(req, res, 400, "invalid JSON");
        return;
      }
      try {
        const result = hook(sessionId, token, payload);
        if (result === "not_found") return reject(req, res, 404, "unknown session");
        if (result === "unauthorized") return reject(req, res, 401, "bad token");
        accept(res);
      } catch {
        // A valid token must never fail the CLI: answer 200 even if the manager's handler unexpectedly threw.
        accept(res);
      }
    });
    return true;
  };
}
