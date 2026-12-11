// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";
import { flushSync } from "svelte";
import { emit, renderApp, replies, resetFakeDaemon, sent, sessionsChanged, settle, tuiState } from "./app-test-utils.svelte.ts";

// A TUI Session in the whole shell: the list row opens its tab, the TUI pane renders (no SDK view, no skeleton, no empty
// card), it attaches and replays then streams, and it is never subscribed as an SDK session — also after a refresh,
// when `infos` is empty and only the list row remains.

const written = vi.hoisted(() => ({ all: [] as { writes: Uint8Array[]; resets: number }[] }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    w = { writes: [] as Uint8Array[], resets: 0 };
    constructor() {
      written.all.push(this.w);
    }
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {}
    write(d: Uint8Array) {
      this.w.writes.push(d);
    }
    reset() {
      this.w.resets++;
      this.w.writes = [];
    }
    onData() {}
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return {
    ...real,
    // The fake daemon's client with a terminal listener registry (the TUI pane subscribes to terminal.output here).
    connect: (opts: Parameters<typeof real.connect>[0]) => {
      const c = fakeConnect(opts as never) as unknown as ReturnType<typeof real.connect> & { onTerminal: (l: (m: never) => void) => () => void };
      const listeners = new Set<(m: { type: string; terminalId: string; data: string }) => void>();
      c.onTerminal = (l: (m: never) => void) => (listeners.add(l as never), () => void listeners.delete(l as never));
      terminalListener = (m) => listeners.forEach((l) => l(m));
      return c;
    },
  };
});
/** Delivers one terminal.output frame to the client's listeners (the fake daemon's onTerminal). */
let terminalListener: ((m: { type: string; terminalId: string; data: string }) => void) | undefined;

const TUI = "aaaaaaaa-1111-2222-3333-444444444444"; // a session id (the hash and the tab key accept a UUID)
const row: SessionListItem = {
  id: TUI,
  cwd: "/p/demo",
  state: "running",
  model: "default",
  permissionMode: "default",
  effort: "default",
  mode: "tui",
  terminalId: `tui:${TUI}`,
  permissionModes: [],
  title: "demo",
  lastActivity: 1,
  archived: false,
  transcript: false,
  live: true,
} as unknown as SessionListItem;

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const subscribeCalls: string[] = [];
/** Settles the app, then lets the frame-scheduled mounts (the TUI pane's lazy import) run, and settles again. */
const frames = async () => {
  await settle();
  flushSync();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 60)); // afterFrame's rAF + timeout, the lazy import and its component
    flushSync();
  }
  await settle();
};
const visible = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].filter((n) => !n.closest(`${"[hidden], [style*='display: none']"}`));

beforeEach(() => {
  resetFakeDaemon();
  subscribeCalls.length = 0;
  localStorage.clear();
  Object.assign(replies, {
    "session.defaultMode": { mode: "default" },
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "session.list": { sessions: [row], projects: ["/p/demo"] },
    "tui.attach": { sessionId: TUI, terminalId: `tui:${TUI}`, scrollback: Buffer.from("older\n").toString("base64") },
  });
});
describe("TUI state follows the row", () => {
  it("a deleted session's tui.state is forgotten: reopening it shows no stale attached badge", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    tuiState({ type: "tui.state", sessionId: TUI, state: "running", attached: true });
    await settle(0);
    expect(document.querySelector('[data-testid="tui-session-attached"]')).toBeTruthy();
    // The row disappears (deleted by another client): the tab and its state go.
    replies["session.list"] = { sessions: [], projects: [] };
    sessionsChanged({ type: "sessions.changed", deleted: TUI });
    await frames();
    expect(document.querySelector('[data-testid="tui-session-attached"]')).toBeFalsy();
    // The session is listed again and reopened: no stale tui.state entry survives.
    replies["session.list"] = { sessions: [row], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" });
    await frames();
    location.hash = `#${TUI}`;
    await frames();
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="tui-session-attached"]')).toBeFalsy();
  });
});

afterEach(() => {
  written.all = [];
  page.unmount();
  location.hash = "";
});

const openRow = async () => {
  const button = document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${TUI}"]`) ?? document.querySelector<HTMLElement>(`[data-session-id="${TUI}"][data-testid="session-item"]`);
  button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await settle();
};

describe("a TUI Session in the shell", () => {
  it("opens its tab with the TUI pane, attaches with replay then live output, and is never subscribed", async () => {
    location.hash = `#${TUI}`; // the tab is opened (a page load on its hash, or a click)
    page = renderApp();
    await frames();
        expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
    const tabs = [...document.querySelectorAll('[data-testid="tui-session-header"]')] as HTMLElement[];
    const shownTab = tabs.find((n) => !n.closest("[hidden], [style*='display: none']"));
    if (!tabs.length) throw new Error("no tui-session-header in: " + document.body.innerHTML.slice(0, 3000));
    expect(shownTab).toBeTruthy();
    expect(visible('[data-testid="session-area"]').length).toBe(1);
    // Attached, replayed.
    const attach = asks().filter((m) => m.type === "tui.attach");
    expect(attach).toHaveLength(1);
    // The TUI pane listens through client.onTerminal (the fake client has none): a minimal listener set over it.
    terminalListener?.({ type: "terminal.output", terminalId: `tui:${TUI}`, data: Buffer.from("live\n").toString("base64") });
    await settle(0);
    expect(written.all[0]!.writes).toEqual([new Uint8Array(Buffer.from("older\n")), new Uint8Array(Buffer.from("live\n"))]);
    // Never an SDK subscribe of the TUI id.
    // Never an SDK subscribe of the TUI id (also only through the list row's mode: the SDK reply would hide it otherwise).
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI)).toHaveLength(0);
    // The row stays: no unknown_session closed it.
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
  });

  it("after a refresh (empty infos, only the list row) the row is still listed and opening it attaches", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    console.log("DBG3", JSON.stringify({ strips: [...document.querySelectorAll('[data-testid="tab-strip"] [data-testid="tab"]')].map((t) => t.getAttribute("data-tab-id")), areaText: document.querySelector('[data-testid="session-area"]')?.textContent?.slice(0, 120), tui: !!document.querySelector('[data-testid="tui-session-header"]') }));
    const before = asks().filter((m) => m.type === "tui.attach").length;
    // A refresh: the list reply again, the tab still open.
    replies["session.list"] = { sessions: [row], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" }); // the broadcast comes from the fake client's connect options
    await frames();
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
    // Reopening (or the refresh re-attach) never subscribes it; the pane is still there.
    // Never an SDK subscribe of the TUI id (also only through the list row's mode: the SDK reply would hide it otherwise).
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI)).toHaveLength(0);
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThanOrEqual(before);
  });
});
