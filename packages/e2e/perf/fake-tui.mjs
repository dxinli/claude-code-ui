#!/usr/bin/env node
// A fake Claude Code TUI for the Q1/Q2 harness (C11: automated runs never start the real `claude`). It draws a fixed
// 24x80 full-screen frame at FAKE_TUI_FPS (30 by default) with a unique `TICK <n>` on the last row, and echoes every
// stdin chunk immediately as `ECHO:<hex>` so key-to-echo can be measured end to end. Point CLAUDE_UI_CLAUDE_BIN at this
// file; the TUI manager passes the usual --session-id/--settings arguments, which it ignores.
const fps = Number(process.env.FAKE_TUI_FPS ?? "30");
const rows = 24;
const cols = 80;

/** One 24x80 frame, cursor-home + absolute row addresses, so the pane never scrolls. */
function frame(n) {
  let s = "\x1b[H\x1b[0m";
  for (let r = 0; r < rows; r++) {
    s += `\x1b[${r + 1};1H`;
    if (r === rows - 1) {
      const label = `TICK ${n}`;
      s += "\x1b[48;5;236m\x1b[38;5;81m" + label.padEnd(cols, " ") + "\x1b[0m";
    } else if (r === 0) {
      s += "\x1b[38;5;114m" + `FAKE TUI 24x80 ${String(n).padStart(6, "0")}`.padEnd(cols, " ") + "\x1b[0m";
    } else {
      // A little colour and text on every row: the parser does real work, the bytes stay ASCII (easy markers).
      const line = `row ${String(r).padStart(2, "0")} | ${"claude-code-ui terminal-first performance frame ".repeat(2)}`.slice(0, cols);
      s += `\x1b[38;5;${240 + (r % 8)}m` + line.padEnd(cols, " ") + "\x1b[0m";
    }
  }
  return s;
}

let busy = false;
let ticks = 0;
let paused = false;
/** Q2's burst: 8 MiB of full-width lines, emitted in 64 KiB pieces so the stream really drains. */
const BURST_BYTES = 8 * 1024 * 1024;
const BURST_LINE = `${"B".repeat(79)}\n`;
let bursting = false;
function burst(left = BURST_BYTES) {
  if (left <= 0) {
    process.stdout.write("BURST-END\n");
    bursting = false;
    return;
  }
  const text = BURST_LINE.repeat(Math.max(1, Math.ceil(Math.min(left, 64 * 1024) / BURST_LINE.length)));
  const ok = process.stdout.write(text);
  const rest = left - Buffer.byteLength(text);
  if (ok) setImmediate(() => burst(rest));
  else process.stdout.once("drain", () => burst(rest));
}
// The pane/tmux can close while a timer write is in flight: that is the end of this fake TUI, not a crash.
process.stdout.on("error", () => process.exit(0));
/** Write unless the pane is behind: a dropped frame is the same backpressure a real TUI sees. */
function write(text) {
  if (busy) return;
  if (!process.stdout.write(text)) {
    busy = true;
    process.stdout.once("drain", () => (busy = false));
  }
}

// Initial screen before the first tick (the attach snapshot has something to show).
write(frame(0) + "\x1b[2;1HREADY " + process.pid);
process.stdout.write("\n");
process.stdin.resume();
// A TUI reads keys unbuffered: in canonical mode a lone letter waits for Enter, so the echo probe would never fire.
try {
  process.stdin.setRawMode?.(true);
} catch {}
process.stdin.on("data", (chunk) => {
  // Control: CAN (0x18) pauses the 30 fps frame stream, EM (0x19) resumes it — explicit values, so a delayed control
  // can never leave the stream in the opposite state. The harness measures key-to-echo with the redraw paused (Q1) and
  // the 24x80 @ 30 fps load separately (Q2). Never echoed.
  if (chunk.length === 1 && chunk[0] === 0x18) {
    paused = true;
    return;
  }
  if (chunk.length === 1 && chunk[0] === 0x19) {
    paused = false;
    return;
  }
  // BEL (0x07): one 8 MiB burst for the harness's Q2 addition (never echoed).
  if (chunk.length === 1 && chunk[0] === 0x07) {
    if (!bursting) {
      bursting = true;
      burst();
    }
    return;
  }
  // Direct small write, never dropped and not padded by the 30 fps cadence: key-to-echo is the transport budget. A frame
  // already in flight in the stream's buffer delays it by at most a few milliseconds.
  process.stdout.write(`\x1b[${rows};1H\x1b[K\x1b[38;5;220mECHO:${Buffer.from(chunk).toString("hex")}\x1b[0m`);
});
if (fps > 0) {
  const timer = setInterval(() => !paused && write(frame(++ticks)), Math.max(1, Math.round(1000 / fps)));
  timer.unref?.();
}
const stop = () => process.exit(0);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", stop);
