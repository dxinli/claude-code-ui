// The TUI Session's output decoding (DESIGN section 8): the daemon sends a tui: Live Output frame as base64
// (raw PTY bytes are not reliably UTF-8), the web writes the bytes into xterm directly — never through a
// TextDecoder-as-string, which would mangle invalid UTF-8 (C8).
/** base64 of the pane bytes → the bytes, for xterm.write. */
export const decodeTuiOutput = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

/** The pane bytes as a binary string (each char code one byte), for xterm.write. */
export const binaryString = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return s;
};
