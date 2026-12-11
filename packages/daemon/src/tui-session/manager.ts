// The TUI Session manager (DESIGN section 3): the tmux adapter, the session registry of this run, and the wire codes
// its failures answer. M0: one session end-to-end (create → attach → input/resize → replay). M1 replaces the in-memory
// registry with <stateDir>/tui-sessions.json and adds reconcile; the record shape below maps 1:1.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { ServerMessage, SessionListItem } from "@claude-ui/protocol";
import { tuiTerminalId } from "@claude-ui/protocol";
import { createTuiRuntime, type TuiRuntime } from "./runtime.ts";
import type { IPty } from "node-pty";
import { createTmuxAdapter, startCommand, type TmuxAdapter, type TmuxAdapterOptions } from "./tmux.ts";
import { fifoPath, makeFifo, type FifoSource } from "./fifo.ts";
import { TUI_RING_BUFFER_BYTES, TuiRingBuffer } from "./ring-buffer.ts";

/** One manager failure as the wire sees it (dispatch answers it via r.fail). */
export type TuiManagerFailure = { code: string; message: string };

export type CreateTuiSession = { cwd: string; name: string; resume?: "new" | "last" };

/** One subscriber of a session's Live Output (its connection is the drop/replay unit). */
export type TuiListener = { onOutput: (data: string) => void; backlog?: () => number; detach?: () => void };

/** One session's Live Output ring cap (ADR-0007): configurable per manager, 1 MiB default. */
export type TuiManagerOptions = TmuxAdapterOptions & {
  /** The tmux socket's directory: also the FIFO's (an isolated instance gets an isolated FIFO, Q3). */
  stateDir: string;
  allowed?: (path: unknown) => string | undefined;
  claudeBin?: () => string;
  broadcast?: (m: ServerMessage) => void;
  ringBytes?: number;
  /** Runtime seams (tests): the Attach PTY spawn, the master write, and the FIFO source factory. */
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
};

/** The registry row the protocol export merges into session.list (Q6: merge only here, listSessions stays SDK, C10). */
export type TuiSessionRow = Omit<SessionListItem, "mode" | "live"> & { mode: "tui"; live: true };

/** The manager's view of one live TUI Session. */
type TuiRecord = {
  sessionId: string;
  claudeSessionId: string;
  name: string;
  cwd: string;
  tmuxName: string;
  createdAt: number;
  state: "running" | "exited";
  runtime: TuiRuntime;
  listeners: Map<object, TuiListener>;
  poll?: NodeJS.Timeout;
  exited?: boolean;
  /** The one exit path: state exited, the poll stopped, tui.state broadcast. */
  setExited?: () => void;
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
  /** The protocol-export rows (Q6). */
  list(): TuiSessionRow[];
  /** Test seam: one FIFO chunk of a live session (the poller's path in production). */
  onFifoChunk(sessionId: string, chunk: Buffer): void;
  close(): void;
  readonly adapter: TmuxAdapter;
};

/** The session options applied right after new-session (DESIGN section 7). */
const STATE_POLL_MS = 500;

export function createTuiManager(o: TuiManagerOptions): TuiManager {
  const adapter = createTmuxAdapter(o);
  const records = new Map<string, TuiRecord>();
  const broadcast = (m: ServerMessage) => o.broadcast?.(m);

  /** The wire row of one record (Q6 shape). */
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
  });

  const record = (sessionId: string): TuiRecord | undefined => records.get(sessionId);

  const create = async ({ cwd, name, resume }: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (o.allowed && !o.allowed(cwd)) return { code: "cwd_not_allowed", message: `not inside the allowlisted roots: ${cwd}` };
    const bin = o.claudeBin?.();
    if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude CLI at ${bin ?? "(unset)"} is missing` };
    if (await adapter.missing()) return { code: "tmux_missing", message: "tmux is not installed; install it to run TUI sessions" };
    if (resume === "last") return { code: "bad_request", message: 'resume: "last" needs session metadata; M1 restores it' };
    try {
      statSync(cwd).isDirectory();
    } catch {
      return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${cwd}` };
    }
    const sessionId = randomUUID();
    const claudeSessionId = randomUUID();
    let created = false; // new-session ran: a later failure kills it, never leaving an unmanaged tombstone
    // DESIGN section 7: the tmux name carries the whole Session ID (M1's reconcile maps it back unambiguously).
    const tmuxName = `ccui_${sessionId}`;
    try {
      await adapter.ensureConfig();
      await adapter.newSession(tmuxName, cwd, 120, 36, startCommand({ cwd, claudeBin: bin, sessionId: claudeSessionId, resume }));
      created = true;
      const fifo = fifoPath(o.stateDir, sessionId);
      await makeFifo(fifo);
      await adapter.runPipePane(tmuxName, fifo);
      await adapter.setSessionOptions(tmuxName);
      // Backfill once (Q6.7): the pane's current screen seeds the ring before any live draw; duplicates with the
      // first live draw are harmless.
      let capture = "";
      try {
        capture = await adapter.capturePane(tmuxName);
      } catch {}
      const holder: { rec?: TuiRecord } = {};
      const runtime = createTuiRuntime({
        sessionId,
        tmuxName,
        attachArgv: adapter.attachArgv(tmuxName),
        cwd,
        fifoPath: fifo,
        ring: new TuiRingBuffer(o.ringBytes ?? TUI_RING_BUFFER_BYTES),
        hasSession: (n) => adapter.hasSession(n),
        // A second Attach PTY death, tmux still alive: exited, and the pane poll stops (it is done).
        onState: (state) => {
          if (state === "exited") holder.rec?.setExited?.();
        },
        ...(o.spawnPty && { spawnPty: o.spawnPty }),
        ...(o.writeMaster && { writeMaster: o.writeMaster }),
        ...(o.makeSource && { makeSource: o.makeSource }),
      });
      if (capture) runtime.seedRing(Buffer.from(capture));
      runtime.start();
      const rec: TuiRecord = { sessionId, claudeSessionId, name, cwd, tmuxName, createdAt: Date.now(), state: "running", runtime, listeners: new Map() };
      rec.setExited = () => markExited(rec);
      holder.rec = rec;
      records.set(sessionId, rec);
      // The exit poll (DESIGN section 6.3): pane_dead is the M0 signal; unref'd, cleared on exit and close.
      rec.poll = setInterval(() => void pollExit(rec), STATE_POLL_MS);
      rec.poll.unref?.();
      broadcast({ type: "tui.state", sessionId, state: "running" });
      broadcast({ type: "sessions.changed" });
      return { session: row(rec) as unknown as SessionListItem };
    } catch (err) {
      // A partial create after new-session: no half-wired session is left behind (tmux killed, nothing registered).
      if (created)
        try {
          await adapter.killSession(tmuxName);
        } catch {}
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
  };

  /** The exit poll: pane_dead → exited once; the tmux tombstone stays for M1 to clean. */
  /** The one exit path (pane_dead poll, a gone tmux server, a second Attach PTY death): idempotent. */
  const markExited = (rec: TuiRecord) => {
    if (rec.exited) return;
    rec.exited = true;
    rec.state = "exited";
    clearInterval(rec.poll);
    rec.poll = undefined;
    broadcast({ type: "tui.state", sessionId: rec.sessionId, state: "exited" });
  };

  const pollExit = async (rec: TuiRecord) => {
    if (rec.exited) return;
    try {
      const info = await adapter.inspect(rec.tmuxName);
      if (info.dead) markExited(rec);
    } catch {
      // A gone tmux server answers like a dead pane: mark it exited too.
      markExited(rec);
    }
  };

  const attach = (sessionId: string, owner: object, l: TuiListener): { scrollback: string } | TuiManagerFailure => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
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
    if (!rec) return undefined;
    return {
      sessionId: rec.sessionId,
      write: (data: string) => rec.runtime.write(data),
      resize: (cols: number, rows: number) => rec.runtime.resize(cols, rows),
    };
  };

  return {
    adapter,
    create,
    attach,
    detach,
    detachAll,
    terminal,
    list: () => [...records.values()].map(row),
    onFifoChunk: (sessionId, chunk) => record(sessionId)?.runtime.onFifoChunk(chunk),
    close: () => {
      for (const rec of records.values()) {
        clearInterval(rec.poll);
        rec.runtime.close();
      }
      records.clear();
    },
  };
}
