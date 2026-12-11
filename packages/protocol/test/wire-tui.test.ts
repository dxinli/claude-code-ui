// @module-tag contract
import { describe, expect, it } from "vitest";
import { MAX_TERMINAL_INPUT_BYTES, MAX_TUI_FRAME_BYTES, TUI_RING_BUFFER_BYTES, type ClientMessage, type ServerMessage } from "../src/wire.ts";

// The TUI wire surface (ticket #4, DESIGN section 4.2): the numbers below are the protocol constants the daemon and the web
// must agree on; the message shapes themselves are pinned by the daemon typecheck (areas.ts satisfies Handlers<DispatchedType>).
describe("TUI wire surface (DESIGN section 4.2, ADR-0007)", () => {
  it("caps one output frame at 256 KiB and the RingBuffer replay at 1 MiB; input keeps the terminal cap", () => {
    expect(MAX_TUI_FRAME_BYTES).toBe(256 * 1024);
    expect(TUI_RING_BUFFER_BYTES).toBe(1024 * 1024);
    expect(MAX_TERMINAL_INPUT_BYTES).toBe(64 * 1024);
  });

  it("carries tui.rename / tui.delete in the client union (reply `{}`)", () => {
    const rename: ClientMessage = { reqId: "4", type: "tui.rename", sessionId: "s", name: "Notes" };
    const remove: ClientMessage = { reqId: "5", type: "tui.delete", sessionId: "s" };
    expect([rename.type, remove.type]).toEqual(["tui.rename", "tui.delete"]);
    expect(rename.name).toBe("Notes");
  });

  it("carries tui.create / tui.attach / tui.detach and the TUI server messages in the unions", () => {
    const client: ClientMessage = { reqId: "1", type: "tui.create", name: "n", cwd: "/p", resume: "new" };
    expect(client.type).toBe("tui.create");
    const attach: ClientMessage = { reqId: "2", type: "tui.attach", sessionId: "s" };
    const detach: ClientMessage = { reqId: "3", type: "tui.detach", sessionId: "s" };
    expect([attach.type, detach.type]).toEqual(["tui.attach", "tui.detach"]);

    const result: ServerMessage = { type: "tui.attach.result", reqId: "2", sessionId: "s", terminalId: "t", scrollback: "" };
    const state: ServerMessage = { type: "tui.state", sessionId: "s", state: "running", attached: true, activity: "SessionStart" };
    const permission: ServerMessage = { type: "permission", sessionId: "s", card: { cardId: "c", tool: "Bash", summary: "ls" } };
    const resolved: ServerMessage = { type: "permission.resolved", sessionId: "s", cardId: "c", decision: "allow" };
    const changed: ServerMessage = { type: "transcript.changed", sessionId: "s" };
    expect([result.type, state.type, permission.type, resolved.type, changed.type]).toEqual([
      "tui.attach.result",
      "tui.state",
      "permission",
      "permission.resolved",
      "transcript.changed",
    ]);
    expect(state.attached).toBe(true);
    expect(resolved.decision).toBe("allow");
  });
});
