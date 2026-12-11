// The TUI Session manager (DESIGN sections 3/5): the tmux adapter, the persisted registry (<stateDir>/tui-sessions.json),
// the in-memory records (running and exited) and the startup reconcile. M0: one session end-to-end (create → attach →
// input/resize → replay). M1: the registry is the source of truth for which sessions exist; `start()` reconciles tmux
// reality once, never blocking `listen`, and never attaching or resuming (A1 step 4); `restart()` starts an exited
// session again from transcript reality (Q4/Q5); a 30 s drift poll re-reconciles a `/clear` inside the TUI.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { ServerMessage, SessionListItem } from "@claude-ui/protocol";
import { tuiTerminalId } from "@claude-ui/protocol";
import { createTuiRuntime, type TuiRuntime } from "./runtime.ts";
import type { IPty } from "node-pty";
import { createTmuxAdapter, startCommand, type TmuxAdapter, type TmuxAdapterOptions } from "./tmux.ts";
import { ensureFifo, fifoPath, makeFifo, type FifoSource } from "./fifo.ts";
import { TUI_RING_BUFFER_BYTES, TuiRingBuffer } from "./ring-buffer.ts";
import { createRegistry, metaOf } from "./registry.ts";
import { decide, tmuxNameOf, type PaneInfo } from "./reconcile.ts";
import { createTranscriptProbe, resumeTarget, type TranscriptProbe } from "./transcript-probe.ts";

/** One manager failure as the wire sees it (dispatch answers it via r.fail). */
export type TuiManagerFailure = { code: string; message: string };

export type CreateTuiSession = { cwd: string; name: string; resume?: "new" | "last" };

/** One subscriber of a session's Live Output (its connection is the drop/replay unit). */
export type TuiListener = { onOutput: (data: string) => void; backlog?: () => number; detach?: () => void };

/** One session's Live Output ring cap (ADR-0007): configurable per manager, 1 MiB default. */
export type TuiManagerOptions = TmuxAdapterOptions & {
  /** The tmux socket's directory: also the FIFO's and the registry's (an isolated instance gets an isolated state, Q3). */
  stateDir: string;
  /** The Claude projects folder (`~/.claude/projects`): transcript reality for the resume target and the /clear drift. */
  projectsDir?: string;
  /** The Claude config folder (`~/.claude`): `sessions/<pid>.json` tells whether a live CLI holds a Claude Session ID. */
  claudeDir?: string;
  allowed?: (path: unknown) => string | undefined;
  claudeBin?: () => string;
  broadcast?: (m: ServerMessage) => void;
  /** Each running session's cwd is a project, so its row lists in session.list (R15). */
  addProject?: (cwd: string) => void;
  ringBytes?: number;
  /** The transcript seam (tests); default: readdir/stat the projects folder and the CLI holder files. */
  transcript?: TranscriptProbe;
  /** The /clear drift poll interval (default 30 s; tests shorten it). */
  driftMs?: number;
  now?: () => number;
  /** Runtime seams (tests): the Attach PTY spawn, the master write, and the FIFO source factory. */
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
};

/** The registry row the protocol export merges into session.list (Q6: merge only here, listSessions stays SDK, C10). */
export type TuiSessionRow = Omit<SessionListItem, "mode" | "live"> & { mode: "tui"; live: true };

/** The manager's view of one TUI Session: its persisted fields plus this run's runtime state. */
export type TuiRecord = {
  sessionId: string;
  claudeSessionId: string;
  name: string;
  cwd: string;
  createdAt: number;
  state: "running" | "exited";
  exitCode?: number;
  exitedAt?: number;
  /** Absent for an exited record (nothing runs; attach is session_not_found). */
  runtime?: TuiRuntime;
  listeners: Map<object, TuiListener>;
  poll?: NodeJS.Timeout;
  exited?: boolean;
  /** Consecutive polls that saw a dead pane whose exit status was not readable yet (a signal-killed pane never reports one). */
  deadNoCode?: number;
  /** The one exit path: state exited, the poll stopped, tui.state broadcast, the registry saved. */
  setExited: () => void;
};

export type TuiManager = {
  /** Creates a TUI session in `cwd` (the area has already gated the path with `allowed`). */
  create(o: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** Atomically subscribes `owner`'s listener and snapshots the ring (Q1); a gone session is session_not_found. */
  attach(sessionId: string, owner: object, l: TuiListener): { scrollback: string } | TuiManagerFailure;
  detach(sessionId: string, owner: object): void;
  detachAll(owner: object): void;
  /** The input/resize seam of a `tui:` terminal id (area-terminal routes into it, Q1). */
  terminal(id: string): { sessionId: string; write(data: string): "unknown_terminal" | "input_backlog" | "write_failed" | undefined; resize(cols: number, rows: number): void } | undefined;
  /** The protocol-export rows (Q6): every record, stopped ones included (exited maps to the idle row state). */
  list(): TuiSessionRow[];
  /** The cwd a stored session runs in (the area's `isRemoving` gate on restart); undefined when unknown. */
  sessionCwd(sessionId: string): string | undefined;
  /** The startup reconcile (ADR-0002): idempotent, non-blocking, never attaches or resumes. */
  start(): Promise<void>;
  /** Resolves when the reconcile has applied and broadcast (test seam). */
  readonly ready: Promise<void>;
  /** Starts an exited session again in a new tmux session (same Session ID); resume from transcript reality, or `fresh`. */
  restart(sessionId: string, o?: { fresh?: boolean }): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** Test seam: one FIFO chunk of a live session (the poller's path in production). */
  onFifoChunk(sessionId: string, chunk: Buffer): void;
  /** Never kills tmux (C3): stops the pollers, the FIFO readers and the Attach PTYs, saves the registry. */
  close(): void;
  /** Every process's own exit (main.ts's `process.on("exit")`): kills the Attach PTYs only, never tmux, no I/O beyond saving. */
  closeProcess(): void;
  readonly adapter: TmuxAdapter;
};

const STATE_POLL_MS = 500;
/** The /clear drift poll (plan Q5): a poll, not a watcher; 30 s is inside one manual A7 step. */
const DRIFT_MS = 30_000;

export function createTuiManager(o: TuiManagerOptions): TuiManager {
  const adapter = createTmuxAdapter(o);
  const registry = createRegistry({ file: `${o.stateDir}/tui-sessions.json`, now: o.now });
  const transcript = o.transcript ?? (o.projectsDir ? createTranscriptProbe({ projectsDir: o.projectsDir, claudeDir: o.claudeDir ?? `${process.env.HOME ?? ""}/.claude` }) : undefined);
  const now = o.now ?? Date.now;
  const records = new Map<string, TuiRecord>();
  const broadcast = (m: ServerMessage) => o.broadcast?.(m);
  /** After close(): no async continuation (a drift tick, a reconcile in flight) may mutate records or save the registry. */
  let closed = false;

  /** The wire row of one record (Q6 shape): an exited session is the idle row state (protocol list semantics). */
  const row = (r: TuiRecord): TuiSessionRow => ({
    id: r.sessionId,
    cwd: r.cwd,
    state: r.state === "exited" ? "idle" : "running",
    model: "default",
    permissionMode: "default",
    effort: "default",
    mode: "tui",
    terminalId: tuiTerminalId(r.sessionId),
    permissionModes: [],
    title: r.name,
    lastActivity: r.createdAt,
    archived: false,
    transcript: false,
    live: true,
    // The base state on the row itself: a page load or a daemon restart seeds the header from the list, so an exited
    // row shows Restart without waiting for a tui.state frame that reconcile does not send (M1 review).
    tuiState: r.state,
  });

  const record = (sessionId: string): TuiRecord | undefined => records.get(sessionId);

  /** Saves every record (running and exited) as the registry: the whole set, read from `records` at save time (a create
   *  during a reconcile is included, risk 1). A failed save is logged and stays in memory (the next save writes it). */
  const commit = () => {
    if (closed) return; // close() saved the last-good rows; an async continuation must not write an empty registry
    try {
      registry.change((d) => (d.sessions = [...records.values()].map(metaOf)));
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };

  /** A cwd still usable: exists and inside the allowlisted roots. */
  const cwdOk = (cwd: string) => {
    if (o.allowed && !o.allowed(cwd)) return false;
    try {
      return statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };

  /** The runtime of one running session (create, reconcile #1, restart): FIFO reader, ring, one Attach PTY, listeners. */
  const wireRuntime = (rec: TuiRecord, holder: { rec: TuiRecord }) => {
    const fifo = fifoPath(o.stateDir, rec.sessionId);
    holder.rec = rec;
    const runtime = createTuiRuntime({
      sessionId: rec.sessionId,
      tmuxName: tmuxNameOf(rec.sessionId),
      attachArgv: adapter.attachArgv(tmuxNameOf(rec.sessionId)),
      cwd: rec.cwd,
      fifoPath: fifo,
      ring: new TuiRingBuffer(o.ringBytes ?? TUI_RING_BUFFER_BYTES),
      hasSession: (n) => adapter.hasSession(n),
      // A second Attach PTY death, tmux still alive: exited, and the pane poll stops (it is done).
      onState: (state) => {
        if (state === "exited") holder.rec.setExited();
      },
      ...(o.spawnPty && { spawnPty: o.spawnPty }),
      ...(o.writeMaster && { writeMaster: o.writeMaster }),
      ...(o.makeSource && { makeSource: o.makeSource }),
    });
    rec.runtime = runtime;
    return runtime;
  };

  /** Starts the runtime: capture-pane seeds the ring before any live draw (Q6.7), then the Attach PTY and the FIFO reader.
   *  `capture`: the screen read by the caller before it touched the pane's pipe (the reconcile), else read here. */
  const startRuntime = async (rec: TuiRecord, capture?: string) => {
    const holder = { rec };
    const runtime = wireRuntime(rec, holder);
    let screen = capture ?? "";
    if (capture === undefined)
      try {
        screen = await adapter.capturePane(tmuxNameOf(rec.sessionId));
      } catch {}
    if (screen) runtime.seedRing(Buffer.from(screen));
    runtime.start();
    // The exit poll (DESIGN section 6.3): pane_dead is the signal; unref'd, cleared on exit and close.
    clearInterval(rec.poll);
    rec.poll = setInterval(() => void pollExit(rec), STATE_POLL_MS);
    rec.poll.unref?.();
    o.addProject?.(rec.cwd);
  };

  /** Drops the runtime of a record (listeners are told nothing extra: the state frame follows) and stops its poll. */
  const dropRuntime = (rec: TuiRecord) => {
    clearInterval(rec.poll);
    rec.poll = undefined;
    for (const l of rec.listeners.values()) l.detach?.();
    rec.listeners.clear();
    rec.runtime?.close();
    rec.runtime = undefined;
  };

  const create = async ({ cwd, name, resume }: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (o.allowed && !o.allowed(cwd)) return { code: "cwd_not_allowed", message: `not inside the allowlisted roots: ${cwd}` };
    const bin = o.claudeBin?.();
    if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude CLI at ${bin ?? "(unset)"} is missing` };
    if (await adapter.missing()) return { code: "tmux_missing", message: "tmux is not installed; install it to run TUI sessions" };
    if (resume === "last") return { code: "bad_request", message: 'resume: "last" needs a per-project choice; M3 restores it' };
    try {
      statSync(cwd).isDirectory();
    } catch {
      return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${cwd}` };
    }
    const sessionId = randomUUID();
    const claudeSessionId = randomUUID();
    let created = false; // new-session ran: a later failure kills it, never leaving an unmanaged tombstone
    // DESIGN section 7: the tmux name carries the whole Session ID (reconcile maps it back unambiguously).
    const tmuxName = tmuxNameOf(sessionId);
    try {
      await adapter.ensureConfig();
      await adapter.newSession(tmuxName, cwd, 120, 36, startCommand({ cwd, claudeBin: bin, sessionId: claudeSessionId, resume }));
      created = true;
      await makeFifo(fifoPath(o.stateDir, sessionId));
      await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
      await adapter.setSessionOptions(tmuxName);
      const rec: TuiRecord = { sessionId, claudeSessionId, name, cwd, createdAt: now(), state: "running", listeners: new Map(), setExited: () => {} };
      rec.setExited = () => markExited(rec);
      records.set(sessionId, rec);
      commit(); // the row survives a daemon restart from here on
      await startRuntime(rec);
      broadcast({ type: "tui.state", sessionId, state: "running" });
      broadcast({ type: "sessions.changed" });
      startDrift();
      return { session: row(rec) as unknown as SessionListItem };
    } catch (err) {
      // A partial create after new-session: no half-wired session is left behind (tmux killed, nothing registered).
      const rec = records.get(sessionId);
      if (rec) dropRuntime(rec);
      if (created)
        try {
          await adapter.killSession(tmuxName);
        } catch {}
      records.delete(sessionId);
      commit();
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
  };

  /** The one exit path (pane_dead poll, a gone tmux server, a second Attach PTY death): idempotent. */
  const markExited = (rec: TuiRecord, exitCode?: number) => {
    if (rec.exited) return;
    rec.exited = true;
    rec.state = "exited";
    rec.exitCode = exitCode;
    rec.exitedAt = now();
    const runtime = rec.runtime;
    rec.runtime = undefined;
    clearInterval(rec.poll);
    rec.poll = undefined;
    for (const l of rec.listeners.values()) l.detach?.();
    rec.listeners.clear();
    runtime?.close();
    commit();
    broadcast({ type: "tui.state", sessionId: rec.sessionId, state: "exited" });
  };

  const pollExit = async (rec: TuiRecord) => {
    if (rec.exited) return;
    try {
      const info = await adapter.inspect(tmuxNameOf(rec.sessionId));
      if (info.dead) {
        // pane_dead_status is empty right at the exit (seen once) but a signal-killed pane never reports one ("80 24 1"):
        // wait a couple of polls for a code, then record the exit with an unknown code rather than never exiting.
        const code = /^-?\d+$/.test(info.deadStatus) ? Number(info.deadStatus) : undefined;
        if (code === undefined) {
          rec.deadNoCode = (rec.deadNoCode ?? 0) + 1;
          if (rec.deadNoCode <= 2) return;
        } else rec.deadNoCode = 0;
        console.log(`tui ${rec.sessionId}: pane dead (exit ${code ?? "unknown"}); recording the exit`);
        markExited(rec, code);
      } else rec.deadNoCode = 0;
    } catch {
      // A gone tmux server answers like a dead pane: mark it exited too.
      markExited(rec);
    }
  };

  const attach = (sessionId: string, owner: object, l: TuiListener): { scrollback: string } | TuiManagerFailure => {
    const rec = record(sessionId);
    if (!rec?.runtime) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // Atomic (Q1): register and snapshot in one synchronous step, no await between them. A re-attach of the same
    // owner replaces its previous runtime listener: the old one would stream to a stale callback.
    const previous = rec.listeners.get(owner);
    const { scrollback, detach } = rec.runtime.attach(l.onOutput, l.backlog);
    previous?.detach?.();
    rec.listeners.set(owner, { ...l, detach });
    broadcast({ type: "tui.state", sessionId, state: rec.state, attached: true });
    return { scrollback };
  };

  const detach = (sessionId: string, owner: object) => {
    const rec = record(sessionId);
    const l = rec?.listeners.get(owner);
    if (rec && l) {
      l.detach?.();
      rec.listeners.delete(owner);
      if (!rec.listeners.size) broadcast({ type: "tui.state", sessionId, state: rec.state, attached: false });
    }
  };

  const detachAll = (owner: object) => {
    for (const [id] of records) detach(id, owner);
  };

  const terminal = (id: string) => {
    if (!id.startsWith("tui:")) return undefined;
    const rec = record(id.slice(4));
    if (!rec?.runtime) return undefined;
    const runtime = rec.runtime;
    return {
      sessionId: rec.sessionId,
      write: (data: string) => runtime.write(data),
      resize: (cols: number, rows: number) => runtime.resize(cols, rows),
    };
  };

  // ---- Startup reconcile (plan section 2) -------------------------------------------------------------------------------

  /** The apply of one plan: the tmux/fs side effects; the record map is rewritten as plans are applied. */
  /** The exited state of a record: stamp `exitedAt` only on a running→exited transition (a persisted exited row keeps
   *  the real exit time, which is what the 7-day prune measures). `code` undefined keeps the row's last known code. */
  const exitRecord = (rec: TuiRecord, code?: number) => {
    if (rec.state !== "exited") rec.exitedAt = now();
    rec.state = "exited";
    rec.exited = true;
    if (code !== undefined) rec.exitCode = code;
  };

  const applyPlan = async (plans: ReturnType<typeof decide>) => {
    let changed = false;
    for (const p of plans) {
      if (closed) return changed; // close() won: no record may change after its last-good save
      const current = "sessionId" in p ? record(p.sessionId) : undefined;
      // A record with a runtime is live in THIS process (create() before/during the reconcile): a plan based on the
      // pre-reconcile row must neither replace it, rebuild a second runtime, nor mark it exited while its PTY runs (M1
      // review #1). Only the create's own row owns it.
      if (current?.runtime && p.kind !== "live") continue;
      if (p.kind === "prune") {
        const rec = current;
        if (rec?.runtime) continue;
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
        } catch {}
        rec && dropRuntime(rec);
        records.delete(p.sessionId);
        changed = true;
      } else if (p.kind === "live") {
        const rec = current;
        // A create during the probe already wired its runtime: it is not an orphan to rebuild (risk 1).
        if (!rec || rec.runtime) continue;
        try {
          await rebuildLive(rec);
          changed = true;
        } catch (e) {
          console.warn(`tui ${rec.sessionId}: reconnect failed, marking it exited:`, e);
          rec.runtime = undefined;
          rec.exited = false;
          markExited(rec);
          changed = true;
        }
      } else if (p.kind === "dead") {
        // Row 2: the tombstone is recorded (exit code, time) then cleaned. An already-exited row keeps its exitedAt so
        // the 7-day prune still measures from the real exit (M1 review #4).
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
          console.log(`tui ${p.sessionId}: dead pane tombstone recorded (exit ${p.exitCode ?? "unknown"}) and cleaned`);
        } catch (e) {
          console.warn(`tui ${p.sessionId}: a dead tombstone stays (kill-session failed):`, e);
        }
        changed = true;
      } else if (p.kind === "gone") {
        // Rows 3/4/10: tmux gone (or the cwd unusable): exited, no kill. A persisted exited row keeps its exitedAt.
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        changed = true;
      } else if (p.kind === "adopt") {
        // Row 5: a live ccui_* with no row: the name's id when it is ccui_<uuid> (a lost registry keeps the ids).
        // A create during the probe already owns this id and its runtime: not an orphan (guarded above).
        // A live CLI's transcript is the conversation it is really in; else the newest of the folder; else a fresh id.
        const claudeSessionId = (await transcript?.newestHeldFor(p.cwd).catch(() => undefined)) ?? (await transcript?.newestFor(p.cwd).catch(() => undefined)) ?? randomUUID();
        const rec: TuiRecord = {
          sessionId: p.sessionId,
          claudeSessionId,
          name: p.cwd.split("/").filter(Boolean).pop() ?? p.cwd,
          cwd: p.cwd,
          createdAt: now(),
          state: "running",
          listeners: new Map(),
          setExited: () => {},
        };
        rec.setExited = () => markExited(rec);
        records.set(p.sessionId, rec);
        console.log(`tui ${p.sessionId}: adopted the tmux session ${tmuxNameOf(p.sessionId)} (no registry row)`);
        try {
          await rebuildLive(rec);
        } catch (e) {
          console.warn(`tui ${p.sessionId}: adopting failed, marking it exited:`, e);
          rec.exited = false;
          markExited(rec);
        }
        changed = true;
      } else if (p.kind === "refuse") {
        // Row 6: an orphan in a forbidden cwd is ours to clean (it was ccui_*, never shown).
        try {
          await adapter.killSessionQuiet(p.tmuxName);
          console.log(`tui: killed the orphan tmux session ${p.tmuxName} (cwd outside the roots: ${p.cwd})`);
        } catch (e) {
          console.warn(`tui: could not kill the orphan ${p.tmuxName}:`, e);
        }
      }
    }
    return changed;
  };

  /** Row 1 / row 5: a live pane reconnects: unpipe, re-pipe once (risk 4: the old daemon's `cat` survives), backfill, runtime. */
  const rebuildLive = async (rec: TuiRecord) => {
    const tmuxName = tmuxNameOf(rec.sessionId);
    rec.state = "running";
    rec.exited = false;
    rec.exitCode = undefined;
    rec.exitedAt = undefined;
    // The backfill first: pipe-pane writes the pane's CURRENT screen into the pipe when it starts, and unpipe-pane
    // clears the pipe; capture-pane before both keeps the backfill from doubling the whole screen into the ring.
    let capture = "";
    try {
      capture = await adapter.capturePane(tmuxName);
    } catch {}
    // The old pipe-pane's `cat` is a tmux child that outlived the daemon: removed before the one new pipe (a second
    // writer on the same FIFO would confuse the reader, risk 4).
    await adapter.unpipePane(tmuxName);
    await ensureFifo(fifoPath(o.stateDir, rec.sessionId));
    await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, rec.sessionId));
    await startRuntime(rec, capture);
  };

  let started: Promise<void> | undefined;
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((r) => (resolveReady = r));
  const start = (): Promise<void> => {
    if (started) return started;
    started = (async () => {
      if (await adapter.missing()) {
        if (closed) return;
        console.warn("tui: tmux missing; TUI sessions are not reconciled");
        // The persisted rows stay listed as exited: without tmux nothing is known to run (the registry is untouched).
        for (const m of registry.get().sessions) {
          if (records.get(m.sessionId)?.runtime) continue; // a create before start owns its row
          const rec = restoreRecord(m);
          if (rec.state === "running") {
            rec.state = "exited";
            rec.exited = true;
          }
          records.set(m.sessionId, rec);
        }
        return;
      }
      if (closed) return;
      const entries = registry.get().sessions;
      // The rows exist before any browser connects (a page connecting mid-reconcile sees them). A record create()
      // already put in `records` is never replaced: the restored object has no runtime and would double every reader
      // and Attach PTY (M1 review #1). Metadata is merged only into a record without a runtime.
      for (const m of entries) {
        const cur = records.get(m.sessionId);
        if (!cur) {
          records.set(m.sessionId, restoreRecord(m));
          continue;
        }
        if (cur.runtime) continue;
        Object.assign(cur, { claudeSessionId: m.claudeSessionId, name: m.name, cwd: m.cwd, createdAt: m.createdAt, state: m.state, exited: m.state === "exited" });
        if (m.exitCode !== undefined) cur.exitCode = m.exitCode;
        if (m.exitedAt !== undefined) cur.exitedAt = m.exitedAt;
      }
      let live = new Map<string, PaneInfo>();
      try {
        const probe = await adapter.reconcileProbe();
        live = probe.panes;
      } catch (e) {
        if (closed) return;
        console.warn("tui: reconcile probe failed, treating every session as gone:", e);
      }
      if (closed) return;
      const plans = decide(entries, live, { now: now(), cwdOk, newId: randomUUID });
      // Nothing to reconcile (no rows, no ccui_* tmux session): no save, no list refresh (a browser's first
      // session.list already answers the empty list; a stray broadcast would make unrelated clients refresh).
      const changed = entries.length || plans.length ? await applyPlan(plans) : false;
      if (closed) return;
      if (changed) {
        commit(); // one save per apply round (the registry is the source of truth from here on)
        broadcast({ type: "sessions.changed" });
      }
      startDrift();
      console.log(
        `tui: reconciled ${entries.length} session(s): ${plans.map((p) => p.kind).join(", ") || "none"}${live.size ? `, ${live.size} live pane(s)` : ""}`,
      );
    })().finally(resolveReady);
    return started;
  };

  /** The record of a persisted row: an exited one has no runtime, a running one is rebuilt by its plan. */
  const restoreRecord = (m: { sessionId: string; claudeSessionId: string; name: string; cwd: string; createdAt: number; state: "running" | "exited"; exitCode?: number; exitedAt?: number }): TuiRecord => {
    const rec: TuiRecord = {
      sessionId: m.sessionId,
      claudeSessionId: m.claudeSessionId,
      name: m.name,
      cwd: m.cwd,
      createdAt: m.createdAt,
      state: m.state,
      listeners: new Map(),
      setExited: () => {},
      ...(m.exitCode !== undefined && { exitCode: m.exitCode }),
      ...(m.exitedAt !== undefined && { exitedAt: m.exitedAt }),
      ...(m.state === "exited" && { exited: true }),
    };
    rec.setExited = () => markExited(rec);
    return rec;
  };

  // ---- /clear drift (plan Q5) ---------------------------------------------------------------------------------------------

  let drift: NodeJS.Timeout | undefined;
  /** One tick: per running record's cwd, the newest transcript; if a live CLI holds it and it is not the stored one, reconcile. */
  const driftTick = async () => {
    if (closed || !transcript) return;
    const running = [...records.values()].filter((r) => r.state === "running" && r.runtime);
    if (!running.length) return;
    // The newest transcript a live CLI holds (not merely the newest: a `/clear` can leave the two files in the same mtime
    // instant, and a sibling SDK session's newer file is not this pane's conversation). None held: nothing this tick.
    // The floor is the record's own creation (Q5) — a long-running session's transcript is minutes old, not seconds.
    for (const rec of running) {
      let id: string | undefined;
      try {
        id = await transcript.newestHeldFor(rec.cwd, rec.createdAt - 60_000);
      } catch {}
      if (closed) return; // close() saved the last-good rows: this in-flight tick must not save again
      if (!id || id === rec.claudeSessionId) continue;
      const old = rec.claudeSessionId;
      rec.claudeSessionId = id;
      commit();
      console.log(`tui ${rec.sessionId}: Claude Session ID re-reconciled (${old} → ${id})`);
    }
  };
  const startDrift = () => {
    // Only while a record runs; close() clears it (nothing to poll when every session is stopped).
    if (closed || drift || !transcript || ![...records.values()].some((r) => r.state === "running")) return;
    drift = setInterval(() => void driftTick(), o.driftMs ?? DRIFT_MS);
    drift.unref?.();
  };

  // ---- Restart (plan Q4) --------------------------------------------------------------------------------------------------

  const restart = async (sessionId: string, { fresh = false } = {}): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (closed) return { code: "tmux_failed", message: "the daemon is shutting down" };
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    if (rec.state !== "exited") return { code: "not_exited", message: `TUI session ${sessionId} is running; close it inside the terminal instead` };
    if (!cwdOk(rec.cwd)) return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${rec.cwd}` };
    const bin = o.claudeBin?.();
    if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude CLI at ${bin ?? "(unset)"} is missing` };
    if (await adapter.missing()) return { code: "tmux_missing", message: "tmux is not installed; install it to run TUI sessions" };
    // The resume target is transcript reality (Q5): the newest transcript within the floor wins (a `/clear` typed just
    // before the exit), else the stored id only when its file exists, else a fresh conversation.
    // At restart no CLI is alive for this pane, but an SDK sibling in the same folder may hold the newest transcript:
    // such a conversation is never the resumed target (M1 review #3).
    const target = transcript && o.projectsDir
      ? await resumeTarget({
          projectsDir: o.projectsDir,
          cwd: rec.cwd,
          stored: rec.claudeSessionId,
          fresh,
          createdAt: rec.createdAt,
          held: (id) => transcript.heldByAny(rec.cwd, id),
        })
      : fresh
        ? { claudeSessionId: randomUUID(), resumed: false as const, reason: "fresh" as const }
        : { claudeSessionId: rec.claudeSessionId, resumed: true as const, reason: "stored" as const };
    if (target.reason === "no-file") console.warn(`tui ${sessionId}: no transcript for the stored Claude Session ID; starting a new conversation`);
    const tmuxName = tmuxNameOf(sessionId);
    // Before anything touches the same-named tmux session: the old runtime (FIFO reader, Attach PTY, poll) is gone, so a
    // second reader/PTY can never overlap the new session (M1 review #6). Normally the exit path already dropped it.
    dropRuntime(rec);
    try {
      await adapter.ensureConfig();
      // A leftover tombstone (exited before a reconcile, or a failed kill) holds the name: cleaned first.
      await adapter.killSessionQuiet(tmuxName);
      await adapter.newSession(tmuxName, rec.cwd, 120, 36, startCommand({ cwd: rec.cwd, claudeBin: bin, sessionId: target.claudeSessionId, resume: target.resumed ? target.claudeSessionId : undefined }));
    } catch (err) {
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
    try {
      await ensureFifo(fifoPath(o.stateDir, sessionId));
      await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
      await adapter.setSessionOptions(tmuxName);
      rec.claudeSessionId = target.claudeSessionId;
      rec.state = "running";
      rec.exited = false;
      rec.exitCode = undefined;
      rec.exitedAt = undefined;
      commit();
      await startRuntime(rec);
    } catch (err) {
      try {
        await adapter.killSession(tmuxName);
      } catch {}
      // Still the pre-restart exited row: its exitedAt/exitCode are the real ones (a failed restart does not age it).
      rec.state = "exited";
      rec.exited = true;
      commit();
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
    broadcast({ type: "tui.state", sessionId, state: "running" });
    broadcast({ type: "sessions.changed" });
    return { session: row(rec) as unknown as SessionListItem };
  };

  const close = () => {
    // Graceful stop only (server.close, stopAll): at most stops our pollers, FIFO readers and Attach PTYs; never
    // kill-session (C3). A signal does not run this: every transition calls commit() synchronously, so the file is
    // always last-good; the tmux server is detached and survives (the running Attach PTY child included).
    if (closed) return;
    for (const rec of records.values()) {
      clearInterval(rec.poll);
      rec.poll = undefined;
      rec.runtime?.close();
    }
    clearInterval(drift);
    drift = undefined;
    // Save while `closed` is still false, then fence every async continuation out (a drift tick or reconcile in
    // flight would otherwise save the now-empty records, M1 review #5).
    commit();
    closed = true;
    records.clear();
  };

  /** At process exit a Ctrl-C on the Attach PTYs outlives us: end them, keep every tmux session (C3). The registry is
   *  last-good already (every transition commits); the save here can still land before the exit. */
  const closeProcess = () => {
    if (closed) return; // a graceful close already saved the registry; an empty overwrite here would lose the rows
    for (const rec of records.values()) rec.runtime?.close();
    commit();
  };

  return {
    adapter,
    create,
    attach,
    detach,
    detachAll,
    terminal,
    list: () => [...records.values()].map(row),
    sessionCwd: (sessionId) => record(sessionId)?.cwd,
    start,
    ready,
    restart,
    onFifoChunk: (sessionId, chunk) => record(sessionId)?.runtime?.onFifoChunk(chunk),
    close,
    closeProcess,
  };
}
