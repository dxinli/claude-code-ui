// Copied from the React source (the types live in a .tsx; never import a .tsx). Owner may extend, never remove.
import type { PermissionMode, Effort, Engine } from "@claude-ui/protocol";

export type StartOptions = { model: string; mode: PermissionMode; effort: Effort; draft?: string; engine?: Engine; /** OpenCode: the agent the session starts as. */ agent?: string; /** M0: "tui" = the tmux-hosted TUI Session (default), "sdk" = the upstream SDK session. */ sessionMode?: "sdk" | "tui" };
export type FirstMessage = { text: string; images: string[] } | { command: string };
