// @module-tag contract
import { describe, expect, it } from "vitest";
import { formatTuiLog, tuiLog, tuiWarn } from "../src/tui-log.ts";

// Q8: every TUI log line has the same parseable shape; a value that would break it is quoted. The log scan in
// tui-security-a5.test.ts asserts the call sites never put a token/body/typed input into these fields.
describe("structured TUI log lines (Q8)", () => {
  it("starts with tui event= and carries the session and state as fields", () => {
    expect(formatTuiLog("state", { session: "faad1111-2222-3333-4444-555555555555", state: "exited", code: 0 })).toBe(
      "tui event=state session=faad1111-2222-3333-4444-555555555555 state=exited code=0",
    );
  });

  it("skips undefined fields and quotes a value with whitespace so one incident stays one line", () => {
    expect(formatTuiLog("hook.rejected", { reason: "body too large", session: undefined })).toBe('tui event=hook.rejected reason="body too large"');
  });

  it("quotes control characters instead of letting a value forge a new record", () => {
    expect(formatTuiLog("fifo.reconnect", { reason: "eof\ninjected=1" })).toBe('tui event=fifo.reconnect reason="eof\\ninjected=1"');
  });

  it("writes through the caller's sink at info and warn level", () => {
    const info: string[] = [];
    const warn: string[] = [];
    tuiLog("attach", { session: "s1", listeners: 1 }, (line) => info.push(line));
    tuiWarn("pty.exit", { session: "s1", code: 143 }, (line) => warn.push(line));
    expect(info).toEqual(["tui event=attach session=s1 listeners=1"]);
    expect(warn).toEqual(["tui event=pty.exit session=s1 code=143"]);
  });
});
