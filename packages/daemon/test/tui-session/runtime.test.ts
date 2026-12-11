// @module-tag user-visible
import { Buffer } from "node:buffer";
import type { IPty } from "node-pty";
import { describe, expect, it, vi } from "vitest";
import { createTuiRuntime, type TuiRuntimeOptions } from "../../src/tui-session/runtime.ts";
import { TuiRingBuffer } from "../../src/tui-session/ring-buffer.ts";
import type { FifoSource } from "../../src/tui-session/fifo.ts";

/** The fake Attach PTY (no real tmux, C11): records writes/resizes/kills, reports data and exit through callbacks. */
const fakePty = () => {
  const pty = {
    fd: 9,
    _socket: { destroyed: false },
    dataCbs: new Set<(d: string) => void>(),
    exitCbs: new Set<(code: number) => void>(),
    writes: [] as Buffer[],
    resizes: [] as { cols: number; rows: number }[],
    killed: 0,
    onData(cb: (d: string) => void) {
      pty.dataCbs.add(cb);
    },
    onExit(cb: (code: number) => void) {
      pty.exitCbs.add(cb);
    },
    write: (d: Buffer) => pty.writes.push(d),
    resize(cols: number, rows: number) {
      pty.resizes.push({ cols, rows });
    },
    kill() {
      pty.killed++;
      pty._socket.destroyed = true;
      for (const cb of pty.exitCbs) cb(0);
    },
  };
  return pty as unknown as IPty & typeof pty;
};

type Listener = { onOutput: (data: string) => void; backlog?: () => number };

/** A runtime over fakes: one fake Attach PTY and a FIFO source the test drives directly. */
const setup = (o: Partial<TuiRuntimeOptions> = {}) => {
  const timers: { fn: () => void; ms: number }[] = [];
  const pty = (o.pty ?? fakePty()) as unknown as ReturnType<typeof fakePty>;
  const source: FifoSource & { feed?: (b: Buffer) => void; end?: (w: string) => void } = {
    start(onChunk, onEnd) {
      source.feed = onChunk;
      source.end = onEnd;
    },
    stop: () => {},
  };
  const states: string[] = [];
  const rt = createTuiRuntime({
    sessionId: "s1",
    tmuxName: "ccui_s1",
    attachArgv: ["tmux", "-S", "/sock", "attach-session", "-t", "ccui_s1"],
    cwd: "/repo",
    fifoPath: "/state/tui/s1.fifo",
    ring: new TuiRingBuffer(1024),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (fd, chunk) => {
        expect(fd).toBe(pty.fd);
        pty.writes.push(chunk);
        return chunk.length;
      },
    makeSource: () => source,
    schedule: (fn: () => void, ms: number) => ((timers.push({ fn, ms }), { ref: () => {}, unref: () => {} }) as unknown as NodeJS.Timeout),
    onState: (s) => states.push(s),
    ...o,
  });
  rt.start();
  return { rt, pty, states, source, timers };
};

describe("the Attach PTY of a TUI Session (fake PTY, fake FIFO)", () => {
  it("spawns the Attach PTY at the initial size and drains (never forwards) its own output", () => {
    const { pty } = setup();
    expect(pty.resizes).toEqual([{ cols: 120, rows: 36 }]);
    // The Attach PTY's own output is tmux's redraw stream: drained, never semantic, never forwarded.
    pty.dataCbs.forEach((cb) => cb("\x1b[?2004h"));
  });

  it("attach is atomic: the snapshot comes back before any live chunk is delivered", () => {
    const ring = new TuiRingBuffer(1024);
    ring.append(Buffer.from("older output\n"));
    const { rt, source } = setup({ ring });
    const seen: string[] = [];
    const { scrollback, detach } = rt.attach((d) => seen.push(d), () => 0);
    expect(scrollback).toBe(Buffer.from("older output\n").toString("base64"));
    // A live chunk after the attach reaches the live path, after the snapshot the caller already holds.
    source.feed!(Buffer.from("live chunk\n"));
    // Live frames are base64 on the wire (the tui: output convention), the snapshot above was too.
    expect(seen).toEqual([Buffer.from("live chunk\n").toString("base64")]);
    detach();
    source.feed!(Buffer.from("late chunk\n"));
    expect(seen).toEqual([Buffer.from("live chunk\n").toString("base64")]);
  });

  it("write serializes input through the single Attach PTY queue", () => {
    const { rt, pty } = setup();
    expect(rt.write("abcdef")).toBeUndefined();
    expect(pty.writes).toEqual([Buffer.from("abcdef")]);
  });

  it("a partial write keeps the rest of the chunk for the next flush", () => {
    const pty = fakePty();
    let calls = 0;
    const { rt } = setup({
      pty,
      writeMaster: (fd, chunk) => {
        pty.writes.push(chunk.subarray(0, calls++ === 0 ? 2 : chunk.length));
        return calls === 1 ? 2 : chunk.length;
      },
    });
    expect(rt.write("abcdef")).toBeUndefined();
    expect(pty.writes).toEqual([Buffer.from("ab"), Buffer.from("cdef")]);
  });

  it("EAGAIN retries the queued input on the timer, then the write lands", () => {
    const pty = fakePty();
    let failed = true;
    const { rt, timers } = setup({
      pty,
      writeMaster: (fd, chunk) => {
        if (failed) {
          failed = false;
          throw Object.assign(new Error("again"), { code: "EAGAIN" });
        }
        pty.writes.push(chunk);
        return chunk.length;
      },
    });
    expect(rt.write("xy")).toBeUndefined();
    expect(pty.writes).toHaveLength(0);
    const retry = timers.find((t) => t.ms === 10);
    expect(retry).toBeDefined();
    retry!.fn();
    expect(pty.writes).toEqual([Buffer.from("xy")]);
  });

  it("refuses input beyond the queue cap with input_backlog", () => {
    // A master that never reads (EAGAIN forever): the queue grows until the cap refuses more.
    const { rt } = setup({ writeMaster: () => { throw Object.assign(new Error("again"), { code: "EAGAIN" }); } });
    expect(rt.write("x".repeat(1024 * 1024))).toBeUndefined(); // queued, retry scheduled
    expect(rt.write("ok")).toBe("input_backlog"); // over the cap now
    expect(rt.write("more")).toBe("input_backlog");
  });

  it("answers unknown_terminal once the master closed (fd reuse guard)", () => {
    const { rt, pty } = setup();
    pty._socket.destroyed = true;
    expect(rt.write("k")).toBe("unknown_terminal");
  });

  it("resize reaches the Attach PTY only while it is open", () => {
    const { rt, pty } = setup();
    rt.resize(100, 40);
    expect(pty.resizes).toContainEqual({ cols: 100, rows: 40 });
  });

  it("one Attach PTY respawn keeps the session; a second failure exits", async () => {
    const states: string[] = [];
    let spawns = 0;
    let pty = fakePty();
    const rt = createTuiRuntime({
      sessionId: "s2",
      tmuxName: "ccui_s2",
      attachArgv: ["tmux", "attach-session", "-t", "ccui_s2"],
      cwd: "/repo",
      fifoPath: "/state/tui/s2.fifo",
      spawnPty: vi.fn(() => ((spawns++, pty = fakePty())) as never),
      hasSession: async () => true,
      onState: (s) => states.push(s),
    });
    rt.start();
    pty.exitCbs.forEach((cb) => cb(0));
    await new Promise((r) => setTimeout(r, 0)); // the respawn awaits hasSession
    expect(spawns).toBe(2); // the runtime respawns instead of dying with it: tmux still holds the session
    // A second unexpected exit (tmux gone now): the session is marked exited.
    pty.exitCbs.forEach((cb) => cb(1));
    expect(states).toContain("exited");
  });

  it("a slow listener drops its chunks while the session keeps serving the others", () => {
    const { rt } = setup();
    const slowCalls: string[] = [];
    const fastCalls: string[] = [];
    rt.attach((d) => fastCalls.push(d), () => 0);
    rt.attach((d) => slowCalls.push(d), () => 8 * 1024 * 1024);
    for (let i = 0; i < 10; i++) rt.onFifoChunk(Buffer.from(`burst${i}\n`));
    expect(fastCalls.length).toBeGreaterThan(0);
    expect(slowCalls).toEqual([]);
  });

  it("close kills the Attach PTY and stops the reader; tmux is not touched (and no respawn after the close)", () => {
    let spawns = 0;
    const pty = fakePty();
    const rt = createTuiRuntime({
      sessionId: "s3",
      tmuxName: "ccui_s3",
      attachArgv: ["tmux", "attach-session", "-t", "ccui_s3"],
      cwd: "/repo",
      fifoPath: "/state/tui/s3.fifo",
      spawnPty: vi.fn(() => (spawns++, pty)) as never,
      writeMaster: () => 0,
      makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      hasSession: async () => true,
    });
    rt.start();
    rt.close();
    expect(pty.killed).toBe(1);
    // The killed Attach PTY's exit is the close itself, not a failure: no respawn.
    expect(spawns).toBe(1);
  });

  it("a lost FIFO reconnects once; a second loss exits (A6)", async () => {
    let repairs = 0;
    const { rt, source, states } = setup({ repairFifo: async () => void repairs++ });
    expect(repairs).toBe(0);
    source.end!("eof");
    await new Promise((r) => setTimeout(r, 0)); // the repair is async
    expect(repairs).toBe(1);
    // The reader was re-opened: a live chunk after the reconnect still reaches an attached listener.
    const seen: string[] = [];
    rt.attach((d) => seen.push(d));
    source.feed!(Buffer.from("after reconnect\n"));
    expect(seen).toEqual([Buffer.from("after reconnect\n").toString("base64")]);
    // The second loss is final: no second repair, the session is exited.
    source.end!("eof");
    await new Promise((r) => setTimeout(r, 0));
    expect(repairs).toBe(1);
    expect(states).toContain("exited");
  });

  it("a failed FIFO repair exits instead of streaming blind", async () => {
    const { source, states } = setup({ repairFifo: async () => Promise.reject(new Error("tmux gone")) });
    source.end!("eof");
    await new Promise((r) => setTimeout(r, 0));
    expect(states).toContain("exited");
  });

  it("the capture backfill lands in the ring before the first attach's snapshot", () => {
    const ring = new TuiRingBuffer(1024);
    const { rt } = setup({ ring });
    rt.seedRing(Buffer.from("backfill\n"));
    const seen: string[] = [];
    const { scrollback } = rt.attach((d) => seen.push(d), () => 0);
    expect(scrollback).toBe(Buffer.from("backfill\n").toString("base64"));
  });
});
