// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { NEW_DRAFT } from "./new-session.ts";

describe("the new-session draft default", () => {
  it("starts in the TUI mode (R16): every new draft — the first and each reset — is a TUI Session", () => {
    expect(NEW_DRAFT.sessionMode).toBe("tui");
  });
});
