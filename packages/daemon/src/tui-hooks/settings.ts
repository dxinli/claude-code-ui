// The per-session hook settings (GH-7 plan §2.1, ADR-0008): `claude --settings <stateDir>/settings/<sessionId>.json`
// merges our hooks with the user's (it never replaces them). SessionStart and PreToolUse are async command hooks (HTTP is
// not supported for SessionStart and an HTTP PreToolUse would sit on the tool path); the rest are short HTTP hooks. The
// settings and the shared script are 0600 in a 0700 folder, inside the daemon's private state directory.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The shared async command hook's file name (one per state dir; rewritten when its text differs). */
export const HOOK_SCRIPT_NAME = "hook-post.mjs";
/** The events that must be async command hooks (the URL's per-session token rides in argv). */
const COMMAND_EVENTS = ["SessionStart", "PreToolUse"] as const;
/** HTTP hooks and their CLI timeouts in seconds (the CLI bounds every one; SessionEnd stays at 1 so exit is not delayed). */
const HTTP_EVENTS: readonly [string, number][] = [
  ["UserPromptSubmit", 5],
  ["PermissionRequest", 5],
  ["PermissionDenied", 5],
  ["PostToolUse", 5],
  ["PostToolUseFailure", 5],
  ["Stop", 5],
  ["SubagentStop", 5],
  ["SessionEnd", 1],
  // The CLI's own "waiting for input" notice: a TUI Session that never ran a turn has no other way to become idle.
  ["Notification", 5],
];
/** The command hook's own timeout when the CLI starts it (it does not wait: async). */
const COMMAND_TIMEOUT_S = 10;

/** A fresh per-session token: 32 random bytes as 64 lowercase hex characters (the URL path and registry shape). */
export const hookToken = (): string => randomBytes(32).toString("hex");

/** The loopback URL of one session's hook endpoint: URL-safe ids, no encoding. */
export const hookUrl = (base: string, sessionId: string, token: string): string => `${base.replace(/\/+$/, "")}/api/hooks/${sessionId}/${token}`;

export type HookSettings = { hooks: Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]> };

/** The exact settings JSON for the CLI: the nine events, their transport and timeout (GH-7 plan §2.1). */
export function settingsJson(url: string, { node, script }: { node: string; script: string }): HookSettings {
  const hooks: HookSettings["hooks"] = {};
  for (const name of COMMAND_EVENTS) hooks[name] = [{ matcher: "*", hooks: [{ type: "command", command: node, args: [script, url], async: true, timeout: COMMAND_TIMEOUT_S }] }];
  for (const [name, timeout] of HTTP_EVENTS) hooks[name] = [{ matcher: "*", hooks: [{ type: "http", url, timeout }] }];
  return { hooks };
}

/** Creates `dir` 0700 (chmods an existing looser one) so the daemon's private settings are never world-readable. */
const ensureDir = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if ((statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  } catch {}
};

/** Writes one settings file atomically (temp + rename), 0600. */
export function writeSettings(file: string, json: HookSettings): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(json)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

/** Deletes one settings file; a missing one is fine (prune and create-failure cleanup are idempotent). */
export function removeSettings(file: string): void {
  rmSync(file, { force: true });
}

/**
 * The shared async command hook: reads the JSON payload on stdin, POSTs it to the URL in argv[2], swallows every error and
 * always exits 0. It writes nothing to stdout/stderr (a command hook's stdout can be injected into the model context) and
 * a 5 s hard exit bounds a hung read.
 */
export const HOOK_SCRIPT = `let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (body += d));
const hard = setTimeout(() => process.exit(0), 5000);
hard.unref();
process.stdin.on("end", async () => {
  try {
    await fetch(process.argv[2], { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(4000) });
  } catch {}
  process.exit(0);
});
`;

/** Writes `<dir>/hook-post.mjs` 0600 when missing or different; returns its path. */
export function writeHookScript(dir: string): string {
  ensureDir(dir);
  const file = join(dir, HOOK_SCRIPT_NAME);
  try {
    if (existsSync(file) && readFileSync(file, "utf8") === HOOK_SCRIPT) {
      if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
      return file;
    }
  } catch {}
  writeFileSync(file, HOOK_SCRIPT, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return file;
}
