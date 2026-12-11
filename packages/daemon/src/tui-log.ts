// Structured log lines for the TUI path (Q8, A5): `tui event=<name> session=<id> state=<...> key=value...`. One shape so an
// incident can be reconstructed with grep/awk (`event=state`, `event=attach`, `event=hook.rejected`) and aggregated per
// session. Fields are explicit: no caller passes a token, hook body, transcript or typed input into it (A5's log scan), and
// a value with whitespace is JSON-quoted so the line stays one record.
export type TuiLogValue = string | number | boolean | undefined;
export type TuiLogFields = Record<string, TuiLogValue>;

/** A bare token if it cannot break the `key=value` shape, else a JSON string (quotes/escapes the value). */
const valueText = (v: Exclude<TuiLogValue, undefined>): string =>
  typeof v === "string" ? (/^[A-Za-z0-9@%+:._/-]+$/.test(v) ? v : JSON.stringify(v)) : String(v);

export function formatTuiLog(event: string, fields: TuiLogFields = {}): string {
  const parts = ["tui", `event=${valueText(event)}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) parts.push(`${key}=${valueText(value)}`);
  }
  return parts.join(" ");
}

/** One structured line at info level. */
export function tuiLog(event: string, fields: TuiLogFields = {}, sink: (line: string) => void = (line) => console.log(line)): void {
  sink(formatTuiLog(event, fields));
}

/** One structured line at warn level (a degraded/rejected/failed path; same redaction rules). */
export function tuiWarn(event: string, fields: TuiLogFields = {}, sink: (line: string) => void = (line) => console.warn(line)): void {
  sink(formatTuiLog(event, fields));
}
