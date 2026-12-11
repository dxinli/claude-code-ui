// Terminal resize arbitration (C4, DESIGN section 12): a ResizeObserver storm must not reach the daemon as a storm, and the
// size that wins is the last one observed. One send per `intervalMs` window; a later size inside the window replaces the
// pending one. `cancel` drops the pending size (a hidden tab must never send, A7 step 2). The scheduler and clear are seams
// so the boundaries are unit-testable without waiting.
export type ResizeSize = { cols: number; rows: number };

export type ResizeThrottleOptions = {
  /** Minimum time between two sends (the DESIGN's ~50 ms throttle). */
  intervalMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear?: (timer: ReturnType<typeof setTimeout>) => void;
};

export type ResizeThrottle = {
  /** Records `cols` x `rows`; the last size in the window is the one sent. */
  send(cols: number, rows: number): void;
  /** Sends the pending size now (a tab becoming active again), if any. */
  flush(): void;
  /** Drops the pending size and its timer (the tab was hidden or the pane unmounted). */
  cancel(): void;
  /** The size waiting for the end of the window, if any (tests). */
  readonly pending: ResizeSize | undefined;
};

export const RESIZE_THROTTLE_MS = 50;

export function createResizeThrottle(emit: (cols: number, rows: number) => void, o: ResizeThrottleOptions = {}): ResizeThrottle {
  const interval = o.intervalMs ?? RESIZE_THROTTLE_MS;
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = o.clear ?? ((timer) => clearTimeout(timer));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ResizeSize | undefined;

  const fire = () => {
    timer = undefined;
    const size = pending;
    pending = undefined;
    if (size) emit(size.cols, size.rows);
  };

  return {
    send(cols, rows) {
      // A repeated size is not a new writer: a ResizeObserver that fires without a real change must not resend.
      if (pending?.cols === cols && pending?.rows === rows) return;
      pending = { cols, rows };
      if (!timer) timer = schedule(fire, interval);
    },
    flush() {
      if (timer !== undefined) clear(timer);
      fire();
    },
    cancel() {
      if (timer !== undefined) clear(timer);
      timer = undefined;
      pending = undefined;
    },
    get pending() {
      return pending;
    },
  };
}

/** True when a size is worth sending: the daemon only accepts a positive, bounded grid (DESIGN section 4.2). */
export const validSize = (cols: number, rows: number): boolean =>
  Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= 1000 && rows <= 1000;
