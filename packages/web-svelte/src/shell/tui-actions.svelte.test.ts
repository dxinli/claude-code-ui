// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem } from "@claude-ui/protocol";
import { replies, renderApp, resetFakeDaemon, sent, settle } from "./app-test-utils.svelte.ts";

// R15 in the whole shell: a TUI Session row's Rename, Restart and Delete reach the TUI registry operations (tui.rename /
// tui.restart / tui.delete), never the SDK transcript ones (session.rename / session.delete), and the Delete dialog says
// the transcript is kept.
vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return { ...real, connect: (opts: Parameters<typeof real.connect>[0]) => fakeConnect(opts as never) as never };
});

const NOW = 1_000_000_000_000;
const base = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  id,
  cwd: "/p/demo",
  state: "idle",
  model: "default",
  permissionMode: "default",
  effort: "default",
  mode: "tui",
  permissionModes: [],
  title,
  lastActivity: NOW - 1000,
  archived: false,
  transcript: false,
  terminalId: `tui:${id}`,
}) as SessionListItem

const row = base("11111111-1111-1111-1111-111111111111", "Demo tui");
/** A hub with one Side project: the picker for a TUI Session must refuse it, the SDK mode keep it. */
const sdk = { ...base("22222222-2222-2222-2222-222222222222", "Sdk one", { mode: "sdk", transcript: true }) };
const sideList = { sessions: [row, sdk], projects: ["/p/side", "/p/local"], sides: [{ id: "ssh:dev", label: "SSH dev", state: "ready" }], cwdSides: { "/p/side": "ssh:dev" } };

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${id}"]`);
const menuOpen = async (title: string) => {
  const trigger = document.querySelector<HTMLElement>(`[data-testid="session-menu"][aria-label="Actions for ${title}"]`)!;
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  await settle(0);
  await settle(0);
};

beforeEach(() => {
  resetFakeDaemon();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [row, sdk], projects: ["/p/demo"] },
    "models.list": { models: [] },
    "session.defaultMode": { mode: "default" },
    "tui.restart": { session: { ...row, state: "running" } },
    "tui.create": { session: row },
  });
});

afterEach(() => {
  page.unmount();
  location.hash = "";
});

describe("session mode and the Hub-local gate (R15, review MUST-FIX 2 / SHOULD-FIX 4)", () => {
  const openNew = async (cwd?: string) => {
    replies["session.list"] = sideList;
    page = renderApp();
    await settle();
    const button = cwd ? document.querySelector<HTMLElement>(`[data-cwd="${cwd}"] [data-testid="project-new-session"]`) : document.querySelector<HTMLElement>('[data-testid="tab-new"]');
    button!.click();
    flushSync();
    await settle(0);
  };
  const chip = () => document.querySelector<HTMLElement>('[data-testid="project-chip"]')!;

  it("an explicit SDK pick survives an engine switch, and a Side project stays allowed", async () => {
    await openNew("/p/local");
    document.querySelector<HTMLElement>('[data-testid="session-mode-sdk"]')!.click();
    flushSync();
    await settle(0);
    const engine = document.querySelector<HTMLElement>('[data-testid="engine-chip"]')!;
    engine.focus();
    engine.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle(0);
    const option = document.querySelector<HTMLElement>('[data-testid="engine-opencode"]')!;
    option.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    option.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    option.click();
    flushSync();
    await settle(0);
    expect(engine.getAttribute("aria-label")).toBe("Engine: OpenCode");
    // The SDK pick survived the engine branch (it used to be dropped with the rest of the pick).
    expect(document.querySelector<HTMLElement>('[data-testid="session-mode-sdk"]')!.getAttribute("aria-pressed")).toBe("true");
    // ... so the Side project is not disabled by a TUI gate that should not apply.
    chip().click();
    flushSync();
    await settle(0);
    const side = document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/side"]')!;
    expect(side.dataset.disabled).toBeUndefined();
  });

  it("the default TUI mode moves a Side draft to the Hub project when the tab opens (before Enter can send it)", async () => {
    await openNew("/p/side");
    expect(chip().textContent).toContain("local");
    expect(document.querySelector('[data-testid="project-not-allowed"]')).toBeNull();
    // The Side row stays visibly disabled in the TUI picker, with its reason.
    chip().click();
    flushSync();
    await settle(0);
    const side = document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/side"]')!;
    expect(side.dataset.disabled).toBeDefined();
    expect(side.textContent).toContain("TUI sessions run on this machine only");
  });
});

describe("TUI actions in the shell (R15)", () => {
  it("starting a new session creates a TUI session named after its folder", async () => {
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-cwd="/p/demo"] [data-testid="project-new-session"]')!.click();
    flushSync();
    await settle(0);
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="new-session-tab"] textarea')!;
    box.value = "hello";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo" }));
  });

  it("A3 a new-session draft image is uploaded and its path typed into the TUI (never silently dropped)", async () => {
    replies["fs.upload"] = { path: "/uploads/u-1/image-1.png" };
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-cwd="/p/demo"] [data-testid="project-new-session"]')!.click();
    flushSync();
    await settle(0);
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="new-session-tab"] textarea')!;
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [file] } });
    box.dispatchEvent(paste);
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    // The image goes to the TUI session's uploads folder (a TUI session has no SDK prompt to carry it)...
    expect(asks()).toContainEqual(expect.objectContaining({ type: "fs.upload", name: "image-1.png", sessionId: row.id }));
    // ... and its local path is typed into the TUI terminal input.
    expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: expect.stringMatching(/^tui:/), data: "/uploads/u-1/image-1.png " }));
  });

  it("Rename sends tui.rename with the title as `name`", async () => {
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-rename"]')!.click();
    flushSync();
    await settle(0);
    const field = document.querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
    field.value = "Renamed";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: row.id, name: "Renamed" }));
    expect(asks().some((m) => m.type === "session.rename")).toBe(false);
  });

  it("Restart (an exited row) sends tui.restart, never an SDK request", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "closed", tuiState: "exited" }], projects: ["/p/demo"] };
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: row.id }));
  });

  it("A1 Close session (a running row) sends tui.close, distinct from Delete", async () => {
    page = renderApp();
    await settle();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-close-session"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.close", sessionId: row.id }));
    expect(asks().some((m) => m.type === "tui.delete")).toBe(false);
  });

  it("Delete asks with the transcript-kept text and sends tui.delete", async () => {
    page = renderApp();
    await settle();
    expect(rowEl(row.id)).toBeTruthy();
    await menuOpen("Demo tui");
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    await settle(0);
    expect(document.querySelector('[data-testid="delete-dialog"]')?.textContent).toContain("Its Claude Code transcript is kept.");
    document.querySelector<HTMLElement>('[data-testid="delete-confirm"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.delete", sessionId: row.id }));
    expect(asks().some((m) => m.type === "session.delete")).toBe(false);
  });
});
