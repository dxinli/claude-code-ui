// @module-tag user-visible
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";
import { replies, renderApp, resetFakeDaemon, sent, settle, tabIds } from "./app-test-utils.svelte.ts";

// M3/C4: two tabs on two TUI Sessions stay mounted side by side. The pane used to be re-created by its lazy import on
// every switch of the active tab, which detached and re-attached the Attach PTY (a replayed screen, and two tabs
// fighting over one size). Both panes now keep their xterm; typing and resizing reach only the active tab's terminal.
const xterm = vi.hoisted(() => ({ all: [] as { data?: (d: string) => void; resize?: (s: { cols: number; rows: number }) => void; disposed: boolean }[] }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    t = { data: undefined as ((d: string) => void) | undefined, resize: undefined as ((s: { cols: number; rows: number }) => void) | undefined, disposed: false };
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    constructor() {
      xterm.all.push(this.t);
    }
    get element() {
      return undefined;
    }
    loadAddon() {}
    open() {}
    focus() {}
    write() {}
    reset() {}
    onData(f: (d: string) => void) {
      this.t.data = f;
    }
    onResize(f: (s: { cols: number; rows: number }) => void) {
      this.t.resize = f;
    }
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    paste() {}
    get buffer() {
      return { active: { viewportY: 0, cursorX: 0, cursorY: 0, baseY: 0 } };
    }
    get modes() {
      return { mouseTrackingMode: "none" };
    }
    dispose() {
      this.t.disposed = true;
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return {
    ...real,
    connect: (opts: Parameters<typeof real.connect>[0]) => {
      const c = fakeConnect(opts as never) as unknown as ReturnType<typeof real.connect> & { onTerminal: (l: (m: never) => void) => () => void };
      c.onTerminal = () => () => {};
      return c;
    },
  };
});

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const row = (id: string, cwd: string, title: string): SessionListItem =>
  ({
    id,
    cwd,
    state: "running",
    model: "default",
    permissionMode: "default",
    effort: "default",
    mode: "tui",
    terminalId: `tui:${id}`,
    permissionModes: [],
    title,
    lastActivity: 1,
    archived: false,
    transcript: false,
    live: true,
  }) as unknown as SessionListItem;

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const frames = async () => {
  await settle();
  flushSync();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 60));
    flushSync();
  }
  await settle();
};

beforeEach(() => {
  resetFakeDaemon();
  xterm.all = [];
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [row(A, "/p/a", "A"), row(B, "/p/b", "B")], projects: ["/p/a", "/p/b"] },
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "session.defaultMode": { mode: "default" },
    "tui.attach": (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" }),
  });
});

afterEach(() => {
  page.unmount();
  location.hash = "";
});

describe("two TUI tabs (C4)", () => {
  it("R12 a split of two TUI sessions renders both terminals; only the focused split sends input/resize", async () => {
    localStorage.setItem("claude-ui.tabs", JSON.stringify([A, B]));
    localStorage.setItem("claude-ui.split", JSON.stringify({ dir: "row", ids: [A, B], at: 0, ratio: 0.5 }));
    location.hash = `#${A}`;
    page = renderApp();
    await frames();
    // Both split panes draw and both terminals attach: a TUI row needs no SessionView to be showable.
    expect(document.querySelectorAll('[data-testid="split"]').length).toBe(2);
    expect(xterm.all).toHaveLength(2);
    expect(asks().filter((m) => m.type === "tui.attach").map((m) => m.sessionId).sort()).toEqual([A, B]);
    // The non-focused split is visible (not the `hidden` class)...
    const views = [...document.querySelectorAll<HTMLElement>('[data-testid="terminal-view"]')];
    expect(views).toHaveLength(2);
    expect(views.every((v) => !v.classList.contains("hidden"))).toBe(true);
    // ... but only the focused split (A) drives the one input/size path.
    const byId = (id: string) => xterm.all[asks().filter((m) => m.type === "tui.attach").findIndex((m) => m.sessionId === id)]!;
    byId(A).data!("x");
    byId(B).data!("y");
    await resizeWindow();
    expect(asks().filter((m) => m.type === "terminal.input")).toEqual([expect.objectContaining({ terminalId: `tui:${A}`, data: "x" })]);
    byId(A).resize?.({ cols: 101, rows: 41 });
    byId(B).resize?.({ cols: 77, rows: 33 });
    await resizeWindow();
    expect(asks().filter((m) => m.type === "terminal.resize").at(-1)).toMatchObject({ terminalId: `tui:${A}`, cols: 101, rows: 41 });
    expect(asks().filter((m) => m.type === "terminal.resize").every((m) => m.terminalId === `tui:${A}`)).toBe(true);
  });

  /** Past the pane's 50 ms resize window: the last size wins and is sent once (C4). */
  const resizeWindow = async () => {
    await new Promise((r) => setTimeout(r, 60));
    await settle();
  };
  it("both attach, both panes stay mounted, and only the active tab sends input and resize", async () => {
    location.hash = `#${A}`;
    page = renderApp();
    await frames();
    // The second tab opens beside the first.
    const b = document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${B}"]`)!;
    b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await frames();
    expect(tabIds(document)).toEqual([A, B]);
    // Two xterms (both panes mounted), two Attaches, and no tab detached the other.
    expect(xterm.all).toHaveLength(2);
    expect(asks().filter((m) => m.type === "tui.attach").map((m) => m.sessionId).sort()).toEqual([A, B]);
    expect(asks().filter((m) => m.type === "tui.detach")).toEqual([]);
    // The active tab (B) sends its keys; the hidden tab's xterm would send nothing (the callback refuses a non-active tab).
    const byId = (id: string) => xterm.all[asks().filter((m) => m.type === "tui.attach").findIndex((m) => m.sessionId === id)]!;
    byId(B).data!("x");
    await settle();
    expect(asks().filter((m) => m.type === "terminal.input")).toEqual([expect.objectContaining({ terminalId: `tui:${B}`, data: "x" })]);
    byId(B).resize?.({ cols: 100, rows: 40 });
    await resizeWindow();
    expect(asks().filter((m) => m.type === "terminal.resize").at(-1)).toMatchObject({ terminalId: `tui:${B}`, cols: 100, rows: 40 });
    byId(B).resize?.({ cols: 120, rows: 36 });
    await resizeWindow();
    expect(asks().filter((m) => m.type === "terminal.resize").at(-1)).toMatchObject({ terminalId: `tui:${B}`, cols: 120, rows: 36 });
    expect(asks().filter((m) => m.type === "terminal.resize").every((m) => m.terminalId === `tui:${B}`)).toBe(true);
  });
});
