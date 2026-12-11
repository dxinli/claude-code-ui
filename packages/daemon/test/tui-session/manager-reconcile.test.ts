// @module-tag user-visible
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// Startup reconcile through the manager (fake tmux/PTY seams, no real tmux or claude, C11): after a daemon restart a
// live session is reconnected with capture-pane backfill and re-piped exactly once, a dead pane is recorded then
// cleaned, a gone tmux is exited, an orphan is adopted, a stale exited row is pruned. Never an attach, never a resume.

const ID = "11111111-2222-3333-4444-555555555555";
const CLAUDE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER = "99999999-8888-7777-6666-555555555555";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tui-rec-root-")));
const GONE_CWD = join(ROOT, "removed");

/** A fake tmux: list-sessions answers `sessions`, display-message answers a pane per name, every argv is recorded. */
const tmux = (o: { sessions: string[]; panes?: Record<string, string>; listFails?: string; displayFails?: Record<string, string> } = { sessions: [] }) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) {
      if (o.listFails) return { status: 1, stdout: "", stderr: o.listFails };
      return { status: 0, stdout: o.sessions.join("\n") + (o.sessions.length ? "\n" : ""), stderr: "" };
    }
    if (argv.includes("display-message")) {
      const name = argv[argv.indexOf("-t") + 1]!;
      if (o.displayFails?.[name]) return { status: 1, stdout: "", stderr: o.displayFails[name]! };
      return { status: 0, stdout: (o.panes?.[name] ?? `0  ${ROOT} claude`) + "\n", stderr: "" };
    }
    if (argv.includes("capture-pane")) return { status: 0, stdout: `BACKFILL:${argv[argv.indexOf("-t") + 1]}`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run, verbs: () => calls.map((c) => c.find((w) => ["new-session", "kill-session", "pipe-pane", "capture-pane", "display-message", "list-sessions"].includes(w)) ?? c[0]) };
};

const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-rec-"));
  const broadcasts: ServerMessage[] = [];
  const pty = {
    fd: 3,
    _socket: { destroyed: false },
    onData: () => {},
    onExit: () => {},
    resize: () => {},
    kill: () => {},
  };
  const projects: string[] = [];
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
    addProject: (cwd) => projects.push(cwd),
    now: () => 100 * SEVEN_DAYS,
    ...o,
  });
  const registry = join(dir, "tui-sessions.json");
  const rows = (): TuiMeta[] => JSON.parse(readFileSync(registry, "utf8")).sessions;
  /** Seeds the registry as a previous daemon run left it. */
  const seed = (sessions: TuiMeta[]) => writeFileSync(registry, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  return { manager, dir, broadcasts, pty, projects, registry, rows, seed };
};

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, claudeSessionId: CLAUDE, name: "demo", cwd: ROOT, createdAt: 1_000, state: "running", ...o });

describe("start() reconcile", () => {
  it("tmux missing: nothing runs and the registry is untouched", async () => {
    const t = tmux();
    const s = setup({ run: async (argv) => (argv[1] === "-V" ? { status: 127, stdout: "", stderr: "not found" } : t.run(argv)) });
    s.seed([meta()]);
    await s.manager.start();
    expect(t.calls.filter((c) => !c.includes("-V"))).toEqual([]);
    expect(s.rows()).toEqual([meta()]);
    expect(s.manager.list().map((r) => r.id)).toEqual([ID]); // still listed, as its persisted state
  });

  it("a live session: unpipe then one pipe-pane, capture-pane backfill, sessions.changed once, no attach or resume", async () => {
    const t = tmux({ sessions: [tmuxNameOf(ID)] });
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start();
    const verbs = t.verbs();
    // Risk 4: the old daemon's tmux `cat` survives: the pipe is removed first, then re-made once.
    expect(verbs.filter((v) => v === "pipe-pane")).toEqual(["pipe-pane", "pipe-pane"]);
    const second = t.calls.find((c) => c.includes("pipe-pane") && c.includes("-o"))!;
    expect(second[second.indexOf("-t") + 1]).toBe(tmuxNameOf(ID));
    // The first pipe-pane has no -o (it removes the pipe).
    expect(t.calls.find((c) => c.includes("pipe-pane") && !c.includes("-o"))).toBeTruthy();
    expect(verbs).toContain("capture-pane");
    // No auto-attach and no auto-resume (A1 step 4): no new-session, no --resume.
    expect(verbs).not.toContain("new-session");
    expect(t.calls.some((c) => c.some((w) => w.includes("--resume")))).toBe(false);
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toHaveLength(1);
    expect(s.broadcasts.filter((m) => m.type === "tui.state")).toEqual([]);
    expect(s.manager.list()[0]!.state).toBe("running");
    expect(s.rows()).toEqual([meta()]);
    // addProject: the row's project surfaces in the sidebar.
    expect(s.projects).toEqual([ROOT]);
    // The backfilled screen is the first attach's replay.
    const attached = s.manager.attach(ID, {}, { onOutput: () => {} });
    expect(Buffer.from((attached as { scrollback: string }).scrollback, "base64").toString("utf8")).toBe(`BACKFILL:${tmuxNameOf(ID)}`);
  });

  it("a dead pane tombstone: its exit code is recorded and it is cleaned (killed)", async () => {
    const t = tmux({ sessions: [tmuxNameOf(ID)], panes: { [tmuxNameOf(ID)]: `1 3 ${ROOT} claude` } });
    const s = setup({ run: t.run });
    s.seed([meta()]);
    await s.manager.start();
    expect(t.calls.some((c) => c.includes("kill-session") && c.includes(tmuxNameOf(ID)))).toBe(true);
    expect(s.rows()).toEqual([meta({ state: "exited", exitCode: 3, exitedAt: 100 * SEVEN_DAYS })]);
    expect(s.manager.list()[0]!.state).toBe("idle"); // exited maps to the idle row state
    expect(s.manager.attach(ID, {}, { onOutput: () => {} })).toMatchObject({ code: "session_not_found" }); // no runtime
  });

  it("a gone tmux name is exited (no exitCode known); no tmux server at all is the same for every row", async () => {
    const s = setup({ run: tmux({ sessions: [] }).run });
    s.seed([meta(), meta({ sessionId: OTHER })]);
    await s.manager.start();
    expect(s.rows()).toEqual([
      meta({ state: "exited", exitedAt: 100 * SEVEN_DAYS }),
      meta({ sessionId: OTHER, state: "exited", exitedAt: 100 * SEVEN_DAYS }),
    ]);
    const none = setup({ run: tmux({ sessions: [], listFails: "no server running on /x\n" }).run });
    none.seed([meta()]);
    await none.manager.start();
    expect(none.rows()).toEqual([meta({ state: "exited", exitedAt: 100 * SEVEN_DAYS })]);
  });

  it("an entry whose cwd is gone is exited, never adopted back", async () => {
    const t = tmux({ sessions: [tmuxNameOf(ID)] });
    const s = setup({ run: t.run });
    s.seed([meta({ cwd: GONE_CWD })]);
    await s.manager.start();
    expect(s.rows()).toEqual([meta({ cwd: GONE_CWD, state: "exited", exitedAt: 100 * SEVEN_DAYS })]);
    // Not killed (it may be an operator's session) and no pipe-pane to it.
    expect(t.calls.some((c) => c.includes("kill-session"))).toBe(false);
    expect(t.calls.some((c) => c.includes("pipe-pane"))).toBe(false);
  });

  it("an orphan ccui_<uuid> is adopted with that id, its folder name, and is never killed", async () => {
    const t = tmux({ sessions: [tmuxNameOf(ID), "work"] });
    const s = setup({ run: t.run });
    s.seed([]);
    await s.manager.start();
    expect(t.calls.some((c) => c.includes("kill-session"))).toBe(false);
    const [row] = s.rows();
    expect(row).toMatchObject({ sessionId: ID, name: ROOT.split("/").pop(), cwd: ROOT, state: "running" });
    expect(s.manager.list().map((r) => r.id)).toEqual([ID]);
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toHaveLength(1);
    expect(s.projects).toEqual([ROOT]);
  });

  it("an orphan in a forbidden cwd is refused (killed) and listed by nobody", async () => {
    const t = tmux({ sessions: [tmuxNameOf(ID)], panes: { [tmuxNameOf(ID)]: `0  /forbidden place claude` } });
    const s = setup({ run: t.run });
    s.seed([]);
    await s.manager.start();
    expect(t.calls.some((c) => c.includes("kill-session") && c.includes(tmuxNameOf(ID)))).toBe(true);
    expect(s.manager.list()).toEqual([]);
    expect(s.rows()).toEqual([]);
  });

  it("an exited row older than 7 days is pruned (its tombstone killed); a running row never is", async () => {
    const t = tmux({ sessions: [tmuxNameOf(OTHER)] });
    const s = setup({ run: t.run });
    s.seed([
      meta({ createdAt: 1, state: "exited", exitCode: 1, exitedAt: 1 }),
      meta({ sessionId: OTHER, createdAt: 1, state: "running" }),
    ]);
    await s.manager.start();
    expect(s.rows().map((r) => r.sessionId)).toEqual([OTHER]);
    expect(s.manager.list().map((r) => r.id)).toEqual([OTHER]);
  });

  it("a session created while reconcile is probing is not lost (the save rewrites the live records)", async () => {
    // A slow probe: the create lands while list-sessions is in flight.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t = tmux({ sessions: [] });
    const s = setup({
      run: async (argv) => {
        if (argv.includes("list-sessions")) await gate;
        return t.run(argv);
      },
    });
    const started = s.manager.start();
    const created = await s.manager.create({ cwd: ROOT, name: "during" });
    const id = (created as { session: { id: string } }).session.id;
    release();
    await started;
    expect(s.manager.list().map((r) => r.id)).toEqual([id]);
    expect(s.rows().map((r) => r.sessionId)).toEqual([id]);
    expect(s.rows()[0]!.state).toBe("running");
  });
});
