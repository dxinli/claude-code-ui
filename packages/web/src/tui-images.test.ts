// @module-tag contract
import { describe, expect, it } from "vitest";
import { draftImageFiles } from "./tui-images.ts";

// The wire shape between the composer's draft images (data URLs) and `fs.upload` for a TUI Session (A3/R14): a named base64
// payload whose returned local path is typed into the terminal.
describe("draftImageFiles", () => {
  it("names accepted image data URLs by position and MIME extension, with the bare base64 data", () => {
    expect(
      draftImageFiles([
        "data:image/png;base64,AAAA",
        "data:image/jpeg;base64,BBBB",
        "data:image/webp;base64,CCCC",
        "data:image/gif;base64,DDDD",
      ]),
    ).toEqual([
      { name: "image-1.png", data: "AAAA" },
      { name: "image-2.jpg", data: "BBBB" },
      { name: "image-3.webp", data: "CCCC" },
      { name: "image-4.gif", data: "DDDD" },
    ]);
  });

  it("skips anything that is not a base64 image data URL (never a broken path)", () => {
    expect(draftImageFiles(["data:text/plain;base64,AAAA", "https://x/y.png", "data:image/png,notbase64", ""])).toEqual([]);
  });
});
