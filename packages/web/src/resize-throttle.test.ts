// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { createResizeThrottle, RESIZE_THROTTLE_MS, validSize } from "./resize-throttle.ts";

// C4 / A7 step 2: a resize storm settles on the last size and a hidden tab never sends. The scheduler is a fake clock, so
// the boundary is exact (no sleeping in the test).
type Job = { fn: () => void; ms: number; cancelled: boolean };
const clock = () => {
  const jobs: Job[] = [];
  let last: Job | undefined;
  return {
    jobs,
    schedule: (fn: () => void, ms: number) => {
      const job = { fn, ms, cancelled: false };
      jobs.push(job);
      last = job;
      return job as unknown as ReturnType<typeof setTimeout>;
    },
    clear: (timer: ReturnType<typeof setTimeout>) => {
      (timer as unknown as Job).cancelled = true;
    },
    /** Runs the newest scheduled job (the one pending now). */
    run() {
      const job = last;
      expect(job, "a timer was scheduled").toBeDefined();
      expect(job!.cancelled).toBe(false);
      job!.fn();
    },
  };
};
const setup = () => {
  const c = clock();
  const sent: { cols: number; rows: number }[] = [];
  const throttle = createResizeThrottle((cols, rows) => sent.push({ cols, rows }), { schedule: c.schedule, clear: c.clear });
  return { ...c, sent, throttle };
};

describe("thumbnail resize throttle (C4)", () => {
  it("sends once per window and the storm settles on the last size", () => {
    const { throttle, sent, run, jobs } = setup();
    throttle.send(100, 40);
    throttle.send(101, 40);
    throttle.send(120, 50);
    throttle.send(80, 24);
    expect(sent).toEqual([]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.ms).toBe(RESIZE_THROTTLE_MS);
    run();
    expect(sent).toEqual([{ cols: 80, rows: 24 }]);
    expect(throttle.pending).toBeUndefined();
  });

  it("a send after the window opens a new one (the next size is not dropped)", () => {
    const { throttle, sent, run, jobs } = setup();
    throttle.send(100, 40);
    run();
    throttle.send(120, 50);
    expect(sent).toEqual([{ cols: 100, rows: 40 }]);
    expect(jobs).toHaveLength(2);
    run();
    expect(sent).toEqual([
      { cols: 100, rows: 40 },
      { cols: 120, rows: 50 },
    ]);
  });

  it("a repeated identical size inside the window does not grow the queue", () => {
    const { throttle, sent, run } = setup();
    for (let i = 0; i < 20; i++) throttle.send(100, 40);
    run();
    expect(sent).toEqual([{ cols: 100, rows: 40 }]);
  });

  it("cancel drops the pending size: a hidden tab never sends (A7 step 2)", () => {
    const { throttle, sent, jobs } = setup();
    throttle.send(100, 40);
    throttle.cancel();
    expect(jobs[0]!.cancelled).toBe(true);
    expect(throttle.pending).toBeUndefined();
    jobs[0]!.fn(); // a late timer must not resurrect the cancelled size
    expect(sent).toEqual([]);
  });

  it("flush sends the pending size now", () => {
    const { throttle, sent, jobs } = setup();
    throttle.send(132, 43);
    throttle.flush();
    expect(sent).toEqual([{ cols: 132, rows: 43 }]);
    expect(jobs[0]!.cancelled).toBe(true);
    expect(throttle.pending).toBeUndefined();
  });
});

describe("valid terminal sizes (DESIGN section 4.2)", () => {
  it("accepts a positive bounded grid and rejects zero, negative, fractional and huge sizes", () => {
    expect(validSize(80, 24)).toBe(true);
    expect(validSize(1, 1)).toBe(true);
    expect(validSize(0, 24)).toBe(false);
    expect(validSize(80, 0)).toBe(false);
    expect(validSize(-1, 24)).toBe(false);
    expect(validSize(80.5, 24)).toBe(false);
    expect(validSize(1001, 24)).toBe(false);
    expect(validSize(80, 1001)).toBe(false);
  });
});
