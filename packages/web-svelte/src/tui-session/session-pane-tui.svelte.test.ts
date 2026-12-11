// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import type { ServerMessage, SessionInfo } from "@claude-ui/protocol";
import SessionPaneTui from "./session-pane-tui.svelte";

// The TUI pane's wire path (the shared xterm view with the TUI callbacks): attach on mount and every reconnect,
// reset then replay the base64 snapshot, live frames decoded, input through terminal.input with the tui: id,
// resize only while active, detach on unmount.

const xterm = vi.hoisted(() => ({ all: [] as FakeTerm[] }));
type FakeTerm = {
  written: string[];
  resets: number;
  cols: number;
  rows: number;
  selection: string;
  viewportY: number;
  mouse: string;
  pasted: string[];
  onSel?: () => void;
  onScroll?: () => void;
  data?: (d: string) => void;
  resize?: (s: { cols: number; rows: number }) => void;
  key?: (e: KeyboardEvent) => boolean;
  disposed: boolean;
  parent?: HTMLElement;
  focused: number;
  fontSets: string[];
  options?: { fontFamily?: string };
};
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    t: FakeTerm = { written: [], resets: 0, cols: 80, rows: 24, selection: "", viewportY: 0, mouse: "none", pasted: [], disposed: false, focused: 0, fontSets: [] };
    options: { fontFamily?: string };
    constructor(options: { fontFamily?: string } = {}) {
      this.t.options = options;
      const t = this.t;
      this.options = new Proxy(options, { set: (o, k, v) => (k === "fontFamily" && t.fontSets.push(v), Reflect.set(o, k, v)) });
      xterm.all.push(this.t);
    }
    get cols() { return this.t.cols; }
    get rows() { return this.t.rows; }
    get element() { return this.t.parent; }
    loadAddon() {}
    open(parent: HTMLElement) {
      this.t.parent = parent;
      if (!parent.querySelector(".xterm-screen")) parent.append(Object.assign(document.createElement("div"), { className: "xterm-screen" }));
    }
    focus() { if (this.t.parent) this.t.focused++; }
    write(d: string) { this.t.written.push(d); }
    reset() { this.t.resets++; this.t.written = []; }
    get buffer() { return { active: { viewportY: this.t.viewportY, cursorX: 2, cursorY: 1, baseY: 0 } }; }
    get modes() { return { mouseTrackingMode: this.t.mouse }; }
    getSelectionPosition() { return this.t.selection ? { start: { x: 0, y: 0 }, end: { x: 5, y: 3 } } : undefined; }
    onSelectionChange(f: () => void) { this.t.onSel = f; }
    onScroll(f: () => void) { this.t.onScroll = f; }
    paste(s: string) { this.t.pasted.push(s); }
    getSelection() { return this.t.selection; }
    hasSelection() { return this.t.selection !== ""; }
    onData(f: (d: string) => void) { this.t.data = f; }
    onResize(f: (s: { cols: number; rows: number }) => void) { this.t.resize = f; }
    attachCustomKeyEventHandler(f: (e: KeyboardEvent) => boolean) { this.t.key = f; }
    dispose() { this.t.disposed = true; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

Object.defineProperty(HTMLElement.prototype, "offsetParent", { get: function () { return document.body; } });
const size = { w: 100 };
Object.defineProperty(HTMLElement.prototype, "clientWidth", { get: () => size.w });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { get: () => 100 });
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
afterEach(async () => {
  await act(() => root.render(null));
  await settle();
  xterm.all = [];
});

const session: SessionInfo = {
  id: "tui-s1",
  cwd: "/repo",
  state: "running",
  model: "default",
  permissionMode: "default",
  effort: "default",
  mode: "tui",
  terminalId: "tui:tui-s1",
  permissionModes: [],
};

/** Fake client: records requests, answers tui.attach and tui.transcript, drives the terminal.output listener. */
const fakeClient = (transcript: { parts: unknown[]; older?: string; title?: string } = { parts: [] }) => {
  const sent: Record<string, unknown>[] = [];
  const listeners = new Set<(m: ServerMessage) => void>();
  const request = vi.fn(async (m: { type: string; sessionId?: string }) => {
    if (m.type === "tui.attach") return { sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: Buffer.from("older\n").toString("base64") };
    if (m.type === "tui.transcript") return transcript;
    sent.push(m);
    return {};
  });
  const onTerminal = (l: (m: ServerMessage) => void) => (listeners.add(l), () => void listeners.delete(l));
  const emit = (m: ServerMessage) => listeners.forEach((l) => l(m));
  return { request, onTerminal, sent: () => sent, emit } as unknown as {
    request: (m: { type: string; sessionId?: string }) => Promise<unknown>;
    onTerminal: (l: (m: ServerMessage) => void) => () => void;
    sent: () => Record<string, unknown>[];
    emit: (m: ServerMessage) => void;
  };
};

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
/** Past the pane's 50 ms resize window (C4). */
const resizeWindow = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const render = (
  client: ReturnType<typeof fakeClient>,
  status: "connected" | "reconnecting" = "connected",
  active = true,
  tuiState: { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown" } = { state: "running", attached: true },
  extra: {
    title?: string;
    card?: { cardId: string; tool: string; summary: string };
    transcriptTick?: number;
    visible?: boolean;
    onUpload?: (file: File) => Promise<string>;
    onCloseSession?: () => void;
  } = {},
) =>
  act(async () =>
    root.render(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: client as never,
      status,
      tuiState,
      active,
      onCloseTab: () => {},
      ...extra,
    }),
  );
/** The decoded bytes of `text`, as xterm.write receives them (a Uint8Array of the raw bytes). */
const bytes = (text: string) => new Uint8Array(Buffer.from(text));
/** One raw byte sequence, as xterm.write receives it. */
const raw = (...n: number[]) => new Uint8Array(n);

it("attaches on mount: reset then the decoded snapshot, then live frames decoded", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ type: "tui.attach", sessionId: "tui-s1" }));
  const t = xterm.all[0]!;
  // The snapshot is base64 on the wire: xterm.write sees the decoded bytes, not the base64 text.
  expect(t.resets).toBe(1);
  expect(t.written).toEqual([bytes("older\n")]);
  // A live frame after the replay lands decoded too.
  c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: Buffer.from("live\n").toString("base64") } as never);
  await settle();
  expect(t.written).toEqual([bytes("older\n"), bytes("live\n")]);
  // Non-ASCII bytes are written as they are: xterm reads a string as UTF-16 code points (C8), so the wire bytes
  // (CJK, an emoji, a lone 0xff) must reach it untouched.
  c.emit({ type: "terminal.output", terminalId: `tui:tui-s1`, data: Buffer.concat([Buffer.from("你好🎉"), Buffer.from([0xff])]).toString("base64") } as never);
  await settle();
  expect(t.written[2]).toEqual(new Uint8Array(Buffer.concat([Buffer.from("你好🎉"), Buffer.from([0xff])])));
  expect(t.written[2]![0]).toBe(0xe4); // the CJK lead byte, not U+00E4 as a string would make it
  expect(t.written[2]![t.written[2]!.length - 1]).toBe(0xff); // the lone 0xff is not U+FFFD
});

it("a refused attach surfaces its error in the header", async () => {
  const c = fakeClient();
  c.request = vi.fn(async () => {
    throw Object.assign(new Error("no TUI session tui-s1"), { code: "session_not_found" });
  });
  await render(c);
  await flush();
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("no TUI session tui-s1");
});

it("sends typed input through terminal.input with the tui: id, and errors surface in the header", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  xterm.all[0]!.data!("hi\r");
  await settle();
  expect(c.sent()).toEqual([expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "hi\r" })]);
  // A refused input (input_backlog) shows in the header's error line.
  const failed = fakeClient();
  failed.request = vi.fn(async (m: { type: string }) => {
    if (m.type === "tui.attach") return { sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: "" };
    throw Object.assign(new Error("the shell has not read"), { code: "input_backlog" });
  });
  await render(failed);
  await flush();
  xterm.all[0]!.data!("x");
  await settle();
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("the shell has not read");
});

it("resize goes out only while the tab is active (focusedOnly, C4)", async () => {
  const c = fakeClient();
  await render(c, "connected", true);
  await flush();
  xterm.all[0]!.resize?.({ cols: 100, rows: 40 });
  await resizeWindow();
  expect(c.sent()).toEqual([expect.objectContaining({ type: "terminal.resize", terminalId: "tui:tui-s1", cols: 100, rows: 40 })]);

  const inactive = fakeClient();
  await render(inactive, "connected", false);
  await flush();
  xterm.all[0]!.resize?.({ cols: 120, rows: 36 });
  await resizeWindow();
  expect(inactive.sent()).toEqual([]);
});

it("a resize storm sends one size: the last one (C4, 50 ms throttle)", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const resizes = () => c.sent().filter((m) => m.type === "terminal.resize");
  const before = resizes().length;
  for (const cols of [100, 110, 120, 130]) xterm.all[0]!.resize?.({ cols, rows: 40 });
  await resizeWindow();
  expect(resizes().length - before).toBe(1);
  expect(resizes().at(-1)).toMatchObject({ type: "terminal.resize", terminalId: "tui:tui-s1", cols: 130, rows: 40 });
});

it("a size queued before the tab was hidden is never sent (A7 step 2)", async () => {
  const c = fakeClient();
  await render(c, "connected", true);
  await flush();
  await resizeWindow(); // drain the attach size
  const before = c.sent().filter((m) => m.type === "terminal.resize").length;
  xterm.all[0]!.resize?.({ cols: 100, rows: 40 });
  await render(c, "connected", false);
  await settle();
  await resizeWindow();
  expect(c.sent().filter((m) => m.type === "terminal.resize").length).toBe(before);
});

it("detaches on unmount; the tmux session keeps running (detach, not close)", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  await act(() => root.render(null));
  await settle();
  expect(c.sent()).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: "tui-s1" }));
  expect(xterm.all[0]!.disposed).toBe(true);
});

it("re-attaches on reconnect (replay semantics: clear then replay)", async () => {
  const c = fakeClient();
  await render(c, "reconnecting");
  await flush();
  expect(c.sent()).toEqual([]); // no attach while the connection is down
  await render(c, "connected");
  await flush();
  expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ type: "tui.attach", sessionId: "tui-s1" }));
  expect(xterm.all[0]!.written).toEqual([bytes("older\n")]);
});

/** The attaches in a fake client's request calls. */
const attaches = (c: ReturnType<typeof fakeClient>) =>
  (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === "tui.attach").length;

describe("restart of an exited TUI Session (DESIGN section 5)", () => {
  it("offers Restart only for an exited session; the click sends tui.restart and re-attaches on running", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" });
    await flush();
    const before = attaches(c);
    expect(c.sent().some((m) => m.type === "tui.restart")).toBe(false);
    const button = el.querySelector<HTMLElement>('[data-testid="tui-session-restart"]')!;
    expect(button).toBeTruthy();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: "tui-s1" }));
    // One attach path only: the running frame (not the reply) re-attaches the same xterm.
    expect(attaches(c)).toBe(before);
    await render(c, "connected", true, { state: "running" });
    await flush();
    expect(attaches(c)).toBeGreaterThan(before); // the running frame re-attaches (the reply alone did not)
    // The same xterm keeps the pane: it attaches again and replays (the fake answers an empty snapshot, so no reset).
    expect(xterm.all).toHaveLength(1);
  });

  it("a no-restart running session has no Restart button; a state broadcast exited → running re-attaches", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" });
    await flush();
    expect(el.querySelector('[data-testid="tui-session-restart"]')).toBeFalsy();
    // Another tab restarted it: the exited → running broadcast lands as a tuiState change, and this pane attaches
    // to the new runtime without sending a restart of its own.
    await render(c, "connected", true, { state: "exited" });
    await flush();
    const before = attaches(c);
    await render(c, "connected", true, { state: "running" });
    await flush();
    expect(attaches(c)).toBeGreaterThan(before);
    expect(c.sent().some((m) => m.type === "tui.restart")).toBe(false);
  });

  it("New conversation sends fresh: true", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" });
    await flush();
    const fresh = el.querySelector<HTMLElement>('[data-testid="tui-session-restart-fresh"]')!;
    fresh.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: "tui-s1", fresh: true }));
  });

  it("a refused restart surfaces its error in the header and does not re-attach", async () => {
    const c = fakeClient();
    c.request = vi.fn(async (m: { type: string; sessionId?: string }) => {
      if (m.type === "tui.attach") return { sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" };
      throw Object.assign(new Error("the cwd is gone"), { code: "cwd_not_allowed" });
    }) as never;
    await render(c, "connected", true, { state: "exited" });
    await flush();
    const before = attaches(c);
    el.querySelector<HTMLElement>('[data-testid="tui-session-restart"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("the cwd is gone");
    expect(attaches(c)).toBe(before);
  });
});

describe("M2 semantic side channel in the pane", () => {
  it("shows the row title, the live activity and a degraded hook badge", async () => {
    await render(fakeClient(), "connected", true, { state: "needs_input", attached: true, activity: "Bash: echo hi", hooks: "degraded" }, { title: "Fix the sidebar" });
    await flush();
    expect(el.querySelector("[data-testid=tui-session-name]")?.textContent).toBe("Fix the sidebar");
    expect(el.querySelector("[data-testid=tui-session-activity]")?.textContent).toBe("Bash: echo hi");
    expect(el.querySelector("[data-testid=tui-hooks-degraded]")?.textContent).toBeTruthy();
    expect(el.querySelector("[data-testid=tui-session-state]")?.textContent).toBe("Needs input");
  });

  it("shows the display-only permission card with no answer buttons, and clears it when the card goes", async () => {
    const card = { cardId: "c1", tool: "Bash", summary: "Bash: touch /tmp/x" };
    await render(fakeClient(), "connected", true, { state: "needs_input" }, { card });
    await flush();
    const banner = el.querySelector("[data-testid=tui-permission-card]")!;
    expect(banner.textContent).toContain("Bash: touch /tmp/x");
    expect(banner.textContent).toContain("Answer in the terminal");
    expect(banner.querySelectorAll("button")).toHaveLength(0);
    // The daemon resolved it: no banner.
    await render(fakeClient(), "connected", true, { state: "running" }, { card: undefined });
    await flush();
    expect(el.querySelector("[data-testid=tui-permission-card]")).toBeFalsy();
  });

  it("toggles the read-only transcript panel; it requests tui.transcript and never sends an SDK subscribe", async () => {
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }] });
    await render(c);
    await flush();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeFalsy();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeTruthy();
    expect((c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.some(([m]) => m.type === "tui.transcript")).toBe(true);
    expect((c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.some(([m]) => m.type === "session.subscribe")).toBe(false);
    // The terminal still takes input behind the panel (the terminal path is untouched, C1/C4).
    xterm.all[0]!.data!("hi\r");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "hi\r" }));
    // The same toggle closes it.
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeFalsy();
  });

  it("refetches the transcript on a transcript.changed tick", async () => {
    const c = fakeClient({ parts: [] });
    await render(c, "connected", true, { state: "running" }, { transcriptTick: 0 });
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    const transcripts = () => (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === "tui.transcript").length;
    const before = transcripts();
    await render(c, "connected", true, { state: "running" }, { transcriptTick: 1 });
    await settle();
    expect(transcripts()).toBeGreaterThan(before);
  });
});

describe("M3 phone key bar in the pane", () => {
  const press = (id: string) => el.querySelector<HTMLElement>(`[data-testid="tui-key-${id}"]`)!.click();

  it("sends Esc, Tab and the arrows through the one terminal.input path on the tui: id", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    press("esc");
    press("tab");
    press("right");
    await settle();
    expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\x1b" }),
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\t" }),
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\x1b[C" }),
    ]);
  });

  it("a hidden tab sends nothing: neither typed xterm input nor a key-bar key (focusedOnly, C4)", async () => {
    const c = fakeClient();
    await render(c, "connected", false);
    await flush();
    // The xterm itself (a hardware keyboard) must be refused too, not only the bar.
    xterm.all[0]!.data!("x");
    press("esc");
    press("ctrl-c");
    await settle();
    expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  });

  it("Ctrl+C copies a selection and interrupts without one", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText, readText: async () => "" } });
    const c = fakeClient();
    await render(c);
    await flush();
    const t = xterm.all[0]!;
    press("ctrl-c");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "\x03" }));
    t.selection = "picked text";
    press("ctrl-c");
    await settle();
    expect(writeText).toHaveBeenCalledWith("picked text");
    expect(c.sent().filter((m) => m.type === "terminal.input" && m.data === "\x03")).toHaveLength(1);
  });

  it("the Ctrl latch turns the next typed letter into its control byte and clears itself", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    press("ctrl");
    await settle();
    expect(el.querySelector('[data-testid="tui-key-ctrl"]')!.getAttribute("aria-pressed")).toBe("true");
    xterm.all[0]!.data!("a");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "\x01" }));
    // The latch is used: the next letter is ordinary.
    xterm.all[0]!.data!("b");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "b" }));
  });

  it("an exited session has no key bar (Restart replaces it)", async () => {
    await render(fakeClient(), "connected", true, { state: "exited" });
    await flush();
    expect(el.querySelector('[data-testid="tui-mobile-keys"]')).toBeFalsy();
  });
});

describe("A5 exited sessions never attach", () => {
  it("an exited session on mount shows the header + Restart and sends no tui.attach (no session_not_found)", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" });
    await flush();
    expect(attaches(c)).toBe(0);
    expect(el.querySelector('[data-testid="tui-session-restart"]')).toBeTruthy();
    expect(el.querySelector("[data-testid=tui-session-error]")).toBeFalsy();
    // A running frame attaches once (the restart path), the same xterm keeping the pane.
    await render(c, "connected", true, { state: "running" });
    await flush();
    // The exited → running frame re-attaches (reattachTick); the same xterm keeps the pane.
    expect(attaches(c)).toBeGreaterThanOrEqual(1);
    expect(c.sent().some((m) => m.type === "tui.detach")).toBe(false);
    expect(xterm.all).toHaveLength(1);
  });
});

describe("A3 pasted/dropped files become terminal input paths", () => {
  const file = (name = "shot.png") => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
  const event = (type: "paste" | "drop", f: File) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { files: [f] } });
    Object.defineProperty(e, "dataTransfer", { value: { files: [f], types: ["Files"] } });
    return e;
  };
  const pane = () => el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;

  it("a pasted image is uploaded and its local path + space is sent into terminal.input (never screen-parsed)", async () => {
    const onUpload = vi.fn(async () => "/uploads/u-1/shot.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).toHaveBeenCalledWith(expect.objectContaining({ name: "shot.png" }));
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "/uploads/u-1/shot.png " }));
  });

  it("a dropped file takes the same path; a failed upload surfaces its error", async () => {
    const onUpload = vi.fn(async () => Promise.reject(new Error("too large")));
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("drop", file("big.png"))));
    await flush();
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("too large");
  });

  it("an exited session accepts no file (there is no terminal to type into)", async () => {
    const onUpload = vi.fn(async () => "/u/x.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).not.toHaveBeenCalled();
  });
});

describe("A1 Close session in the header", () => {
  it("a running session offers Close session (distinct from Close tab); an exited one does not", async () => {
    const close = vi.fn();
    await render(fakeClient(), "connected", true, { state: "running" }, { onCloseSession: close });
    await flush();
    const button = el.querySelector<HTMLElement>('[data-testid="tui-session-close-session"]')!;
    expect(button.textContent).toContain("Close session");
    button.click();
    expect(close).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="tui-session-close"]')).toBeTruthy();

    await render(fakeClient(), "connected", true, { state: "exited" }, { onCloseSession: close });
    await flush();
    expect(el.querySelector('[data-testid="tui-session-close-session"]')).toBeFalsy();
  });
});
