// @module-tag contract
import { describe, expect, it } from "vitest";
import { isTuiTerminalId, tuiSessionOf, tuiTerminalId, TUI_TERMINAL_PREFIX } from "../src/tui.ts";
import { TUI_TRANSCRIPT_IMAGE_BUDGET, TUI_TRANSCRIPT_IMAGE_INLINE_MAX, TUI_TRANSCRIPT_PARTS, TUI_TRANSCRIPT_PARTS_MAX } from "../src/wire.ts";

describe("the TUI terminal id namespace", () => {
  it("tuiTerminalId builds the Attach PTY id from the session id", () => {
    expect(TUI_TERMINAL_PREFIX).toBe("tui:");
    expect(tuiTerminalId("11111111-2222-3333-4444-555555555555")).toBe("tui:11111111-2222-3333-4444-555555555555");
  });

  it("tuiSessionOf recovers the session id of a TUI terminal id", () => {
    expect(tuiSessionOf("tui:11111111-2222-3333-4444-555555555555")).toBe("11111111-2222-3333-4444-555555555555");
  });

  it("round-trips tuiTerminalId through tuiSessionOf", () => {
    for (const sessionId of ["a", "0123456789abcdef", "11111111-2222-3333-4444-555555555555"]) {
      expect(tuiSessionOf(tuiTerminalId(sessionId))).toBe(sessionId);
    }
  });

  it("isTuiTerminalId recognizes only ids carrying the namespace prefix", () => {
    expect(isTuiTerminalId(tuiTerminalId("s1"))).toBe(true);
    expect(isTuiTerminalId("11111111-2222-3333-4444-555555555555")).toBe(false);
    expect(isTuiTerminalId("terminal:abc")).toBe(false);
    expect(isTuiTerminalId("")).toBe(false);
    expect(isTuiTerminalId(undefined as never)).toBe(false);
  });

  it("tuiSessionOf of a non-TUI id is undefined", () => {
    expect(tuiSessionOf("11111111-2222-3333-4444-555555555555")).toBeUndefined();
    expect(tuiSessionOf("tui:")).toBe("" as string);
  });
});

describe("the M2 transcript limits (GH-7 plan §2.5)", () => {
  it("pins the page size/clamp and the image inline/page budget", () => {
    expect(TUI_TRANSCRIPT_PARTS).toBe(100);
    expect(TUI_TRANSCRIPT_PARTS_MAX).toBe(300);
    expect(TUI_TRANSCRIPT_IMAGE_INLINE_MAX).toBe(1024 * 1024);
    expect(TUI_TRANSCRIPT_IMAGE_BUDGET).toBe(4 * 1024 * 1024);
    // A page budget always covers at least one inline image, else every image would be omitted.
    expect(TUI_TRANSCRIPT_IMAGE_BUDGET).toBeGreaterThanOrEqual(TUI_TRANSCRIPT_IMAGE_INLINE_MAX);
  });
});
