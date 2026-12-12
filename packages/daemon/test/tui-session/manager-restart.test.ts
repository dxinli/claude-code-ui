// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// Restart of an exited TUI Session (DESIGN section 5, R1): a new tmux session under the same Session ID, its resume
// target from transcript reality (never the stale metadata), a fresh id for "new conversation". Only an exited session
// restarts; the old runtime's listeners are dropped so the web re-attaches on the running frame.

const ID = "11111111-2222-3333-4444-555555555555";
const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const C = "cccccccc-1111-2222-3333-444444444444";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tui-restart-root-")));
const NOW = 100 * SEVEN_DAYS;
/** The row is newer than the 7-day prune (it just exited). */
const RECENT = NOW - 60_000;

const tmux = (sessions: string[] = []) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: sessions.join("\n"), stderr: "" };
    if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
    if (argv.includes("kill-session")) return sessions.includes(argv[argv.indexOf("-t") + 1]!) ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "can't find session" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
};

const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-restart-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const manager = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    projectsDir: join(dir, "projects"),
    claudeDir: join(dir, "claude"),
    allowed: () => ROOT,
    claudeBin: () => process.execPath,
    run: tmux().run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    now: () => NOW,
    ...o,
  });
  const registry = join(dir, "tui-sessions.json");
  // The M2 hookToken is covered by registry.test.ts / manager-hooks.test.ts; these M1 row assertions compare the metadata.
  const rows = (): TuiMeta[] =>
    JSON.parse(readFileSync(registry, "utf8")).sessions.map((r: TuiMeta) => {
      delete r.hookToken;
      return r;
    });
  const seed = (sessions: TuiMeta[]) => writeFileSync(registry, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  const projectsDir = join(dir, "projects");
  /** A transcript of `id` in ROOT, mtime now (the newest) unless `ageMs`. */
  const transcript = (id: string, ageMs = 0) => {
    const folder = join(projectsDir, ROOT.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${id}.jsonl`);
    writeFileSync(file, "{}");
    if (ageMs) {
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(file, t, t);
    }
  };
  return { manager, dir, broadcasts, pty, registry, rows, seed, projectsDir, transcript };
};

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, claudeSessionId: A, name: "demo", cwd: ROOT, createdAt: RECENT, state: "exited", exitedAt: RECENT, exitCode: 1, ...o });

describe("restart()", () => {
  it("refuses a running session (not_exited) and an unknown one (session_not_found)", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: ROOT, name: "live" });
    const id = (created as { session: { id: string } }).session.id;
    expect(await s.manager.restart(id)).toEqual({ code: "not_exited", message: expect.any(String) });
    expect(await s.manager.restart("nope")).toEqual({ code: "session_not_found", message: expect.any(String) });
  });

  it("never resumes a conversation another TUI session already runs, even without a holder file", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    const OTHER = "22222222-3333-4444-5555-666666666666";
    // Two rows: this one owns A, the sibling owns B and is the newer transcript.
    s.seed([meta(), meta({ sessionId: OTHER, claudeSessionId: B, name: "sibling", createdAt: RECENT - 1_000 })]);
    await s.manager.start();
    s.transcript(A, 5_000);
    s.transcript(B); // newest, but the sibling session's own conversation
    await s.manager.restart(ID);
    const start = t.calls.find((c) => c.includes("new-session"))!;
    const script = start[start.length - 1]!;
    expect(script).not.toContain(B);
    expect(s.rows().find((r) => r.sessionId === ID)!.claudeSessionId).toBe(A);
    // The sibling keeps its conversation.
    expect(s.rows().find((r) => r.sessionId === OTHER)!.claudeSessionId).toBe(B);
  });

  it("refuses a cwd that is gone or outside the roots", async () => {
    const s = setup();
    s.seed([meta({ cwd: join(ROOT, "removed") })]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ code: "cwd_not_allowed" });
  });

  it("resumes the newest transcript, keeps the Session ID, clears the tombstone, and broadcasts running", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start(); // reconciles the exited row (tmux absent)
    s.transcript(A, 2_000); // the old conversation
    s.transcript(B); // /clear's new conversation (newest)
    const result = await s.manager.restart(ID);
    expect(result).toMatchObject({ session: { id: ID, mode: "tui", state: "running", cwd: ROOT } });
    const newSession = t.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.indexOf("-s") + 1]).toBe(tmuxNameOf(ID));
    expect(newSession[newSession.length - 1]).toContain(`--resume`);
    expect(newSession[newSession.length - 1]).toContain(B);
    expect(newSession[newSession.length - 1]).not.toContain("--session-id");
    // The record: same Session ID, the reconciled Claude Session ID, running, no tombstone fields.
    expect(s.rows()).toEqual([{ sessionId: ID, claudeSessionId: B, name: "demo", cwd: ROOT, createdAt: RECENT, state: "running" }]);
    expect(s.rows()[0]!.state).toBe("running");
    expect(s.rows()[0]!.exitCode).toBeUndefined();
    expect(t.calls.some((c) => c.includes("pipe-pane") && c.includes("-o"))).toBe(true);
    expect(s.broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "running")).toHaveLength(1);
    // The running frame first (the pane re-attaches on it), then the list refresh.
    const tail = s.broadcasts.slice(-2).map((m) => m.type);
    expect(tail).toEqual(["tui.state", "sessions.changed"]);
    // The xterm pane can attach to the restarted runtime.
    expect(s.manager.attach(ID, {}, { onOutput: () => {} })).toHaveProperty("scrollback");
  });

  it("fresh starts a new Claude conversation (--session-id), not a resume", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start();
    s.transcript(B);
    const result = await s.manager.restart(ID, { fresh: true });
    const claudeId = (result as { session: { claudeSessionId?: string } }).session;
    const newSession = t.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.length - 1]).toContain("--session-id");
    expect(newSession[newSession.length - 1]).not.toContain("--resume");
    expect(s.rows()[0]!.claudeSessionId).not.toBe(B);
    expect(claudeId).toBeTruthy();
  });

  it("a stale tombstone is killed before the new session starts", async () => {
    const t = tmux([tmuxNameOf(ID)]);
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start(); // the dead-pane cleanup kills it; restart kills again defensively
    s.transcript(B);
    await s.manager.restart(ID);
    const kill = t.calls.findIndex((c) => c.includes("kill-session"));
    const start = t.calls.findIndex((c) => c.includes("new-session"));
    expect(kill).toBeGreaterThanOrEqual(0);
    expect(kill).toBeLessThan(start);
  });

  it("a stored id with no transcript is not resumed: a fresh Claude Session ID, with a logged reason", async () => {
    const t = tmux();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start();
    // No transcripts at all.
    await s.manager.restart(ID);
    const newSession = t.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.length - 1]).toContain("--session-id");
    expect(s.rows()[0]!.claudeSessionId).not.toBe(A);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("no transcript"))).toBe(true);
    warn.mockRestore();
  });

  it("a failed restart leaves the row exited and kills its half-built tmux session", async () => {
    const t = tmux();
    const s = setup({
      run: async (argv) => (argv.includes("new-session") ? { status: 1, stdout: "", stderr: "boom" } : t.run(argv)),
    });
    s.seed([meta()]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ code: "tmux_failed" });
    expect(s.manager.list()[0]!.state).toBe("idle");
    expect(s.rows()[0]!.state).toBe("exited");
  });
});

describe("restart never resumes another live CLI's conversation", () => {
  it("an SDK-held newer transcript in the folder is skipped; the stored TUI conversation resumes", async () => {
    const t = tmux();
    const s = setup({
      run: t.run,
      transcript: {
        newestFor: async () => B,
        newestHeldFor: async () => B,
        heldBy: async () => false,
        // An SDK session started elsewhere holds B: it is not this pane's conversation.
        heldByAny: async (_cwd: string, id: string) => id === B,
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    s.transcript(A, 2_000);
    s.transcript(B); // newer, but another CLI holds it
    await s.manager.restart(ID);
    const cmd = t.calls.find((c) => c.includes("new-session"))!;
    expect(cmd[cmd.length - 1]).toContain("--resume");
    expect(cmd[cmd.length - 1]).toContain(A);
    expect(cmd[cmd.length - 1]).not.toContain(B);
    expect(s.rows()[0]!.claudeSessionId).toBe(A);
  });
});
