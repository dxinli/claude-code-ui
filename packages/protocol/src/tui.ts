// The TUI Session mode's terminal-id namespace (DESIGN section 4.1, ADR-0006): a TUI Session's Attach PTY is addressed as
// `tui:<sessionId>` in the existing terminal.input / terminal.resize / terminal.close / terminal.output messages, so the shell
// terminal area can route one id namespace without a second set of messages (GH-5, C3/C4).
/** The prefix of a TUI Session's Attach PTY id. */
export const TUI_TERMINAL_PREFIX = "tui:";

/** The Attach PTY id of the TUI Session `sessionId` (the id tui.attach / tui.create return). */
export const tuiTerminalId = (sessionId: string): string => `${TUI_TERMINAL_PREFIX}${sessionId}`;

/** True when `id` is a TUI Session's Attach PTY id (shell terminal ids are UUIDs and never carry the prefix). */
export const isTuiTerminalId = (id: unknown): boolean => typeof id === "string" && id.startsWith(TUI_TERMINAL_PREFIX);

/** The session id of the Attach PTY id `id`, or undefined when `id` is not a TUI terminal id. */
export const tuiSessionOf = (id: unknown): string | undefined => (isTuiTerminalId(id) ? (id as string).slice(TUI_TERMINAL_PREFIX.length) : undefined);
