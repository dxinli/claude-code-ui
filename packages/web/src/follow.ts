import type { SessionListItem } from "@claude-ui/protocol";

/**
 * Whether a tab follows a listed session in the background (a view, events, unread marker). A closed session, or a restored one that is idle and
 * not live (no CLI runs, nothing new arrives), is not followed: it has no view, and its unread state comes from the list's `lastActivity`.
 */
export function followed(s: Pick<SessionListItem, "state" | "live"> & { mode?: "sdk" | "tui" }): boolean {
  // A TUI Session has no SDK subscribe (its pane attaches to the Attach PTY): following it would ask for a random
  // UUID and the daemon would answer unknown_session, closing the tab (C13).
  if (s.mode === "tui") return false;
  return s.state !== "closed" && (s.live !== false || s.state === "running" || s.state === "needs_input" || s.state === "error");
}
