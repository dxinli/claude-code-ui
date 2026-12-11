// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectFolder, transcriptFile } from "../../src/claude-catalogue.ts";
import { createHookEndpoint } from "../../src/tui-hooks/endpoint.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import type { TranscriptProbe } from "../../src/tui-session/transcript-probe.ts";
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
  const dir = (o.stateDir as string | undefined) ?? mkdtempSync(join(tmpdir(), "tui-hooks-mgr-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: vi.fn() };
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

/** One user JSONL record of a transcript fixture. */
const userText = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });
const readJsonl = async (ref: { file: string }) =>
  readFileSync(ref.file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** Writes `<projects>/<folder>/<id>.jsonl` and returns its path. */
const writeTranscript = (dir: string, id: string, lines: string[]) => {
  const file = transcriptFile(join(dir, "projects"), REAL, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return file;
};
const probeOf = (id: () => string, floors: number[] = []): TranscriptProbe => ({
  newestFor: async (_cwd, floor) => (floor !== undefined && floors.push(floor), id()),
  newestHeldFor: async (_cwd, floor) => (floor !== undefined && floors.push(floor), id()),
  heldBy: async () => true,
  heldByAny: async () => false,
});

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

// Review findings (M2 review): a fresh session must never adopt an older conversation/title; hookless drift must
// invalidate the old file; the card TTL, token persistence, attached overlay and create/sweep race are manager-level.
describe("M2 review findings", () => {
  it("a fresh session never adopts an older conversation or its title from the same cwd", async () => {
    const s = setup({ transcript: probeOf(() => OLD), mainOf: readJsonl });
    // An old transcript sits in the same project folder (another conversation) and the probe claims it is newest.
    writeTranscript(s.dir, OLD, [userText("o1", "OLD CONVERSATION")]);
    const { id } = await created(s);
    const own = String(s.row()["claudeSessionId"]);
    expect(own).not.toBe(OLD);
    // The expected file does not exist yet: an empty page, no adoption, no title.
    expect(await s.mgr.transcript(id)).toEqual({ parts: [], transcriptId: own });
    expect(s.row()["claudeSessionId"]).toBe(own);
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // The 1 s transcript poll must not adopt it either.
    await new Promise((r) => setTimeout(r, 1_200));
    expect(s.row()["claudeSessionId"]).toBe(own);
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // Once the CLI writes this session's own file, its title is adopted.
    writeTranscript(s.dir, own, [userText("u1", "OWN PROMPT")]);
    const page = await s.mgr.transcript(id);
    expect((page as { title?: string }).title).toBe("OWN PROMPT");
    expect(s.mgr.list()[0]!.title).toBe("OWN PROMPT");
  });

  it("a SessionStart that changes the conversation resets an adopted title until the new one names it", async () => {
    const s = setup({ mainOf: readJsonl });
    const { id, token } = await created(s);
    const first = String(s.row()["claudeSessionId"]);
    writeTranscript(s.dir, first, [userText("u1", "FIRST TITLE")]);
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("FIRST TITLE");
    expect(s.mgr.list()[0]!.title).toBe("FIRST TITLE");
    const next = writeTranscript(s.dir, NEW, [userText("u2", "SECOND TITLE")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, transcript_path: next, source: "resume" }));
    expect(s.row()["claudeSessionId"]).toBe(NEW);
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL)); // the old conversation's title does not stick
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("SECOND TITLE");
    expect(s.mgr.list()[0]!.title).toBe("SECOND TITLE");
  });

  it("a hookless /clear drift clears the old path/title and broadcasts transcript.changed", async () => {
    let current = OLD;
    const floors: number[] = [];
    const s = setup({ transcript: probeOf(() => current, floors), driftMs: 25, mainOf: readJsonl });
    const { id, token } = await created(s);
    const oldFile = writeTranscript(s.dir, OLD, [userText("u1", "OLD TITLE")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, transcript_path: oldFile, source: "startup" }));
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("OLD TITLE");
    expect(s.mgr.list()[0]!.title).toBe("OLD TITLE");
    writeTranscript(s.dir, NEW, [userText("u2", "NEW TITLE")]);
    current = NEW;
    await vi.waitFor(() => expect(s.row()["claudeSessionId"]).toBe(NEW), { timeout: 2_000 });
    // The M1 floor (createdAt - 60 s) is applied to the drift fallback.
    expect(floors.every((f) => f === 1_000_000 - 60_000)).toBe(true);
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // The panel now reads the new file, not the stale path.
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("NEW TITLE");
    expect(s.mgr.list()[0]!.title).toBe("NEW TITLE");
  });

  it("a restored adopted title is reset by a hookless drift too (the flag is runtime-only)", async () => {
    // A daemon restart restores `name` but not `titleAdopted`: the drift must still recognize the title as adopted.
    const fixed = "11111111-2222-3333-4444-555555555555";
    let current = OLD;
    const s = setup({ run: aliveTmux().run, transcript: probeOf(() => current), driftMs: 25, mainOf: readJsonl });
    s.seed([meta({ sessionId: fixed, claudeSessionId: OLD, name: "OLD TITLE" })]);
    writeTranscript(s.dir, OLD, [userText("o1", "OLD TITLE")]);
    await s.mgr.start();
    writeTranscript(s.dir, NEW, [userText("n1", "NEW TITLE")]);
    current = NEW;
    await vi.waitFor(() => expect(s.row()["claudeSessionId"]).toBe(NEW), { timeout: 2_000 });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    expect(((await s.mgr.transcript(fixed)) as { title?: string }).title).toBe("NEW TITLE");
    expect(s.mgr.list()[0]!.title).toBe("NEW TITLE");
  });

  it("the display-only card expires after its TTL as timeout and keeps needs_input (the TUI dialog may still be open)", async () => {
    const s = setup({ cardTtlMs: 30 });
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" } }));
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "permission.resolved", decision: "timeout" })), { timeout: 1_000 });
    expect(s.mgr.list()[0]!.tuiState).toBe("needs_input");
  });

  it("a persisted hookToken survives a restart and the settings reuse it", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const token = "b".repeat(64);
    const s = setup({ run: aliveTmux().run });
    s.seed([meta({ sessionId: id, hookToken: token })]);
    await s.mgr.start();
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(s.settingsPath(id))).toBe(true));
    expect(s.row()["hookToken"]).toBe(token);
    expect(JSON.parse(readFileSync(s.settingsPath(id), "utf8")).hooks.Stop[0].hooks[0].url).toBe(`${BASE}/api/hooks/${id}/${token}`);
  });

  it("a hook-driven tui.state keeps the attached overlay while a client is attached", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const owner = {};
    s.mgr.attach(id, owner, { onOutput: () => {} });
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("UserPromptSubmit"));
    const frames = s.broadcasts.filter((m) => m.type === "tui.state") as { attached?: boolean }[];
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.attached === true)).toBe(true);
    s.mgr.detach(id, owner);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("Stop"));
    expect((s.broadcasts.find((m) => m.type === "tui.state") as { attached?: boolean } | undefined)?.attached).toBe(false);
  });

  it("the real manager and endpoint compose: 401 for a wrong token, 404 for an unknown session, 200 otherwise", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const endpoint = createHookEndpoint({ hook: (sid, t, p) => s.mgr.hook(sid, t, p), sameMachine: () => true });
    const server = createServer((req, res) => {
      if (!endpoint(req, res)) res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const status = (sid: string, t: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: `/api/hooks/${sid}/${t}`, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
          res.on("error", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end('{"hook_event_name":"Stop"}');
      });
    try {
      expect(await status(id, "c".repeat(64))).toBe(401);
      expect(await status("00000000-0000-0000-0000-000000000000", token)).toBe(404);
      expect(await status(id, token)).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("a reconcile sweep does not delete the settings of a create still in flight", async () => {
    let first = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("new-session") && first) {
        first = false;
        await gate;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const pending = s.mgr.create({ cwd: REAL, name: basename(REAL) });
    await vi.waitFor(() => expect(readdirSync(join(s.dir, "settings")).some((n) => n.endsWith(".json"))).toBe(true));
    // The registry is still empty here: a sweep that ignores in-flight creates would delete that file.
    await s.mgr.start();
    release();
    const created = await pending;
    expect(created).not.toHaveProperty("code");
    const id = (created as { session: { id: string } }).session.id;
    expect(existsSync(s.settingsPath(id))).toBe(true);
  });
});

// M3 (ticket #8, R1/R13/R15): a user title wins over the Transcript's, and delete kills tmux + clears the record,
// settings and FIFO while the Transcript stays untouched (C5).
describe("rename", () => {
  it("a user title is trimmed, persisted with its flag, and the Transcript's title never overrides it", async () => {
    const s = setup({ mainOf: readJsonl });
    const { id, token } = await created(s);
    expect(await s.mgr.rename(id, "  Release notes  ")).toBeUndefined();
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    expect(s.row()).toMatchObject({ name: "Release notes", userTitle: true });
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
    // The session's own transcript names it: adopted titles no longer apply.
    const own = String(s.row()["claudeSessionId"]);
    writeTranscript(s.dir, own, [userText("u1", "PROMPT TITLE")]);
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("PROMPT TITLE");
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    // A /clear starts a new conversation: the user title survives it too.
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "clear" }));
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    expect(s.row()).toMatchObject({ name: "Release notes", userTitle: true });
  });

  it("refuses an empty, over-long or unknown target", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(await s.mgr.rename(id, "   ")).toMatchObject({ code: "bad_name" });
    expect(await s.mgr.rename(id, "x".repeat(201))).toMatchObject({ code: "bad_name" });
    expect(await s.mgr.rename("00000000-0000-0000-0000-000000000000", "ok")).toMatchObject({ code: "session_not_found" });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
  });
});

describe("delete", () => {
  it("kills the tmux session, clears the record, settings and FIFO, and never touches the Transcript", async () => {
    const r = recording();
    const s = setup({ run: r.run, mainOf: readJsonl });
    const { id } = await created(s);
    const own = String(s.row()["claudeSessionId"]);
    const transcript = writeTranscript(s.dir, own, [userText("u1", "KEEP ME")]);
    const before = readFileSync(transcript, "utf8");
    const fifo = join(s.dir, "tui", `${id}.fifo`);
    expect(existsSync(fifo)).toBe(true);
    expect(existsSync(s.settingsPath(id))).toBe(true);
    // The manager stores the runtime's `detach` callback (the fixture's live source), not the listener's own.
    let frames = 0;
    expect(s.mgr.attach(id, {}, { onOutput: () => (frames += 1) })).toHaveProperty("scrollback");
    expect(await s.mgr.delete(id)).toBeUndefined();
    const kill = r.calls.find((c) => c.includes("kill-session"));
    expect(kill?.[kill.indexOf("-t") + 1]).toBe(tmuxNameOf(id));
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(fifo)).toBe(false);
    expect(existsSync(s.settingsPath(id))).toBe(false);
    // C5: the Claude Code transcript is read-only: it stays byte for byte.
    expect(readFileSync(transcript, "utf8")).toBe(before);
    // No runtime is left behind the deleted id: a FIFO chunk reaches no listener and its PTY was stopped.
    const pty = s.pty;
    s.mgr.onFifoChunk(id, Buffer.from("late\n"));
    expect(frames).toBe(0);
    expect(pty.kill).toHaveBeenCalled();
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
    expect(s.mgr.attach(id, {}, { onOutput: () => {} })).toMatchObject({ code: "session_not_found" });
  });

  it("deletes a running session too (no stop-first rule) and refuses an unknown one", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(s.mgr.list()[0]!.state).toBe("running");
    expect(await s.mgr.delete(id)).toBeUndefined();
    expect(await s.mgr.delete(id)).toMatchObject({ code: "session_not_found" });
  });

  it("a failed tmux kill keeps a live session: still attachable, still polled, settings kept (review MUST-FIX 1)", async () => {
    let dead = false;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("kill-session")) return { status: 1, stdout: "", stderr: "boom" };
      if (argv.includes("display-message")) return { status: 0, stdout: dead ? "120 36 1 0" : `120 36 0  ${REAL} claude\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const { id } = await created(s);
    let frames = 0;
    expect(s.mgr.attach(id, {}, { onOutput: () => (frames += 1) })).toHaveProperty("scrollback");
    expect(await s.mgr.delete(id)).toMatchObject({ code: "delete_failed" });
    expect(s.mgr.list()[0]!.id).toBe(id);
    expect(s.mgr.list()[0]!.state).toBe("running");
    expect(existsSync(s.settingsPath(id))).toBe(true);
    // The runtime was never dropped: the Attach PTY streams and a new tab can still attach (no zombie row).
    s.mgr.onFifoChunk(id, Buffer.from("live\n"));
    expect(frames).toBe(1);
    expect(s.mgr.attach(id, {}, { onOutput: () => {} })).toHaveProperty("scrollback");
    // Its poll still observes the pane: a dead pane marks it exited (the row is not left running forever).
    dead = true;
    await vi.waitFor(() => expect(s.mgr.list()[0]!.tuiState).toBe("exited"), { timeout: 5_000, interval: 100 });
  });

  it("a cleanup failure after the kill does not fail or half-apply the delete: record, settings and FIFO go (review SHOULD-FIX 3)", async () => {
    const s = setup();
    const { id } = await created(s);
    // Both cleanup paths now throw: a non-empty folder where the FIFO and the settings file were (removeSettings'
    // rmSync is non-recursive). The delete must still drop the record first and succeed (best-effort cleanup).
    const fifo = join(s.dir, "tui", `${id}.fifo`);
    rmSync(fifo, { force: true });
    mkdirSync(fifo, { recursive: true });
    writeFileSync(join(fifo, "x"), "x");
    const settings = s.settingsPath(id);
    rmSync(settings, { force: true });
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "x"), "x");
    expect(await s.mgr.delete(id)).toBeUndefined();
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(settings)).toBe(true); // cleanup could not remove it; the delete still applied
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
  });

  it("a delete during an in-flight restart is not resurrected by the restart (review SHOULD-FIX 5)", async () => {
    const ID = "11111111-2222-3333-4444-555555555555";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let restarting = false;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      // new-session of the restart stalls until the delete ran.
      if (argv.includes("new-session") && restarting) await gate;
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    s.seed([{ sessionId: ID, claudeSessionId: NEW, name: "demo", cwd: REAL, createdAt: 1_000, state: "exited", exitedAt: 2_000 }]);
    await s.mgr.start();
    restarting = true;
    const restart = s.mgr.restart(ID);
    await vi.waitFor(() => expect(restarting).toBe(true));
    // Give the restart time to reach its await on new-session.
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.mgr.delete(ID)).toBeUndefined();
    release();
    const outcome = await restart;
    expect(outcome).toMatchObject({ code: "session_not_found" });
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(join(s.dir, "tui", `${ID}.fifo`))).toBe(false);
  });
});
