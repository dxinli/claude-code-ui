// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { decodeTuiOutput } from "./tui-output.ts";

describe("decodeTuiOutput", () => {
  it("decodes base64 pane bytes into the exact bytes for xterm.write", () => {
    expect(Array.from(decodeTuiOutput("aGVsbG8="))).toEqual(Array.from(Buffer.from("hello")));
    expect(Array.from(decodeTuiOutput(Buffer.from("\x1b[31mred\x1b[0m").toString("base64")))).toEqual(Array.from(Buffer.from("\x1b[31mred\x1b[0m")));
  });

  it("keeps bytes that are not valid UTF-8 (a lone 0xff never becomes U+FFFD)", () => {
    const raw = Buffer.from([0xff, 0xfe, 0x80]);
    expect(Array.from(decodeTuiOutput(raw.toString("base64")))).toEqual([0xff, 0xfe, 0x80]);
  });

  it("an empty snapshot is empty bytes", () => {
    expect(decodeTuiOutput("")).toEqual(new Uint8Array(0));
  });
});
