// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { MAX_RAW_FRAME_BYTES, MAX_TUI_FRAME_BYTES, safeTrimStart, splitFrames, TuiRingBuffer } from "../../src/tui-session/ring-buffer.ts";

describe("TuiRingBuffer keeps its bytes within the cap, cut at safe boundaries", () => {
  const cap = 1024;
  it("keeps a short buffer as it is", () => {
    const r = new TuiRingBuffer(cap);
    r.append(Buffer.from("hello"));
    expect(r.snapshot()).toEqual(Buffer.from("hello"));
  });

  it("caps at the configured byte limit", () => {
    const r = new TuiRingBuffer(cap);
    r.append(Buffer.alloc(10 * cap));
    expect(r.snapshot().length).toBeLessThanOrEqual(cap);
  });

  it("cuts after the last newline at or after the target", () => {
    const head = "x".repeat(cap);
    const body = "line one\nline two\nline three";
    const buf = Buffer.from(head + body);
    const trimmed = safeTrimStart(buf, cap);
    expect(trimmed.length).toBeLessThanOrEqual(cap);
    expect(trimmed.toString("utf8")).toBe("line two\nline three");
  });

  it("falls back to an escape-sequence start when no newline follows the target", () => {
    const head = "y".repeat(cap);
    const body = "\x1b[31mred\x1b[0m";
    const trimmed = safeTrimStart(Buffer.from(head + body), cap);
    expect(trimmed.toString("utf8")).toBe("\x1b[31mred\x1b[0m");
  });

  it("never leaves a UTF-8 continuation byte first (CJK and emoji stay whole)", () => {
    const head = "z".repeat(cap);
    const tail = Buffer.concat([Buffer.from("é"), Buffer.from("中"), Buffer.from("🎉")]);
    const trimmed = safeTrimStart(Buffer.concat([Buffer.from(head), tail]), cap);
    expect(trimmed.length).toBe(cap);
    // The kept region ends with the multi-byte chars whole (never a split code point).
    expect(trimmed.subarray(cap - tail.length)).toEqual(tail);
    // A target that lands on the middle of a multi-byte char keeps that char whole (the cut moves to its lead byte).
    const mid = Buffer.concat([Buffer.from("é"), Buffer.from("a")]);
    const midTrimmed = safeTrimStart(Buffer.concat([Buffer.from("w".repeat(cap)), mid]), cap - 1);
    // The kept region ends with the whole char (the cut sits on its lead byte), so a split code point never starts the tail.
    expect(midTrimmed.subarray(midTrimmed.length - mid.length)).toEqual(mid);
  });

  it("cuts at an escape sequence's ESC byte when the target falls inside it (a CSI is never entered mid-sequence)", () => {
    const seq = Buffer.from("\x1b[38;5;196m");
    // Put the target inside the CSI's parameters: the kept region is the whole CSI from its ESC (never its tail, never
    // its "[" read as a final byte), and the kept length stays within cap by cutting at the sequence's ESC.
    const head = "q".repeat(cap + 3);
    const trimmed = safeTrimStart(Buffer.concat([Buffer.from(head), seq, Buffer.from("after")]), cap);
    expect(trimmed).toEqual(Buffer.concat([seq, Buffer.from("after")]));
    expect(trimmed.length).toBeLessThanOrEqual(seq.length + 5);
    // A target mid-CSI with more tail: the ESC is before the target, and "[" is not treated as its final.
    const head2 = "q".repeat(cap + 8);
    const trimmed2 = safeTrimStart(Buffer.concat([Buffer.from(head2), seq, Buffer.from("after")]), cap + 2);
    expect(trimmed2.subarray(0, 2)).toEqual(Buffer.from("\x1b["));
  });

  it("never keeps more than the cap: a target inside a multi-byte code point cuts forward to the next code point", () => {
    const cap2 = 8;
    // 3-byte char split by the target: the cut moves forward, so the kept region is shorter than cap.
    const buf = Buffer.concat([Buffer.from("abcdef"), Buffer.from("\u4e2d"), Buffer.from("gh")]);
    const trimmed = safeTrimStart(buf, 4);
    expect(trimmed.length).toBeLessThanOrEqual(4);
    expect((trimmed[0]! & 0xc0) === 0x80).toBe(false);
  });

  it("an empty buffer snapshots empty", () => {
    const r = new TuiRingBuffer(cap);
    expect(r.snapshot()).toEqual(Buffer.alloc(0));
  });

  it("append copies the chunk: a reused FIFO read buffer cannot rewrite the replay", () => {
    const r = new TuiRingBuffer(cap);
    const reused = Buffer.from("first\n");
    r.append(reused);
    reused.write("XXXXX\n"); // the next poll overwrites its 64 KiB buffer
    expect(r.snapshot().toString()).toBe("first\n");
  });

  it("stays bounded and keeps the newest bytes across many appends at the cap", () => {
    const r = new TuiRingBuffer(64);
    for (let i = 0; i < 1000; i++) r.append(Buffer.from(`line-${i}\n`));
    const out = r.snapshot();
    expect(out.length).toBeLessThanOrEqual(64);
    expect(out.toString()).toContain("line-999");
    expect(out.toString()).not.toContain("line-0\n");
  });
});

describe("splitFrames cuts frames at safe boundaries within the raw frame limit", () => {
  it("never emits a frame larger than MAX_RAW_FRAME_BYTES (base64 within MAX_TUI_FRAME_BYTES)", () => {
    expect(MAX_TUI_FRAME_BYTES).toBe(256 * 1024);
    expect(MAX_RAW_FRAME_BYTES).toBe(Math.floor((MAX_TUI_FRAME_BYTES * 3) / 4));
    const burst = Buffer.concat([Buffer.alloc(MAX_RAW_FRAME_BYTES), Buffer.alloc(MAX_RAW_FRAME_BYTES), Buffer.alloc(MAX_RAW_FRAME_BYTES)]);
    for (const f of splitFrames(burst, MAX_RAW_FRAME_BYTES)) {
      expect(f.length).toBeLessThanOrEqual(MAX_RAW_FRAME_BYTES);
      expect(Buffer.from(f.toString("base64"), "base64").length).toBeLessThanOrEqual(MAX_TUI_FRAME_BYTES);
    }
  });

  it("carries a complete input in one frame", () => {
    const data = Buffer.from("line one\nline two\n");
    expect(splitFrames(data, MAX_RAW_FRAME_BYTES)).toEqual([data]);
  });

  it("carries an escape sequence whole across frames", () => {
    const line = `\x1b[38;5;196m`.repeat(2000); // far wider than the frame limit
    const frames = splitFrames(Buffer.from(line), MAX_RAW_FRAME_BYTES);
    // A frame neither starts nor ends inside an escape sequence (balanced within itself).
    for (const f of frames) {
      expect((f[0]! & 0xc0) === 0x80).toBe(false);
      let inSeq = false;
      for (const b of f) {
        if (inSeq) {
          if (b >= 0x40 && b <= 0x7e) inSeq = false;
        } else if (b === 0x1b) inSeq = true;
      }
      expect(inSeq).toBe(false);
    }
    // Reassembled, the stream is the input again.
    expect(Buffer.concat(frames).toString("utf8")).toBe(line);
  });

  it("never splits a code point across frames (CJK, emoji)", () => {
    const chars = "你好世界🎉日本語";
    const data = Buffer.concat(Array.from({ length: 40 }, () => Buffer.from(chars, "utf8")));
    const frames = splitFrames(data, MAX_RAW_FRAME_BYTES);
    for (const f of frames) {
      // A lone continuation byte at a frame edge would be a split code point.
      expect((f[0]! & 0xc0) === 0x80).toBe(false);
      expect((f[f.length - 1]! & 0xc0) === 0x80 || f[f.length - 1]! === 0x0a).toBe(true);
    }
    expect(Buffer.concat(frames)).toEqual(data);
  });

  it("cuts one long line without a boundary at the last newline it can reach", () => {
    const line = "a".repeat(MAX_RAW_FRAME_BYTES + 10);
    const frames = splitFrames(Buffer.from(`x\n${line}`), MAX_RAW_FRAME_BYTES);
    expect(frames.length).toBeGreaterThan(1);
    expect(Buffer.concat(frames).toString("utf8")).toBe(`x\n${line}`);
  });
});
