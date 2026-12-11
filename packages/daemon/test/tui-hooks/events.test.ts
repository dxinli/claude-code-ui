// @module-tag contract
import { describe, expect, it } from "vitest";
import { isExitReason, parseHook, summarizeTool } from "../../src/tui-hooks/events.ts";

// Recorded hook payloads (GH-7 plan §1.8, CLI 2.1.285 / 2.1.345). The parser is the boundary for untrusted JSON: it must
// tolerate missing and extra keys, cap every string, and return undefined for anything that is not a known hook event.

const base = { session_id: "faad1111-2222-3333-4444-555555555555", transcript_path: "/home/u/.claude/projects/x/faad1111-2222-3333-4444-555555555555.jsonl", cwd: "/repo" };

const events = [
  { ...base, hook_event_name: "SessionStart", source: "startup" },
  { ...base, prompt_id: "p1", permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt: "read it" },
  { ...base, prompt_id: "p1", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi", description: "Print hi" }, tool_use_id: "call_00_x" },
  { ...base, prompt_id: "p1", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "touch /tmp/x" }, permission_suggestions: [] },
  { ...base, prompt_id: "p1", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: { stdout: "hi" }, tool_use_id: "call_00_x", duration_ms: 91 },
  { ...base, prompt_id: "p1", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "nope" }, tool_use_id: "call_00_y", error: "boom", is_interrupt: false },
  { ...base, prompt_id: "p1", hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "done" },
  { ...base, prompt_id: "p1", hook_event_name: "SubagentStop", stop_hook_active: false, agent_id: "a1", agent_type: "worker" },
  { ...base, prompt_id: "p1", hook_event_name: "SessionEnd", reason: "other" },
];

describe("parseHook on the recorded payloads", () => {
  it("parses every event kind with its identifying fields", () => {
    for (const raw of events) {
      const ev = parseHook(raw);
      expect(ev, String(raw.hook_event_name)).toBeDefined();
      expect(ev!.kind).toBe(raw.hook_event_name);
      expect(ev!.sessionId).toBe(base.session_id);
      expect(ev!.transcriptPath).toBe(base.transcript_path);
      expect(ev!.cwd).toBe(base.cwd);
    }
    expect(parseHook(events[0]!)!.source).toBe("startup");
    expect(parseHook(events[2]!)!.toolName).toBe("Bash");
    expect(parseHook(events[2]!)!.toolUseId).toBe("call_00_x");
    expect(parseHook(events[2]!)!.promptId).toBe("p1");
    expect(parseHook(events[8]!)!.reason).toBe("other");
  });

  it("tolerates missing and extra fields without throwing", () => {
    expect(parseHook({ hook_event_name: "Stop", future: { a: 1 } })!.kind).toBe("Stop");
    expect(parseHook({ hook_event_name: "PreToolUse", tool_name: 42, tool_input: "nope" })!.toolName).toBeUndefined();
  });

  it("returns undefined for a non-object, a missing or an unknown event name", () => {
    for (const raw of [null, undefined, "x", 7, [], {}, { hook_event_name: "NotAHook" }, { hook_event_name: 1 }]) expect(parseHook(raw)).toBeUndefined();
  });

  it("parses the CLI's PermissionDenied (A6): the tool and its input, never a PostToolUseFailure alias", () => {
    const ev = parseHook({ ...base, hook_event_name: "PermissionDenied", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" }, reason: "user_reject" });
    expect(ev).toMatchObject({ kind: "PermissionDenied", toolName: "Bash", summary: "Bash: rm -rf /tmp/x" });
    // PostToolUseFailure stays its own kind: it is a failed run, not a denial.
    expect(parseHook({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash" })!.kind).toBe("PostToolUseFailure");
  });

  it("caps every string so a huge payload cannot grow the runtime", () => {
    const ev = parseHook({ ...base, hook_event_name: "PreToolUse", tool_name: "T".repeat(10_000), cwd: "/" + "a".repeat(10_000) })!;
    expect(ev.toolName!.length).toBeLessThanOrEqual(512);
    expect(ev.cwd!.length).toBeLessThanOrEqual(512);
  });
});

describe("summarizeTool", () => {
  it("names the tool and its useful input on one line, capped", () => {
    expect(summarizeTool("Bash", { command: "echo hi" })).toBe("Bash: echo hi");
    expect(summarizeTool("Read", { file_path: "/repo/a.ts" })).toBe("Read: /repo/a.ts");
    expect(summarizeTool("Write", { file_path: "/repo/a.ts" })).toBe("Write: /repo/a.ts");
    expect(summarizeTool("Edit", { file_path: "/repo/a.ts" })).toBe("Edit: /repo/a.ts");
    const long = summarizeTool("Bash", { command: "x".repeat(500) });
    expect(long.length).toBeLessThanOrEqual(200);
    expect(summarizeTool("Bash", { command: "a\nb\nc" })).toBe("Bash: a b c");
    expect(summarizeTool("Unknown", { nope: true })).toBe("Unknown");
  });
});

describe("SessionEnd reasons", () => {
  it("only known exit reasons exit; clear, resume, missing and unknown do not (the poll is the safety net)", () => {
    expect(isExitReason("clear")).toBe(false);
    expect(isExitReason("resume")).toBe(false);
    for (const r of ["prompt_input_exit", "logout", "other"]) expect(isExitReason(r)).toBe(true);
    for (const r of [undefined, "future"]) expect(isExitReason(r)).toBe(false);
  });
});
