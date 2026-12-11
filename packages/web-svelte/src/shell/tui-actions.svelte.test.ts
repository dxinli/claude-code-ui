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
const sdk = { ...base("22222222-2222-2222-2222-222222222222", "Sdk one", { mode: "sdk", transcript: true }) };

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
