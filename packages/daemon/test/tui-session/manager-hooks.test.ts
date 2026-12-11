// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcriptFile } from "../../src/claude-catalogue.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";

// M2 integration through the manager's seams (no real tmux/claude, C11): the settings/token lifecycle, hook-driven state,
// the display-only card, /clear adoption, hook health, reconcile re-injection, pruning and the read-only transcript title.

const REAL = mkdtempSync(join(tmpdir(), "tui-hooks-real-"));
const NEW = "12345678-1234-1234-1234-123456789abc";
const OLD = "abcdefab-1234-1234-1234-123456789abc";
const BASE = "http://127.0.0.1:4401";

const recording = (stdout = "", onCall?: (argv: string[]) => void) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    onCall?.(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

const aliveTmux = (onCall?: (argv: string[]) => void) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    onCall?.(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: `${tmuxNameOf("11111111-2222-3333-4444-555555555555")}\n`, stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: `0  ${REAL} claude\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
};

const managers: TuiManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
});

const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-hooks-mgr-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const base = { url: BASE as string | undefined };
  const mgr = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    projectsDir: join(dir, "projects"),
    allowed: () => REAL,
    claudeBin: () => process.execPath,
    run: recording().run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    hookBase: () => base.url,
    hooksDir: join(dir, "settings"),
    hookHealthMs: 50,
    now: () => 1_000_000,
    ...o,
  });
  managers.push(mgr);
  const registry = () => JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions as Record<string, unknown>[];
  const row = () => registry()[0]!;
  const settingsPath = (id: string) => join(dir, "settings", `${id}.json`);
  const seed = (sessions: unknown[]) => writeFileSync(join(dir, "tui-sessions.json"), JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  return { mgr, dir, broadcasts, registry, row, settingsPath, seed, base, pty };
};

const meta = (o: Record<string, unknown> = {}) => ({ sessionId: "11111111-2222-3333-4444-555555555555", claudeSessionId: OLD, name: basename(REAL), cwd: REAL, createdAt: 1_000, state: "running", ...o });

/** A created session and its id/token. */
const created = async (s: ReturnType<typeof setup>) => {
  const r = await s.mgr.create({ cwd: REAL, name: basename(REAL) });
  const id = (r as { session: { id: string } }).session.id;
  return { id, token: String(s.row()["hookToken"]) };
};

const payload = (kind: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: kind, session_id: OLD, cwd: REAL, prompt_id: "p1", ...extra });

describe("settings and token lifecycle", () => {
  it("writes the 0600 settings before new-session and starts the CLI with --settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-hooks-order-"));
    const settingsDir = join(dir, "settings");
    let presentAtStart = false;
    const r = recording("", (argv) => {
      if (argv.includes("new-session")) presentAtStart = existsSync(settingsDir) && readdirSync(settingsDir).some((n) => n.endsWith(".json"));
    });
    const s = setup({ run: r.run, hooksDir: settingsDir });
    const { id, token } = await created(s);
    expect(presentAtStart).toBe(true);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const file = join(settingsDir, `${id}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(settingsDir).mode & 0o777).toBe(0o700);
    const newSession = r.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.length - 1]).toContain("--settings");
    expect(newSession[newSession.length - 1]).toContain(file);
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(settings.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: "command", async: true, timeout: 10 });
    expect(settings.hooks.PermissionRequest[0].hooks[0]).toMatchObject({ type: "http", url: `${BASE}/api/hooks/${id}/${token}`, timeout: 5 });
    expect(settings.hooks.SessionEnd[0].hooks[0]).toMatchObject({ timeout: 1 });
    // The token is persisted for a restart, never in the row the list exposes.
    expect(s.row()["hookToken"]).toBe(token);
    expect(s.mgr.list()[0]).not.toHaveProperty("hookToken");
  });

  it("a settings write failure still creates the session, with hooks degraded (C6)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-hooks-broken-"));
    writeFileSync(join(dir, "settings"), "not a directory");
    const s = setup({ hooksDir: join(dir, "settings") });
    const { id } = await created(s);
    expect(s.mgr.list().map((r) => r.id)).toContain(id);
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(true);
    expect(s.row()["hookToken"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reconcile fills a missing token and hooksReady re-injects with the current port and sweeps orphans", async () => {
    const s = setup({ run: aliveTmux().run });
    s.base.url = undefined; // the server has not listened yet
    s.seed([meta()]);
    await s.mgr.start();
    expect(s.row()["hookToken"]).toMatch(/^[0-9a-f]{64}$/);
    const file = s.settingsPath(String(s.row()["sessionId"]));
    expect(existsSync(file)).toBe(false); // no base before listen
    s.base.url = BASE;
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].url).toBe(`${BASE}/api/hooks/${s.row()["sessionId"]}/${s.row()["hookToken"]}`);
    // An orphan settings file (a pruned session) is removed; the shared script stays.
    writeFileSync(join(s.dir, "settings", `${NEW}.json`), "{}", { mode: 0o600 });
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(s.settingsPath(NEW))).toBe(false));
  });

  it("hooksReady before the reconcile never sweeps the records' settings (the observed restart data loss)", async () => {
    // A2 found this: the listening event fired while start() was still probing tmux; hooksReady saw an empty record map
    // and sweepSettings deleted every live session's settings file.
    const s = setup();
    const id = "11111111-2222-3333-4444-555555555555";
    s.seed([meta({ sessionId: id, hookToken: "a".repeat(64) })]);
    mkdirSync(join(s.dir, "settings"), { recursive: true, mode: 0o700 });
    writeFileSync(s.settingsPath(id), "{}", { mode: 0o600 });
    s.mgr.hooksReady();
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(s.settingsPath(id))).toBe(true);
  });

  it("prune removes the pruned session's settings file (the transcript is never touched)", async () => {
    const s = setup();
    const id = "99999999-8888-7777-6666-555555555555";
    s.seed([meta({ sessionId: id, state: "exited", exitedAt: 1 - SEVEN_DAYS, createdAt: 1 - SEVEN_DAYS })]);
    mkdirSync(join(s.dir, "settings"), { recursive: true, mode: 0o700 });
    writeFileSync(s.settingsPath(id), "{}", { mode: 0o600 });
    await s.mgr.start();
    expect(s.registry()).toEqual([]);
    expect(existsSync(s.settingsPath(id))).toBe(false);
  });
});

describe("hook-driven state", () => {
  it("SessionStart adopts the hook's Claude Session ID and marks the channel healthy", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    expect(s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "startup" }))).toBe("ok");
    expect(s.row()["claudeSessionId"]).toBe(NEW);
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "running", activity: "started", hooks: "ok" }));
  });

  it("PermissionRequest opens only a display-only card; PostToolUse resolves it as allow", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    expect(s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" } }))).toBe("ok");
    const open = s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string; tool: string; summary: string; input: unknown } };
    expect(open.card).toMatchObject({ tool: "Bash", summary: "Bash: touch /tmp/x", input: { command: "touch /tmp/x" } });
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", state: "needs_input" }));
    expect(s.mgr.list()[0]!.tuiState).toBe("needs_input");

    s.mgr.hook(id, token, payload("PostToolUse", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" }, tool_use_id: "t1" }));
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: open.card.cardId, decision: "allow" });
    expect(s.mgr.list()[0]!.tuiState).toBe("running");
  });

  it("a real SessionEnd exits and closes an open card; Stop is idle and a late PreToolUse is ignored", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash" }));
    const card = (s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string } }).card;
    s.mgr.hook(id, token, payload("SessionEnd", { reason: "other" }));
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: card.cardId, decision: "timeout" });
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", state: "exited" }));
    expect(s.mgr.list()[0]!.tuiState).toBe("exited");

    const t = setup();
    const c = await created(t);
    t.mgr.hook(c.id, c.token, payload("Stop", { prompt_id: "p1" }));
    t.broadcasts.length = 0;
    t.mgr.hook(c.id, c.token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "late" } }));
    expect(t.broadcasts.filter((m) => m.type === "tui.state")).toEqual([]);
    expect(t.mgr.list()[0]!.tuiState).toBe("idle");
  });

  it("/clear does not exit: SessionStart source=clear adopts the new id, resets the title and signals the transcript", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("SessionEnd", { reason: "clear" }));
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(false);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "clear" }));
    expect(s.row()["claudeSessionId"]).toBe(NEW);
    expect(s.mgr.list()[0]!.state).toBe("running");
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
  });

  it("rejects a wrong token and an unknown session without touching state", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(s.mgr.hook(id, "b".repeat(64), payload("Stop"))).toBe("unauthorized");
    expect(s.mgr.hook("00000000-0000-0000-0000-000000000000", "a".repeat(64), payload("Stop"))).toBe("not_found");
  });

  it("degrades after the health window without a hook, then a hook restores ok", async () => {
    const s = setup({ hookHealthMs: 20 });
    const { id, token } = await created(s);
    await vi.waitFor(() => expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(true), { timeout: 1_000 });
    s.mgr.hook(id, token, payload("Stop"));
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "ok")).toBe(true);
  });
});

describe("transcript request and title", () => {
  const userText = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });

  it("serves the read-only page and derives the title from the first human prompt", async () => {
    const s = setup({ mainOf: async (ref) => readFileSync(ref.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) });
    const { id } = await created(s);
    const claude = String(s.row()["claudeSessionId"]);
    const file = transcriptFile(join(s.dir, "projects"), REAL, claude);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${userText("u1", "Fix the sidebar title")}\n${JSON.stringify({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } })}\n`, { mode: 0o600 });
    const page = await s.mgr.transcript(id);
    expect(page).toMatchObject({ parts: [expect.objectContaining({ type: "user_text" }), expect.objectContaining({ type: "assistant_text" })] });
    expect((page as { title?: string }).title).toBe("Fix the sidebar title");
    expect(s.mgr.list()[0]!.title).toBe("Fix the sidebar title");
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
    // A bad page is refused; an unknown session is session_not_found.
    expect(await s.mgr.transcript(id, { limit: 0 })).toMatchObject({ code: "bad_request" });
    expect(await s.mgr.transcript("nope")).toMatchObject({ code: "session_not_found" });
  });
});
