// The pipe-pane FIFO reader (DESIGN section 6.1): a tmux pipe-pane writes the pane's raw bytes into `<stateDir>/tui/<id>.fifo`
// (0600); the daemon reads it non-blocking with a poller — a blocking open in the libuv pool could starve the daemon (Q3) —
// and hands the bytes to the TuiRuntime, which appends them to the Live Output ring and fans them out. The open/read/scheduler
// are injected so the state machine is unit-testable; only fifo.test.ts uses a real FIFO (C11).
import { execFile } from "node:child_process";
import { closeSync, constants as fsConstants, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Buffer } from "node:buffer";

/** The FIFO of the TUI Session `sessionId` under `stateDir` (the tmux socket's directory, so an isolated instance is isolated). */
export const fifoPath = (stateDir: string, sessionId: string): string => join(stateDir, "tui", `${sessionId}.fifo`);

/** Creates the FIFO `<path>` with mode 0600 (C9); the stateDir/tui folder is created 0700 on demand. */
export const makeFifo = (path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    try {
      mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      execFile("mkfifo", ["-m", "600", path], (err) => (err ? reject(err) : resolve()));
    } catch (err) {
      reject(err);
    }
  });

/** The FIFO `path` exists and is usable: a FIFO already there is kept (makeFifo's EEXIST on a restart/reconcile); a regular file at the path is replaced. */
export const ensureFifo = async (path: string): Promise<void> => {
  try {
    if (statSync(path).isFIFO()) return;
    rmSync(path, { force: true });
  } catch {}
  await makeFifo(path);
};

/** The reader's seams: `open` the read side O_RDONLY|O_NONBLOCK (never blocks without a writer, POSIX), `read` one poll, `schedule` the poller. */
export type FifoSourceOptions = {
  path: string;
  open?: (path: string) => number;
  read?: (fd: number, buf: Buffer) => number;
  close?: (fd: number) => void;
  schedule?: (fn: () => void, ms: number) => NodeJS.Timeout;
};

const POLL_MS = 5;
/** One poll's read buffer. */
const READ_BYTES = 64 * 1024;

/** One session's FIFO source: `start` reads until EAGAIN, `stop` releases the fd and the poller. */
export type FifoSource = {
  /** Reads the FIFO; chunks go to `onChunk` (the buffer is reused by the next poll: copy it to keep it), the writer's close (EOF) or a failure to `onEnd`. */
  start(onChunk: (chunk: Buffer) => void, onEnd: (why: string) => void): void;
  stop(): void;
};

export function createFifoSource(o: FifoSourceOptions): FifoSource {
  // O_RDONLY | O_NONBLOCK: POSIX never blocks an open read side without a writer (Q3) — readSync throws EAGAIN instead.
  const open = o.open ?? ((path: string) => openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK));
  const read = o.read ?? ((fd: number, buf: Buffer) => readSync(fd, buf, 0, READ_BYTES, null));
  const close = o.close ?? closeSync;
  const schedule = o.schedule ?? ((fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as unknown as { unref?: () => void }).unref?.();
    return t;
  });
  let timer: NodeJS.Timeout | undefined;
  let fd: number | undefined;
  /** A byte was read: from then on a 0 read is the writer's close, before that it is the poll's no-data answer. */
  let chunkSeen = false;
  // One buffer per source, reused by every poll: a fresh 64 KiB allocation every 5 ms is 12.8 MB/s of garbage and
  // lifts the daemon's RSS high-water mark under a 30 fps TUI (Q2). Consumers copy (`onChunk` -> RingBuffer/staging).
  const buf = Buffer.alloc(READ_BYTES);

  /** One poll: read until the writer's buffer drains (EAGAIN), then reschedule. 0 is writer-close; any other failure ends. */
  const poll = (onChunk: (chunk: Buffer) => void, onEnd: (why: string) => void) => {
    for (;;) {
      let n: number;
      try {
        n = read(fd!, buf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EAGAIN") break;
        return void onEnd((err as NodeJS.ErrnoException).code ?? "read_failed");
      }
      if (n === 0) {
        // A read of 0 is the writer's close — after a writer ever opened. Before that (a fresh FIFO, no pipe-pane
        // writer yet) a non-blocking read reports 0 on Linux: keep polling instead of ending output.
        if (!chunkSeen) return void (timer = schedule(() => poll(onChunk, onEnd), POLL_MS));
        return void onEnd("eof");
      }
      if (n < 0) break; // EAGAIN the way a raw read reports it
      chunkSeen = true;
      onChunk(buf.subarray(0, n));
    }
    timer = schedule(() => poll(onChunk, onEnd), POLL_MS);
  };

  return {
    start(onChunk, onEnd) {
      try {
        fd = open(o.path);
      } catch (err) {
        return void onEnd((err as NodeJS.ErrnoException).code ?? "open_failed");
      }
      poll(onChunk, onEnd);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (fd !== undefined) {
        try {
          close(fd);
        } catch {}
        fd = undefined;
      }
    },
  };
}
