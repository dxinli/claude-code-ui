// The one shell quoting helper for every tmux/shell argument (DESIGN §7, C9): every value the daemon interpolates into a
// command goes through it; commands are built as argv arrays, so this only quotes values that end up inside a shell string
// (the tmux start command, `exec cat > <fifo>`). Single quotes: nothing inside them is special, so `$`, backticks, newlines
// and backslashes stay literal; an apostrophe is closed, escaped and reopened (`'` → `'\''`).
export function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
