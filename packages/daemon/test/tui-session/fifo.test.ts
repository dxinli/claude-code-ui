// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFifoSource, ensureFifo, fifoPath } from "../../src/tui-session/fifo.ts";

const posix = process.platform !== "win32";
const O_WRONLY_NONBLOCK = fsConstants.O_WRONLY | fsConstants.O_NONBLOCK;

describe("the FIFO poll reader (fake open/read/scheduler)", () => {
  const setup = (reads: () => number[]) => {
    const chunks: Buffer[] = [];
    const ends: string[] = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const readsLeft = reads();
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      read: (fd, buf) => {
        expect(fd).toBe(7);
        const n = readsLeft.shift() ?? -1;
        if (n >= 0) buf.write(`chunk${n}`, "utf8");
        return n;
      },
      schedule: (fn, ms) => ((scheduled.push({ fn, ms }), vi.fn()) as unknown as NodeJS.Timeout),
    });
    return { src, chunks, ends, scheduled };
  };

  it("reads until EAGAIN, then reschedules at the poll interval", () => {
    const { src, chunks, ends, scheduled } = setup(() => [4, -1]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(chunks).toEqual([Buffer.from("chun")]);
    expect(ends).toEqual([]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.ms).toBe(5);
    scheduled[0]!.fn();
    // EAGAIN again: still polling, nothing appended.
    expect(chunks).toHaveLength(1);
    expect(ends).toEqual([]);
  });

  it("ends on writer-close (read 0 after bytes) and stops polling", () => {
    const { src, chunks, ends, scheduled } = setup(() => [2, 0]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(ends).toEqual(["eof"]);
    expect(scheduled).toHaveLength(0);
  });

  it("a 0 read before any byte is not the writer's close: it keeps polling (a fresh FIFO, no pipe-pane writer yet)", () => {
    const { src, chunks, ends, scheduled } = setup(() => [0, 0]);
    src.start((c) => chunks.push(c), (w) => ends.push(w));
    expect(ends).toEqual([]);
    expect(scheduled).toHaveLength(1);
  });

  it("a 0 read after bytes arrived is the writer's close", () => {
    const { src, ends } = setup(() => [3, 0]);
    src.start(() => {}, (w) => ends.push(w));
    expect(ends).toEqual(["eof"]);
  });

  it("stop closes the read fd", () => {
    const closed: number[] = [];
    const src = createFifoSource({ path: "/x", open: () => 11, read: () => -1, schedule: () => 1 as unknown as NodeJS.Timeout, close: (fd) => closed.push(fd) });
    src.start(() => {}, () => {});
    src.stop();
    expect(closed).toEqual([11]);
  });

  it("ends on a read failure and stops polling", () => {
    const readsLeft = [-1];
    const src = createFifoSource({
      path: "/state/tui/s.fifo",
      open: () => 7,
      read: () => {
        const e = new Error("EIO") as NodeJS.ErrnoException;
        e.code = "EIO";
        throw e;
      },
      schedule: (fn, ms) => ((vi.fn()), fn) as unknown as NodeJS.Timeout,
    });
    const ends: string[] = [];
    src.start(() => {}, (w) => ends.push(w));
    expect(ends).toEqual(["EIO"]);
  });

  it("fifoPath puts the FIFO under <stateDir>/tui, named by the session id", () => {
    expect(fifoPath("/state", "s1")).toBe(join("/state", "tui", "s1.fifo"));
  });
});

describe("a real FIFO (POSIX)", () => {
  it.runIf(posix)("opens the read side non-blocking and delivers bytes a writer writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-fifo-"));
    try {
      const path = join(dir, "s.fifo");
      execFileSync("mkfifo", ["-m", "600", path]);
      const chunks: Buffer[] = [];
      const ends: string[] = [];
      // The read side opens without a writer (O_RDONLY|O_NONBLOCK never blocks; POSIX). The reader is not polling yet.
      const readFd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      // The producer (pipe-pane) opens its write end next (blocks until a reader exists, so the reader is open already).
      const writeFd = openSync(path, O_WRONLY_NONBLOCK);
      const src = createFifoSource({ path, open: () => readFd });
      src.start((c) => chunks.push(c), (w) => ends.push(w));
      expect(ends).toEqual([]);
      // A writer writes; the poller sees it on the next poll.
      execFileSync("sh", ["-c", `printf 'hello-fifo' > ${path}`]);
      await new Promise((r) => setTimeout(r, 60)); // the poller's next poll
      expect(chunks).toEqual([Buffer.from("hello-fifo")]);
      // The producer closes: the reader ends on EOF.
      closeSync(writeFd);
      await new Promise((r) => setTimeout(r, 60));
      expect(ends).toEqual(["eof"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensureFifo (reconcile and restart reuse a session's FIFO)", () => {
  it.runIf(posix)("creates it once, keeps an existing FIFO, and replaces a regular file with a FIFO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-fifo-ensure-"));
    try {
      const path = join(dir, "s.fifo");
      await ensureFifo(path);
      expect(statSync(path).isFIFO()).toBe(true);
      // A second call over the same FIFO is not an error (makeFifo's EEXIST).
      await ensureFifo(path);
      expect(statSync(path).isFIFO()).toBe(true);
      // A regular file at the path (a stray copy) is not a usable pipe: replaced.
      const other = join(dir, "t.fifo");
      writeFileSync(other, "stray");
      await ensureFifo(other);
      expect(statSync(other).isFIFO()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
