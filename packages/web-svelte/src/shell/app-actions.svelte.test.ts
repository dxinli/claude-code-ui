// @module-tag user-visible
// Sidebar actions of the whole shell with a fake daemon: Remove project asks first (port of packages/web/src/app.test.tsx 488-509). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, sent, settle, tuiState } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ id, cwd: "/p/demo", state: "idle", model: "default", permissionMode: "default", effort: "default", mode: "sdk", permissionModes: ["default"], title, lastActivity: 0, archived: false, transcript: true });

let page: ReturnType<typeof renderApp>;

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  Object.assign(replies, {
    "session.list": { sessions: [item(ID, "Demo")], projects: ["/p/demo"] },
    "session.subscribe": { logEpoch: "e1", session: item(ID, "Demo") },
    "models.list": { models: [] },
    "project.remove": {},
  });
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("Remove project", () => {
  it("asks first; Cancel keeps it, Remove sends project.remove", async () => {
    const removeSent = () => sent.filter((m) => m.type === "project.remove");
    const remove = async () => {
      page.el.querySelector<HTMLElement>('[data-testid="project-remove"]')!.click();
      await settle();
    };
    const dialog = () => document.querySelector('[data-testid="remove-project-dialog"]');
    await remove();
    expect(dialog()?.textContent).toContain("Remove project?");
    document.querySelector<HTMLElement>('[data-testid="remove-project-cancel"]')!.click();
    await settle();
    expect(removeSent()).toEqual([]);
    await remove();
    document.querySelector<HTMLElement>('[data-testid="remove-project-confirm"]')!.click();
    await settle();
    expect(removeSent()).toEqual([{ type: "project.remove", cwd: "/p/demo" }]);
  });
});

describe("a TUI row's state comes from its hook channel", () => {
  it("seeds needs_input/idle from the list before the first tui.state frame", async () => {
    page.unmount();
    resetFakeDaemon();
    const tui = { ...item(ID, "Demo"), mode: "tui", live: true, terminalId: `tui:${ID}`, state: "idle", tuiState: "needs_input" } as unknown as SessionListItem;
    Object.assign(replies, { "session.list": { sessions: [tui], projects: ["/p/demo"] } });
    page = renderApp();
    await settle();
    expect(page.el.querySelector<HTMLElement>('[data-testid="session-item"]')?.dataset.state).toBe("needs_input");
  });

  it("overlays running/needs_input/idle from tui.state, maps exited to closed, and never turns attached into a state", async () => {
    page.unmount();
    resetFakeDaemon();
    const tui = { ...item(ID, "Demo"), mode: "tui", live: true, terminalId: `tui:${ID}`, tuiState: "running" } as unknown as SessionListItem;
    Object.assign(replies, { "session.list": { sessions: [tui], projects: ["/p/demo"] } });
    page = renderApp();
    await settle();
    const row = () => page.el.querySelector<HTMLElement>('[data-testid="session-item"]');
    expect(row()?.dataset.state).toBe("running");
    tuiState({ type: "tui.state", sessionId: ID, state: "needs_input", hooks: "ok" });
    await settle();
    expect(row()?.dataset.state).toBe("needs_input");
    tuiState({ type: "tui.state", sessionId: ID, state: "idle", attached: true });
    await settle();
    expect(row()?.dataset.state).toBe("idle"); // attached is an overlay badge, never the base state
    tuiState({ type: "tui.state", sessionId: ID, state: "exited" });
    await settle();
    expect(row()?.dataset.state).toBe("closed"); // the row's exited state
  });
});
