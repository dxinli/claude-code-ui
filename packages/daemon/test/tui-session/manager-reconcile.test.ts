// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  const dir = o.stateDir ?? mkdtempSync(join(tmpdir(), "tui-rec-"));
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
  const spawnPty = vi.fn(() => pty);
  const makeSource = vi.fn(() => ({ start: () => {}, stop: () => {} }));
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
    spawnPty: spawnPty as never,
    writeMaster: () => 0,
    makeSource: makeSource as never,
    addProject: (cwd) => projects.push(cwd),
    now: () => 100 * SEVEN_DAYS,
    ...o,
  });
  const registry = join(dir, "tui-sessions.json");
  // The M2 hookToken is covered by registry.test.ts / manager-hooks.test.ts; these M1 row assertions compare the metadata.
  const rows = (): TuiMeta[] =>
    JSON.parse(readFileSync(registry, "utf8")).sessions.map((r: TuiMeta) => {
      delete r.hookToken;
      return r;
    });
  /** Seeds the registry as a previous daemon run left it. */
  const seed = (sessions: TuiMeta[]) => writeFileSync(registry, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  return { manager, dir, broadcasts, pty, projects, registry, rows, seed, spawnPty, makeSource };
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
    // The previous run's FIFO: nothing may keep writing to it after the tombstone is cleaned.
    mkdirSync(join(s.dir, "tui"), { recursive: true });
    writeFileSync(join(s.dir, "tui", `${ID}.fifo`), "stale");
    s.seed([meta()]);
    await s.manager.start();
    expect(t.calls.some((c) => c.includes("kill-session") && c.includes(tmuxNameOf(ID)))).toBe(true);
    expect(existsSync(join(s.dir, "tui", `${ID}.fifo`))).toBe(false);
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

  it("a create during the probe survives a probe that lists it: no replaced record, no second runtime", async () => {
    // The strong race: list-sessions is in flight when the create registers its record. The probe DOES list the new
    // name, so the reconcile classifies it as an orphan; it must not adopt/replace/re-wire the live record (one Attach
    // PTY, one FIFO reader — a doubled pair would fight over the size and split bytes, C4).
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const probeStarted = new Promise<void>((r) => (entered = r));
    let createdName: string | undefined;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("new-session")) {
        createdName = argv[argv.indexOf("-s") + 1];
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("list-sessions")) {
        entered();
        await gate;
        return { status: 0, stdout: `${createdName}\n`, stderr: "" };
      }
      if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const started = s.manager.start();
    await probeStarted;
    const created = await s.manager.create({ cwd: ROOT, name: "during" });
    const id = (created as { session: { id: string } }).session.id;
    release();
    await started;
    expect(s.manager.list().map((r) => r.id)).toEqual([id]);
    expect(s.manager.list()[0]!.state).toBe("running");
    expect(s.rows()).toEqual([expect.objectContaining({ sessionId: id, state: "running" })]);
    // The create's own runtime is the only one: no second spawn, no second FIFO reader.
    expect(s.spawnPty).toHaveBeenCalledTimes(1);
    expect(s.makeSource).toHaveBeenCalledTimes(1);
  });

  it("a create committed before the rows are read and listed by the probe keeps its one runtime", async () => {
    // The full M1-review reproduction: entries include the created row (restore must not replace its runtime) AND the
    // probe lists its name (the live plan must not rebuild a second Attach PTY/FIFO reader).
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const missingStarted = new Promise<void>((r) => (entered = r));
    let blocked = false;
    let createdName: string | undefined;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") {
        if (!blocked) {
          blocked = true;
          entered();
          await gate;
        }
        return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      }
      if (argv.includes("new-session")) {
        createdName = argv[argv.indexOf("-s") + 1];
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("list-sessions")) return { status: 0, stdout: `${createdName}\n`, stderr: "" };
      if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: `0  ${ROOT} claude`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const started = s.manager.start();
    await missingStarted;
    const created = await s.manager.create({ cwd: ROOT, name: "during" });
    const id = (created as { session: { id: string } }).session.id;
    release();
    await started;
    expect(s.manager.list()).toEqual([expect.objectContaining({ id, state: "running" })]);
    expect(s.rows()).toEqual([expect.objectContaining({ sessionId: id, state: "running" })]);
    expect(s.spawnPty).toHaveBeenCalledTimes(1);
    expect(s.makeSource).toHaveBeenCalledTimes(1);
  });

  it("a create committed before the rows are read and missing from the probe is not marked exited", async () => {    // The other half: the daemon blocks on tmux -V; the create completes and commits; the reconcile then reads the row
    // (must not replace the runtime) and its probe sees no such name (must not mark the live session exited).
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const missingStarted = new Promise<void>((r) => (entered = r));
    let blocked = false;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") {
        if (!blocked) {
          blocked = true;
          entered();
          await gate;
        }
        return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      }
      if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" }; // the probe misses the new name
      if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const started = s.manager.start();
    await missingStarted;
    const created = await s.manager.create({ cwd: ROOT, name: "during" });
    const id = (created as { session: { id: string } }).session.id;
    release();
    await started;
    expect(s.manager.list().map((r) => r.id)).toEqual([id]);
    expect(s.manager.list()[0]!.state).toBe("running");
    expect(s.rows()).toEqual([expect.objectContaining({ sessionId: id, state: "running" })]);
    expect(s.spawnPty).toHaveBeenCalledTimes(1);
    expect(s.makeSource).toHaveBeenCalledTimes(1);
  });

  it("a persisted exited row keeps its exitedAt (the 7-day prune still measures the real exit)", async () => {
    const oldExit = 100 * SEVEN_DAYS - 6 * 24 * 60 * 60 * 1000;
    const t = tmux({ sessions: [], listFails: "no server running on /x\n" });
    const s = setup({ run: t.run });
    s.seed([meta({ createdAt: oldExit - 1_000, state: "exited", exitedAt: oldExit, exitCode: 1 })]);
    await s.manager.start();
    expect(s.rows()[0]).toMatchObject({ state: "exited", exitedAt: oldExit, exitCode: 1 });
    s.manager.close();
    // Two days later the same row is 8 days past its exit: it is pruned, because the first reconcile did not reset
    // exitedAt to today (the regression: every daemon restart kept it under 7 days forever).
    const clock = { at: 100 * SEVEN_DAYS + 2 * 24 * 60 * 60 * 1000 };
    const later = setup({ stateDir: s.dir, run: tmux({ sessions: [] }).run, now: () => clock.at });
    await later.manager.start();
    expect(later.rows()).toEqual([]);
  });

  it("nothing to reconcile: no registry save and no sessions.changed", async () => {
    const s = setup({ run: tmux({ sessions: [] }).run });
    await s.manager.start();
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toEqual([]);
    expect(existsSync(s.registry)).toBe(false);
  });

  it("a reconcile in flight when close() runs cannot save an empty registry", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const probeStarted = new Promise<void>((r) => (entered = r));
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("list-sessions")) {
        entered();
        await gate;
        return { status: 0, stdout: `${tmuxNameOf(ID)}\n`, stderr: "" };
      }
      return { status: 0, stdout: "0  " + ROOT + " claude\n", stderr: "" };
    };
    const s = setup({ run });
    s.seed([meta()]);
    const started = s.manager.start();
    await probeStarted;
    s.manager.close(); // saves the restored row, clears records
    release();
    await started;
    expect(s.rows()).toEqual([meta()]); // the in-flight live apply must not rewrite it as empty
  });
});
