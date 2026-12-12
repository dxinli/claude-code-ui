// The hook payload boundary (GH-7 plan §2.3, §1.8): untrusted JSON from the loopback endpoint, parsed into the small,
// string-capped shape the state reducer and the permission card use. It never throws: a non-object, a missing or an
// unknown `hook_event_name` is undefined (the endpoint still answers 200). No field is required; versions differ.
export type HookEventKind =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PermissionDenied"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Stop"
  | "SubagentStop"
  | "SessionEnd"
  | "Notification";

const KINDS = new Set<string>(["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure", "Stop", "SubagentStop", "SessionEnd", "Notification"]);

/** The longest field kept: paths, ids and tool names are far shorter; a hostile payload must not grow the daemon's heap. */
export const HOOK_FIELD_MAX = 512;
/** The permission card's summary cap (one line). */
export const HOOK_SUMMARY_MAX = 200;

export type TuiHookEvent = {
  kind: HookEventKind;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  toolName?: string;
  toolUseId?: string;
  promptId?: string;
  /** SessionStart: startup | resume | clear | compact | fork (unknown new values pass through). */
  source?: string;
  /** SessionEnd: clear | resume | logout | prompt_input_exit | other. */
  reason?: string;
  /** One-line activity for a tool event ("Bash: echo hi"). */
  summary?: string;
  /** Notification: `idle_prompt` (the CLI finished and waits for input), `permission_prompt`, an unknown value. */
  notificationType?: string;
  /** The raw PermissionRequest tool_input (already visible in the TUI). */
  toolInput?: unknown;
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? (v.length > HOOK_FIELD_MAX ? v.slice(0, HOOK_FIELD_MAX) : v) : undefined);

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The useful input fields per tool, in order: the first string wins. Keeps the card readable without the whole JSON. */
const INPUT_FIELDS: Record<string, string[]> = {
  Bash: ["command", "description"],
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Glob: ["pattern", "path"],
  Grep: ["pattern", "path"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  Agent: ["description", "subagent_type"],
  Task: ["description", "subagent_type"],
  Skill: ["skill"],
};

/** One line naming the tool and its most useful input, capped at HOOK_SUMMARY_MAX (no newlines). */
export function summarizeTool(tool: string, input: unknown): string {
  const fields = INPUT_FIELDS[tool] ?? [];
  const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  let detail: string | undefined;
  for (const field of fields) {
    const v = obj?.[field];
    if (typeof v === "string" && v.trim()) {
      detail = v;
      break;
    }
  }
  const text = oneLine(`${tool}${detail ? `: ${detail}` : ""}`);
  return text.length > HOOK_SUMMARY_MAX ? text.slice(0, HOOK_SUMMARY_MAX) : text;
}

/** A SessionEnd reason that means the pane is over: clear/resume continue the conversation in a new session. */
/** The known reasons that end the pane. `clear`/`resume` continue the conversation; a missing or future reason is not an
 *  exit (a real exit still reaches the manager through the 500 ms pane_dead poll, the safety net). */
const EXIT_REASONS = new Set(["prompt_input_exit", "logout", "other"]);
export const isExitReason = (reason: string | undefined): boolean => reason !== undefined && EXIT_REASONS.has(reason);

/** The parsed event, or undefined when `raw` is not a known hook payload. Never throws. */
export function parseHook(raw: unknown): TuiHookEvent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const kind = r.hook_event_name;
  if (typeof kind !== "string" || !KINDS.has(kind)) return undefined;
  const event: TuiHookEvent = { kind: kind as HookEventKind };
  const sessionId = str(r.session_id);
  const transcriptPath = str(r.transcript_path);
  const cwd = str(r.cwd);
  const toolName = str(r.tool_name);
  const toolUseId = str(r.tool_use_id);
  const promptId = str(r.prompt_id);
  const source = str(r.source);
  const reason = str(r.reason);
  if (sessionId !== undefined) event.sessionId = sessionId;
  if (transcriptPath !== undefined) event.transcriptPath = transcriptPath;
  if (cwd !== undefined) event.cwd = cwd;
  if (toolName !== undefined) event.toolName = toolName;
  if (toolUseId !== undefined) event.toolUseId = toolUseId;
  if (promptId !== undefined) event.promptId = promptId;
  if (source !== undefined) event.source = source;
  if (reason !== undefined) event.reason = reason;
  // The Notification hook carries `notification_type` (idle_prompt, permission_prompt, …); an older CLI only has `message`.
  const notificationType = str(r.notification_type);
  if (notificationType !== undefined) event.notificationType = notificationType;
  if (toolName !== undefined) event.summary = summarizeTool(toolName, r.tool_input);
  if (kind === "PermissionRequest" && r.tool_input !== undefined) event.toolInput = r.tool_input;
  return event;
}
