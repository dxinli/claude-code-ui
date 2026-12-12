// @module-tag contract
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOOK_SCRIPT, HOOK_SCRIPT_NAME, hookToken, hookUrl, removeSettings, settingsJson, writeHookScript, writeSettings } from "../../src/tui-hooks/settings.ts";

// The per-session `claude --settings` contract (GH-7 plan §2.1): exact events, transports and timeouts; 0600 file in a
// 0700 folder; one shared async command-hook script. A wrong shape silently loses the semantic side channel.

const SESSION = "faad1111-2222-3333-4444-555555555555";
const TOKEN = "a".repeat(64);
const NODE = "/usr/bin/node";
const SCRIPT = "/state/settings/hook-post.mjs";
const URL = `http://127.0.0.1:4399/api/hooks/${SESSION}/${TOKEN}`;
const dir = () => mkdtempSync(join(tmpdir(), "tui-hooks-settings-"));

describe("settingsJson", () => {
  it("merges all eleven events with the verified transports and timeouts", () => {
    const json = settingsJson(URL, { node: NODE, script: SCRIPT });
    const hooks = json.hooks as Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]>;
    expect(Object.keys(hooks).sort()).toEqual(
      ["Notification", "PostToolUse", "PostToolUseFailure", "PreToolUse", "PermissionRequest", "PermissionDenied", "SessionEnd", "SessionStart", "Stop", "SubagentStop", "UserPromptSubmit"].sort(),
    );
    const command = (name: string) => hooks[name]![0]!.hooks[0]!;
    for (const name of ["SessionStart", "PreToolUse"]) {
      expect(command(name)).toEqual({ type: "command", command: NODE, args: [SCRIPT, URL], async: true, timeout: 10 });
    }
    for (const name of ["UserPromptSubmit", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure", "Stop", "SubagentStop", "Notification"]) {
      expect(command(name)).toEqual({ type: "http", url: URL, timeout: 5 });
    }
    expect(command("SessionEnd")).toEqual({ type: "http", url: URL, timeout: 1 });
    for (const name of Object.keys(hooks)) expect(hooks[name]![0]!.matcher).toBe("*");
  });
});

describe("token and URL", () => {
  it("is 64 lowercase hex chars, unique per call", () => {
    const a = hookToken();
    const b = hookToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("puts the session id and token on an unencoded, URL-safe path", () => {
    expect(hookUrl("http://127.0.0.1:4399", SESSION, TOKEN)).toBe(URL);
    expect(hookUrl("http://127.0.0.1:4399/", SESSION, TOKEN)).toBe(URL);
  });
});

describe("files", () => {
  it("writes 0600 settings atomically, creating the folder 0700", () => {
    const d = join(dir(), "settings");
    const file = join(d, `${SESSION}.json`);
    writeSettings(file, settingsJson(URL, { node: NODE, script: SCRIPT }));
    expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(settingsJson(URL, { node: NODE, script: SCRIPT }));
    expect(readdirSync(d).filter((n) => n.includes(".tmp"))).toEqual([]);
    // Rewriting updates in place, still 0600, still no temp file.
    writeSettings(file, settingsJson(URL, { node: NODE, script: SCRIPT }));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(d).filter((n) => n.includes(".tmp"))).toEqual([]);
  });

  it("chmods a looser folder to 0700", () => {
    const d = dir();
    chmodSync(d, 0o755);
    writeSettings(join(d, `${SESSION}.json`), settingsJson(URL, { node: NODE, script: SCRIPT }));
    expect(statSync(d).mode & 0o777).toBe(0o700);
  });

  it("removes a settings file idempotently", () => {
    const d = dir();
    const file = join(d, `${SESSION}.json`);
    writeSettings(file, settingsJson(URL, { node: NODE, script: SCRIPT }));
    removeSettings(file);
    expect(existsSync(file)).toBe(false);
    expect(() => removeSettings(file)).not.toThrow();
  });

  it("writes the shared hook script 0600 once, only rewriting different text", () => {
    const d = dir();
    const file = writeHookScript(d);
    expect(file).toBe(join(d, HOOK_SCRIPT_NAME));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(HOOK_SCRIPT);
    // The script posts stdin and swallows every failure; it never writes to stdout/stderr (that would reach the model).
    expect(HOOK_SCRIPT).toContain("fetch(process.argv[2]");
    expect(HOOK_SCRIPT).toContain("AbortSignal.timeout(4000)");
    expect(HOOK_SCRIPT).toContain("unref()");
    expect(HOOK_SCRIPT).toContain("process.exit(0)");
    expect(HOOK_SCRIPT).not.toMatch(/console\.|process\.stdout|process\.stderr/);
    // An unchanged script is left alone (a different mtime).
    const before = statSync(file).mtimeMs;
    writeHookScript(d);
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it("creates the folder for the script too", () => {
    const d = join(dir(), "nested");
    mkdirSync(join(d, ".."), { recursive: true });
    expect(() => writeHookScript(d)).not.toThrow();
    expect(statSync(d).mode & 0o777).toBe(0o700);
  });
});
