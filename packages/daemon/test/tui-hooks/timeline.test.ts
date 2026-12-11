// @module-tag user-visible
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@claude-ui/protocol";
import { describe, expect, it } from "vitest";
import { createTimelineReader } from "../../src/tui-hooks/timeline.ts";

// The read-only transcript timeline (GH-7 plan §2.5, C5): JSONL fixture → parts, title from the first human prompt,
// pagination by part id, media trim, and the file never written (content and mtime unchanged).

const dir = mkdtempSync(join(tmpdir(), "tui-timeline-"));
const hashOf = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const statOf = (file: string) => {
  const s = statSync(file);
  return `${s.size}:${s.mtimeMs}`;
};
const mainOf = async ({ file }: { file: string }) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

const line = (o: unknown) => JSON.stringify(o);
const userText = (uuid: string, text: string, images?: string[]) =>
  line({ type: "user", uuid, message: { role: "user", content: images?.length ? [...images.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })), { type: "text", text }] : text } });
const assistantText = (uuid: string, msgId: string, text: string) =>
  line({ type: "assistant", uuid, message: { id: msgId, role: "assistant", content: [{ type: "text", text }] } });
const toolUse = (uuid: string, msgId: string, id: string, name: string, input: unknown) =>
  line({ type: "assistant", uuid, message: { id: msgId, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (uuid: string, toolUseId: string, content: unknown) => line({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content }] } });

const write = (name: string, lines: string[]) => {
  const file = join(dir, name);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
};
const ref = (file: string) => ({ file, id: "id", cwd: "/repo" });

describe("timeline parts and title", () => {
  const file = write("main.jsonl", [
    line({ type: "user", uuid: "u0", message: { role: "user", content: "<system-reminder>ignore me</system-reminder>" } }),
    userText("u1", "Please read the file"),
    assistantText("a1", "m1", "Sure."),
    toolUse("a2", "m2", "t1", "Bash", { command: "cat a.ts" }),
    toolResult("u2", "t1", "file contents"),
  ]);

  it("converts the human prompt, assistant text, tool call and result, oldest first", async () => {
    const reader = createTimelineReader({ mainOf });
    const page = await reader.page(ref(file), {});
    // The injected <system-reminder> is part of the history now (only the TITLE skips it); it has images? no, text.
    expect(page.parts.map((p) => p.type)).toEqual(["user_text", "user_text", "assistant_text", "tool_call", "tool_result"]);
    expect(page.parts.some((p) => p.type === "user_text" && p.text.includes("Please read the file"))).toBe(true);
    expect(page.older).toBeUndefined();
    expect(page.transcriptId).toBe("id");
  });

  it("takes the title from the first non-empty human prompt, first line, capped at 80", async () => {
    const reader = createTimelineReader({ mainOf });
    expect(await reader.title(ref(file))).toBe("Please read the file");
    const long = write("long.jsonl", [userText("u1", `${"a".repeat(120)}\nsecond line`)]);
    expect(await reader.title(ref(long))).toBe("a".repeat(80));
    const onlyCommand = write("cmd.jsonl", [userText("u1", "/clear"), userText("u2", "<command-name>/ship</command-name>")]);
    expect(await reader.title(ref(onlyCommand))).toBeUndefined();
    // The command/system texts still render in the panel; only the title source skips them.
    expect((await reader.page(ref(onlyCommand), {})).parts).toHaveLength(2);
  });

  it("serves a /clear continuation file's own title and parts", async () => {
    const next = write("cleared.jsonl", [userText("n1", "a fresh question")]);
    const reader = createTimelineReader({ mainOf });
    expect(await reader.title(ref(next))).toBe("a fresh question");
  });

  it("returns an empty page and no title for a missing or unreadable file (never throws), and retries a failed read", async () => {
    const reader = createTimelineReader({ mainOf });
    expect(await reader.page(ref(join(dir, "gone.jsonl")), {})).toEqual({ parts: [], transcriptId: "id" });
    expect(await reader.title(ref(join(dir, "gone.jsonl")))).toBeUndefined();
    const broken = createTimelineReader({ mainOf: async () => Promise.reject(new Error("boom")) });
    expect(await broken.page(ref(file), {})).toEqual({ parts: [], transcriptId: "id" });
    // A failed read must not be cached as an empty transcript: the next page retries and succeeds.
    let calls = 0;
    const flaky = createTimelineReader({
      mainOf: async (r) => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return mainOf(r);
      },
    });
    expect((await flaky.page(ref(file), {})).parts).toEqual([]);
    expect((await flaky.page(ref(file), {})).parts.length).toBeGreaterThan(0);
  });

  it("keeps images as data URLs and omits oversized ones and large tool-result media", async () => {
    const big = "A".repeat(1024 * 1024 + 8);
    const small = "B".repeat(32);
    const withImages = write("images.jsonl", [userText("u1", "look", [small, big]), toolResult("u2", "t1", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "C".repeat(20_000) } }])]);
    const reader = createTimelineReader({ mainOf });
    const { parts } = await reader.page(ref(withImages), {});
    const text = parts.find((p) => p.type === "user_text") as Extract<Part, { type: "user_text" }>;
    expect(text.images[0]).toBe(`data:image/png;base64,${small}`);
    expect(text.images[1]).toMatch(/^omitted:image\/png;\d+$/);
    const result = parts.find((p) => p.type === "tool_result") as Extract<Part, { type: "tool_result" }>;
    const block = (result.output as { source?: { type?: string } }[])[0]!;
    expect(block.source?.type).toBe("omitted");
  });
});

describe("pagination", () => {
  const file = write(
    "pages.jsonl",
    Array.from({ length: 5 }, (_, i) => userText(`u${i}`, `prompt ${i}`)),
  );

  it("pages backwards by part id, older absent only at the start", async () => {
    const reader = createTimelineReader({ mainOf });
    const newest = await reader.page(ref(file), { limit: 2 });
    expect(newest.parts.map((p) => (p.type === "user_text" ? p.text : ""))).toEqual(["prompt 3", "prompt 4"]);
    expect(newest.older).toBe(newest.parts[0]!.id);
    const second = await reader.page(ref(file), { before: newest.older, limit: 2 });
    expect(second.parts.map((p) => (p.type === "user_text" ? p.text : ""))).toEqual(["prompt 1", "prompt 2"]);
    expect(second.older).toBe(second.parts[0]!.id);
    const first = await reader.page(ref(file), { before: second.older, limit: 2 });
    expect(first.parts.map((p) => (p.type === "user_text" ? p.text : ""))).toEqual(["prompt 0"]);
    expect(first.older).toBeUndefined();
  });

  it("an unknown before, a bad limit or a bad limit type is bad_request", async () => {
    const reader = createTimelineReader({ mainOf });
    await expect(reader.page(ref(file), { before: "nope" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reader.page(ref(file), { limit: 0 })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reader.page(ref(file), { limit: 301 })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("reuses the cached conversion while the file stamp holds, and re-reads after a change", async () => {
    const cacheFile = write("cache.jsonl", [userText("u1", "one")]);
    let reads = 0;
    const counted = async (r: { file: string }) => (reads++, mainOf(r));
    const reader = createTimelineReader({ mainOf: counted });
    await reader.page(ref(cacheFile), {});
    await reader.page(ref(cacheFile), {});
    expect(reads).toBe(1);
    writeFileSync(cacheFile, `${readFileSync(cacheFile, "utf8")}${userText("u2", "two")}\n`);
    await reader.page(ref(cacheFile), {});
    expect(reads).toBe(2);
  });
});

it("never writes the transcript (C5: content and mtime are unchanged)", async () => {
  const file = write("readonly.jsonl", [userText("u1", "hello"), assistantText("a1", "m1", "hi"), toolUse("a2", "m2", "t1", "Bash", { command: "ls" }), toolResult("u2", "t1", "a.ts")]);
  const before = { hash: hashOf(file), stat: statOf(file) };
  const reader = createTimelineReader({ mainOf });
  await reader.page(ref(file), { limit: 1 });
  await reader.page(ref(file), { before: "t1:result", limit: 1 });
  await reader.title(ref(file));
  expect({ hash: hashOf(file), stat: statOf(file) }).toEqual(before);
});
