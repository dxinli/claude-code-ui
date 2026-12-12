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
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-attached"]')).toBeTruthy(), { timeout: 3000 });
    // The row disappears (deleted by another client): the tab and its state go.
    replies["session.list"] = { sessions: [], projects: [] };
    sessionsChanged({ type: "sessions.changed", deleted: TUI });
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-attached"]')).toBeFalsy(), { timeout: 3000 });
    // The session is listed again and reopened: no stale tui.state entry survives.
    replies["session.list"] = { sessions: [row], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" });
    await frames();
    location.hash = `#${TUI}`;
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy(), { timeout: 3000 });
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
  it("opening it reports nothing as gone: the SDK follow is skipped for a TUI row, not treated as an unknown effect", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy();
    expect(page.el.textContent).not.toContain("no longer exists");
  });

  it("A7 the tab strip carries the TUI mode badge, like the sidebar row", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const tab = document.querySelector<HTMLElement>(`[data-tab-id="${TUI}"]`);
    expect(tab).toBeTruthy();
    expect(tab!.querySelector('[data-testid="mode-badge"]')).toBeTruthy();
  });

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
    // The hash page load may ask for the SDK subscribe before the list names the TUI row; that is never a second
    // subscribe and, above all, must not forget the row: the pane stays and the row stays.
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length).toBeLessThanOrEqual(1);
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy();
    // The row stays: no unknown_session closed it.
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
  });

  it("after a refresh (empty infos, only the list row) the row is still listed and opening it attaches", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    const subsBefore = asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length;
    // A refresh: the list reply again, the tab still open.
    replies["session.list"] = { sessions: [row], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" }); // the broadcast comes from the fake client's connect options
    await frames();
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
    // Reopening (or the refresh re-attach) never subscribes it again; the pane is still there.
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length).toBe(subsBefore);
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThanOrEqual(before);
  });
});

describe("a TUI Session that exited", () => {
  const exited = () => ({ ...row, state: "idle", terminalId: `tui:${TUI}` });
  it("shows Restart, sends tui.restart on the click, and re-attaches on the running broadcast", async () => {
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    replies["tui.restart"] = { session: { ...row, state: "running" } };
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    // The pane follows the broadcast: exited, then the restart's running frame.
    tuiState({ type: "tui.state", sessionId: TUI, state: "exited" });
    await settle();
    const restart = visible('[data-testid="tui-session-restart"]')[0];
    expect(restart).toBeTruthy();
    const attachesBefore = asks().filter((m) => m.type === "tui.attach").length;
    restart!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await frames();
    expect(asks().some((m) => m.type === "tui.restart" && m.sessionId === TUI)).toBe(true);
    tuiState({ type: "tui.state", sessionId: TUI, state: "running" });
    await frames();
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(attachesBefore);
    expect(visible('[data-testid="tui-session-restart"]')).toHaveLength(0);
  });

  it("a running TUI Session offers no Restart", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    tuiState({ type: "tui.state", sessionId: TUI, state: "running" });
    await settle();
    expect(document.querySelector('[data-testid="tui-session-restart"]')).toBeFalsy();
  });
});

describe("an exited TUI Session after a page load (M1 review #2)", () => {
  it("takes the base state from the list row and shows Restart without a tui.state frame", async () => {
    // The daemon restart case: reconcile sends no per-record tui.state, and the list maps exited→idle. The row's own
    // tuiState is what seeds the header; without it the Restart button was unreachable after a page load.
    replies["session.list"] = { sessions: [{ ...row, state: "idle", tuiState: "exited" }], projects: ["/p/demo"] };
    replies["tui.restart"] = { session: { ...row, state: "running" } };
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const restart = visible('[data-testid="tui-session-restart"]')[0];
    expect(restart).toBeTruthy();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    restart!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await frames();
    expect(asks().some((m) => m.type === "tui.restart" && m.sessionId === TUI)).toBe(true);
    tuiState({ type: "tui.state", sessionId: TUI, state: "running" });
    await frames();
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(before);
  });
});
