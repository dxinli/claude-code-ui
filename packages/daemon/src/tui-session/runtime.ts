// The TUI Session runtime (DESIGN sections 3/6/8, ADR-0002/0007): one Attach PTY per session (C3: the single input and
// size path), pipe-pane's FIFO read into a byte ring (C7), listeners fanned out base64 terminal.output frames for the
// `tui:` id. The Attach PTY's own output is drained and discarded: semantics never come from it (C2). Every spawn/write/
// scheduler is injected so tests run without tmux or a real PTY (C11).
import { spawn, type IPty } from "node-pty";
import { writeSync } from "node:fs";
import { shellEnv } from "../terminals.ts";
import { open, type PtyMaster, stop as stopQueue } from "../terminals.ts";
import { createFifoSource, type FifoSource } from "./fifo.ts";
import { MAX_RAW_FRAME_BYTES, TuiRingBuffer } from "./ring-buffer.ts";
import { tuiLog, tuiWarn } from "../tui-log.ts";

/** Initial Attach PTY size (tui.create carries no size; the first browser resize corrects it, C4). */
export const TUI_INITIAL_COLS = 120;
export const TUI_INITIAL_ROWS = 36;
/** Queue beyond this the shell has not read: refused with input_backlog (DESIGN section 8). */
const MAX_PENDING_INPUT_BYTES = 1024 * 1024;
/** A listener with more unsent output than this drops frames until its next replay (C7). */
const LISTENER_BACKLOG_BYTES = 4 * 1024 * 1024;
const RETRY_MS = 10;

export type TuiRuntimeOptions = {
  sessionId: string;
  tmuxName: string;
  /** The Attach PTY's full argv (the adapter's socket/config base + attach-session). */
  attachArgv: string[];
  cwd: string;
  fifoPath: string;
  ring?: TuiRingBuffer;
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  /** An Attach PTY to drive instead of spawning one (tests). */
  pty?: unknown;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
  schedule?: (fn: () => void, ms: number) => NodeJS.Timeout;
  /** tmux still holds the session after the Attach PTY died (its respawn policy, Q2). */
  hasSession?: (name: string) => Promise<boolean>;
  /** Re-establishes the pipe-pane writer after the FIFO reader ended (the manager re-runs pipe-pane, A6). */
  repairFifo?: () => Promise<void>;
  onState?: (state: "running" | "exited", detail?: string) => void;
};

/** One subscriber of the session's Live Output (its connection is the drop/replay unit). */
type Listener = { onOutput: (data: string) => void; backlog?: () => number };

/** The runtime of one TUI Session: Attach PTY, FIFO reader, ring, listeners. */
export type TuiRuntime = {
  /** Spawns the Attach PTY and starts the FIFO reader. */
  start(): void;
  /** Capture-pane backfill (create time): lands before the first attach's snapshot (Q6.7). */
  seedRing(chunk: Buffer): void;
  /** Atomically subscribes `onOutput` and snapshots the ring (no await between register and snapshot, Q1). */
  attach(onOutput: (data: string) => void, backlog?: () => number): { scrollback: string; detach: () => void };
  /** Writes queued input to the Attach PTY; the error code when refused or dropped. */
  write(data: string): "unknown_terminal" | "input_backlog" | "write_failed" | undefined;
  resize(cols: number, rows: number): void;
  /** Test seam: one FIFO chunk, as the poller hands it over. */
  onFifoChunk(chunk: Buffer): void;
  close(): void;
};

export function createTuiRuntime(o: TuiRuntimeOptions): TuiRuntime {
  const ring = o.ring ?? new TuiRingBuffer();
  const spawnPty = o.spawnPty ?? (o.pty ? () => o.pty as IPty : spawn);
  const writeMaster = o.writeMaster ?? ((fd, chunk) => writeSync(fd, chunk));
  const makeSource = o.makeSource ?? ((path) => createFifoSource({ path }));
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const master: PtyMaster = { fd: -1, socket: { destroyed: true }, pending: [] };

  /** False when the queue was dropped (master closed or a write error). Same guards as the shell terminal's flush. */
  const flush = () => {
    master.retry = undefined;
    while (master.pending.length) {
      if (!open(master)) return !(master.pending.length = 0);
      const chunk = master.pending[0]!;
      let n: number;
      try {
        n = writeMaster(master.fd, chunk);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EAGAIN") return !(master.pending.length = 0);
        master.retry = schedule(() => flush(), RETRY_MS);
        return true;
      }
      if (n <= 0) {
        // A write that wrote nothing (or a seam that refuses): retry later, never spin on it.
        master.retry = schedule(() => flush(), RETRY_MS);
        return true;
      }
      if (n < chunk.length) master.pending[0] = chunk.subarray(n);
      else master.pending.shift();
    }
    return true;
  };
  let pty: IPty | undefined;
  let source: FifoSource | undefined;
  let fifoRetried = false;
  let respawned = false;
  let closed = false;
  const listeners = new Set<Listener>();

  /** The staged FIFO bytes: emitted as frames of at most MAX_RAW_FRAME_BYTES once full (Q5). */
  let staging = Buffer.alloc(0);
  const emit = () => {
    if (!staging.length) return;
    if (staging.length <= MAX_RAW_FRAME_BYTES) {
      const data = staging.toString("base64");
      staging = Buffer.alloc(0);
      for (const l of listeners) (l.backlog?.() ?? 0) <= LISTENER_BACKLOG_BYTES && l.onOutput(data);
    } else {
      // A burst larger than one frame: split, and each listener takes what fits its backlog.
      const frames = staging.subarray(0, MAX_RAW_FRAME_BYTES);
      staging = staging.subarray(MAX_RAW_FRAME_BYTES);
      const data = frames.toString("base64");
      for (const l of listeners) (l.backlog?.() ?? 0) <= LISTENER_BACKLOG_BYTES && l.onOutput(data);
      emit();
    }
  };

  const seedRing = (chunk: Buffer) => {
    ring.append(chunk);
    emit();
  };

  const respawn = async () => {
    // close() killed the Attach PTY itself: its exit is not a failure to respawn (the tmux session keeps running).
    if (closed) return;
    if (respawned) return (outputExited(), void 0);
    respawned = true;
    try {
      if (!(await o.hasSession?.(o.tmuxName) ?? true)) return outputExited();
    } catch {
      return outputExited();
    }
    tuiLog("pty.respawn", { session: o.sessionId });
    startAttachPty();
  };

  /** The Attach PTY's unexpected end: one respawn while tmux holds the session, then exited (Q2, A6). */
  const onAttachExit = (code: number | undefined) => {
    tuiWarn("pty.exit", { session: o.sessionId, code: code ?? "unknown" });
    void respawn();
  };

  const startAttachPty = () => {
    pty = spawnPty(o.attachArgv[0]!, o.attachArgv.slice(1), {
      name: "xterm-256color",
      cols: TUI_INITIAL_COLS,
      rows: TUI_INITIAL_ROWS,
      cwd: o.cwd,
      env: { ...shellEnv(), TERM: "xterm-256color", COLORTERM: "truecolor" },
    });
    const { fd, _socket: socket } = pty as unknown as { fd: number; _socket: { destroyed: boolean } };
    master.fd = fd;
    master.socket = socket;
    pty.resize(TUI_INITIAL_COLS, TUI_INITIAL_ROWS);
    // a respawn after the session was closed already: kill it at once, the runtime is gone.
    // A tmux client must keep consuming its own redraw stream: drained, never forwarded (C2).
    pty.onData(() => {});
    pty.onExit((event) => {
      // node-pty reports `{ exitCode }`; the tests' fake seam hands the code itself.
      const code = typeof event === "number" ? (event as number) : (event as { exitCode?: number }).exitCode;
      onAttachExit(code);
    });
  };

  const outputExited = () => {
    o.onState?.("exited");
  };

  /** One FIFO reader; `start` opens `<fifoPath>` and streams it into the ring. */
  const startFifo = () => {
    source = makeSource(o.fifoPath);
    source.start(
      (chunk) => ((ring.append(chunk), (staging = Buffer.concat([staging, chunk])), emit())),
      (why) => onFifoEnd(why),
    );
  };

  /** FIFO loss (A6): re-establish the writer once and re-open the reader; a second loss is the session's exit. */
  const onFifoEnd = (why: string) => {
    if (closed) return;
    source?.stop();
    source = undefined;
    if (fifoRetried) {
      tuiWarn("fifo.lost", { session: o.sessionId, reason: why, fatal: true });
      outputExited();
      return;
    }
    fifoRetried = true;
    tuiWarn("fifo.reconnect", { session: o.sessionId, reason: why });
    void (async () => {
      try {
        await o.repairFifo?.();
      } catch {
        if (!closed) {
          tuiWarn("fifo.reconnect_failed", { session: o.sessionId });
          outputExited();
        }
        return;
      }
      if (!closed) startFifo();
    })();
  };

  return {
    start() {
      startAttachPty();
      startFifo();
    },
    seedRing,
    attach(onOutput, backlog) {
      const l: Listener = { onOutput, backlog };
      listeners.add(l);
      return { scrollback: ring.snapshot().toString("base64"), detach: () => void listeners.delete(l) };
    },
    write(data) {
      if (!open(master)) return "unknown_terminal";
      const chunk = Buffer.from(data);
      if (master.pending.reduce((sum, b) => sum + b.length, chunk.length) > MAX_PENDING_INPUT_BYTES) return "input_backlog";
      master.pending.push(chunk);
      if (master.pending.length === 1 && !flush()) return "write_failed";
    },
    resize(cols, rows) {
      if (open(master) && pty) pty.resize(cols, rows);
    },
    onFifoChunk(chunk) {
      ring.append(chunk);
      staging = Buffer.concat([staging, chunk]);
      emit();
    },
    close() {
      closed = true;
      source?.stop();
      source = undefined;
      stopQueue(master);
      try {
        pty?.kill();
      } catch {}
      listeners.clear();
    },
  };
}
