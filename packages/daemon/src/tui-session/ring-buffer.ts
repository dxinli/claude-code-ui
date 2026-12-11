// The TUI Session's Live Output ring (C7, ADR-0007): raw pane bytes, not UTF-16 strings, because raw PTY bytes are not
// reliably UTF-8 and a string round-trip would mangle them (the terminal.output wire convention carries base64 for `tui:` ids).
// Trimming cuts where no escape sequence or code point can be split: after a newline, at an ESC start, at a UTF-8 start.
import { Buffer } from "node:buffer";

/** The default Live Output ring size (ADR-0007): 1 MiB, configurable per manager. */
export const TUI_RING_BUFFER_BYTES = 1024 * 1024;
/** One merged output frame, before base64 (DESIGN section 8): 255 KiB raw is at most 256 KiB base64 as a JSON string frame. */
export const MAX_TUI_FRAME_BYTES = 256 * 1024;
/** floor(MAX_TUI_FRAME_BYTES * 3 / 4): 3 UTF-8 bytes per base64 char, so a raw frame of this size stays within the wire limit. */
export const MAX_RAW_FRAME_BYTES = Math.floor((MAX_TUI_FRAME_BYTES * 3) / 4);

/** True for a UTF-8 continuation byte (0x80-0xBF): never the first byte of a kept frame. */
const isContinuation = (b: number) => (b & 0xc0) === 0x80;
/** True for a final byte of an escape sequence (0x40-0x7e): a sequence without one is still open. */
const isFinal = (b: number) => b >= 0x40 && b <= 0x7e;

/**
 * The newest `cap` bytes of `buf`, cut at a safe boundary: after the first newline at or after the target, else at the first
 * ESC at or after the target, else at the target; a target inside an escape sequence cuts at that sequence's ESC; a cut that
 * would start with a continuation byte advances to the next code point. Never splits an escape sequence or a code point.
 */
export function safeTrimStart(buf: Buffer, cap: number): Buffer {
  if (buf.length <= cap) return buf;
  const target = buf.length - cap;
  let cut = target;
  const nl = buf.indexOf(0x0a, target);
  if (nl >= 0) cut = nl + 1;
  else {
    const esc = buf.indexOf(0x1b, target);
    if (esc >= 0) cut = esc;
  }
  // The target fell inside an escape sequence (its ESC, found before the target, has no final byte until past it): the cut
  // is that sequence's own ESC byte, never its payload.
  const lastEsc = buf.lastIndexOf(0x1b, target - 1);
  if (lastEsc >= 0 && !buf.subarray(lastEsc + 1, target).some(isFinal)) cut = lastEsc;
  if (cut < buf.length && isContinuation(buf[cut]!)) {
    // The target arithmetic landed mid-code-point: the cut is that code point's lead byte (backward), so the kept bytes start a whole char.
    let lead = cut;
    while (lead > 0 && isContinuation(buf[lead - 1]!)) lead--;
    if (lead > 0) cut = lead;
    else while (cut < buf.length && isContinuation(buf[cut]!)) cut++; // an orphaned continuation: skip past it
  }
  return buf.subarray(cut);
}

/**
 * `buf` in frames of at most `maxRaw` bytes, each cut at the last safe boundary at or before the limit: after a newline, after
 * the final byte of a closed escape sequence, after an ASCII byte outside a sequence, or at the start of an escape sequence or
 * a multi-byte code point. An input with no boundary below the limit is carried in one frame (never split), so the caller can
 * merge frames up to the limit.
 */
export function splitFrames(buf: Buffer, maxRaw: number): Buffer[] {
  const frames: Buffer[] = [];
  let start = 0;
  while (start < buf.length) {
    const limit = Math.min(buf.length, start + maxRaw);
    let inSeq = false;
    let cut = start; // no boundary in the whole range: the frame carries the rest whole
    for (let i = start; i < limit; i++) {
      const b = buf[i]!;
      if (inSeq) {
        if (isFinal(b)) (inSeq = false), (cut = i + 1);
        continue;
      }
      if (b === 0x1b) (inSeq = true), (cut = i);
      else if (isContinuation(b)) continue; // mid-code-point: the cut is not here
      else if (b >= 0xc0) cut = i; // a multi-byte code point starts whole in the next frame
      else cut = i + 1; // ASCII (a newline among them): the frame may end after it
    }
    frames.push(buf.subarray(start, cut > start ? cut : buf.length));
    start = cut > start ? cut : buf.length;
  }
  return frames;
}

/** The Live Output ring (DESIGN section 8): bounded at `cap` bytes (default 1 MiB), replayed on every attach. */
export class TuiRingBuffer {
  private buf: Buffer = Buffer.alloc(0);
  constructor(readonly cap = 1024 * 1024) {}
  /** Appends `chunk`, trimming the overflow at a safe boundary. */
  append(chunk: Buffer) {
    this.buf = this.buf.length ? safeTrimStart(Buffer.concat([this.buf, chunk]), this.cap) : safeTrimStart(chunk, this.cap);
  }
  /** The buffered bytes (empty when nothing was captured yet). */
  snapshot(): Buffer {
    return this.buf;
  }
}
