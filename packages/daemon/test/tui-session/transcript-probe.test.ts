// @module-tag user-visible
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectFolder } from "../../src/claude-catalogue.ts";
import { createTranscriptProbe, newestFor, resumeTarget } from "../../src/tui-session/transcript-probe.ts";

// Transcript reality for the resume target (plan Q5): the newest transcript of a cwd, which live CLI holds it, and
// what a restart resumes. A restart that picks a sibling conversation or an id without a file is a lost conversation.

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const C = "cccccccc-1111-2222-3333-444444444444";
const D = "dddddddd-1111-2222-3333-444444444444";
const CWD = "/work/repo";

/** A projects dir with one cwd folder holding the named transcripts at the given mtimes (epoch ms). */
const projects = (files: [string, number, number?][]) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-projects-"));
  const folder = join(dir, projectFolder(CWD));
  mkdirSync(folder, { recursive: true });
  for (const [id, mtimeMs, size] of files) {
    const file = join(folder, `${id}.jsonl`);
    writeFileSync(file, "x".repeat(size ?? 1));
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  }
  return dir;
};

describe("newestFor", () => {
  it("picks the newest transcript by mtime; a tie goes to the larger file, then the larger name", async () => {
    const dir = projects([[A, 1000], [B, 2000], [C, 1000, 5]]);
    expect(await newestFor(dir, CWD)).toBe(B);
    expect(await newestFor(projects([[A, 1000], [C, 1000, 5]]), CWD)).toBe(C); // same mtime: larger size
    expect(await newestFor(projects([[A, 1000, 5], [B, 1000, 5]]), CWD)).toBe(B); // same size: the larger name
  });

  it("a /clear's new file wins a same-instant tie (equal mtime) by its creation time, so restart resumes the new conversation", async () => {
    const dir = projects([]);
    const folder = join(dir, projectFolder(CWD));
    mkdirSync(folder, { recursive: true });
    // The old conversation's last write and the new file's creation in the same instant (observed on the real CLI in M1).
    writeFileSync(join(folder, `${A}.jsonl`), "x".repeat(500));
    await new Promise((r) => setTimeout(r, 5));
    writeFileSync(join(folder, `${B}.jsonl`), "y");
    const seen = statSync(join(folder, `${A}.jsonl`));
    utimesSync(join(folder, `${B}.jsonl`), seen.atimeMs / 1000, seen.mtimeMs / 1000); // equal mtime, created later
    expect(statSync(join(folder, `${B}.jsonl`)).mtimeMs).toBe(seen.mtimeMs);
    expect(await newestFor(dir, CWD)).toBe(B);
  });

  it("ignores files that are not <uuid>.jsonl and a missing folder is undefined", async () => {
    const dir = projects([[A, 2000]]);
    writeFileSync(join(dir, projectFolder(CWD), "notes.txt"), "x");
    writeFileSync(join(dir, projectFolder(CWD), "agent-1.jsonl"), "x");
    expect(await newestFor(dir, CWD)).toBe(A);
    expect(await newestFor(dir, "/elsewhere")).toBeUndefined();
  });

  it("the floor excludes a transcript older than it; none at or after it is undefined", async () => {
    const dir = projects([[A, 1000], [B, 2000]]);
    expect(await newestFor(dir, CWD, { floorMs: 1500 })).toBe(B);
    expect(await newestFor(dir, CWD, { floorMs: 2500 })).toBeUndefined();
  });

  it("never writes the folder (C5: only a transcript changes none of its files)", async () => {
    const dir = projects([[A, 1000]]);
    const file = join(dir, projectFolder(CWD), `${A}.jsonl`);
    const before = statSync(file);
    await newestFor(dir, CWD);
    const after = statSync(file);
    expect([after.mtimeMs, after.size, after.ino]).toEqual([before.mtimeMs, before.size, before.ino]);
  });
});

describe("resumeTarget (the restart's Claude Session ID)", () => {
  /** The session was created at CREATED; the floor is CREATED - 60 s. */
  const CREATED = 1_000_000;
  const base = { cwd: CWD, createdAt: CREATED };
  it("resumes the newest transcript within the floor — even when no CLI is alive (the /clear restart)", async () => {
    // /clear wrote B after A; the user then /exit-ed, so nothing is held at restart. The newest (B) must win.
    const dir = projects([[A, 990_000], [B, 1_010_000]]);
    expect(await resumeTarget({ ...base, projectsDir: dir, stored: A, fresh: false })).toEqual({ claudeSessionId: B, resumed: true, reason: "newest" });
  });

  it("falls back to the stored id, only when its transcript file exists, when nothing is within the floor", async () => {
    // Both transcripts predate the session (a sibling conversation in the same folder): never picked.
    const dir = projects([[C, 500_000], [A, 900_000]]);
    expect(await resumeTarget({ ...base, projectsDir: dir, stored: A, fresh: false })).toEqual({ claudeSessionId: A, resumed: true, reason: "stored" });
  });

  it("a stored id with no transcript is not resumed: a fresh id instead (never --resume <unknown>)", async () => {
    const dir = projects([[B, 500_000]]);
    const r = await resumeTarget({ ...base, projectsDir: dir, stored: A, fresh: false });
    expect(r).toMatchObject({ resumed: false, reason: "no-file" });
    expect(r.claudeSessionId).not.toBe(A);
  });

  it("fresh always gets a new id", async () => {
    const dir = projects([[A, 1_020_000]]);
    const r = await resumeTarget({ ...base, projectsDir: dir, stored: A, fresh: true, newId: () => D });
    expect(r).toEqual({ claudeSessionId: D, resumed: false, reason: "fresh" });
  });
});

/** A sessions dir with `<pid>.json` entries: the CLI's live holder files (cliHolders' source). `entrypoint: "sdk-ts"` is an
 *  SDK-spawned CLI, never the TUI pane's. */
const claudeDirWith = (entries: { pid: number; sessionId: string; entrypoint?: string }[]) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-claude-"));
  mkdirSync(join(dir, "sessions"), { recursive: true });
  for (const e of entries) writeFileSync(join(dir, "sessions", `${e.pid}.json`), JSON.stringify(e));
  return dir;
};

describe("the probe's heldBy (drift detection)", () => {
  it("a live process holding the session is held; a dead pid's file is not", async () => {
    const probe = createTranscriptProbe({ projectsDir: projects([]), claudeDir: claudeDirWith([{ pid: process.pid, sessionId: A }, { pid: 999999, sessionId: B }]) });
    expect(await probe.heldBy(CWD, A)).toBe(true);
    expect(await probe.heldBy(CWD, B)).toBe(false);
  });

  it("newestHeldFor picks the newest transcript a live CLI holds (a sibling's newer file is skipped)", async () => {
    const dir = projects([[A, 1000], [B, 2000], [C, 3000]]);
    // B and C are newer, but only A is held by a live CLI: the pane is in A.
    const probe = createTranscriptProbe({ projectsDir: dir, claudeDir: claudeDirWith([{ pid: process.pid, sessionId: A }, { pid: 999999, sessionId: C }]) });
    expect(await probe.newestHeldFor(CWD)).toBe(A);
    expect(await createTranscriptProbe({ projectsDir: dir, claudeDir: claudeDirWith([]) }).newestHeldFor(CWD)).toBeUndefined();
  });

  it("newestFor is the probe's folder read", async () => {
    const probe = createTranscriptProbe({ projectsDir: projects([[A, 1000], [B, 2000]]), claudeDir: claudeDirWith([]) });
    expect(await probe.newestFor(CWD)).toBe(B);
  });
});

describe("SDK-spawned CLIs are not the TUI pane's (M1 review #3)", () => {
  it("heldBy ignores an SDK holder; newestHeldFor skips an SDK-held newer transcript", async () => {
    // B is newer and an SDK session holds it; A is the older transcript the TUI CLI holds. The pane is in A.
    const dir = projects([[A, 1_000_000], [B, 1_100_000]]);
    const claudeDir = claudeDirWith([
      { pid: process.ppid, sessionId: A, entrypoint: "cli" },
      { pid: process.pid, sessionId: B, entrypoint: "sdk-ts" },
    ]);
    const probe = createTranscriptProbe({ projectsDir: dir, claudeDir });
    expect(await probe.heldBy(CWD, B)).toBe(false); // an SDK CLI is not this pane
    expect(await probe.heldBy(CWD, A)).toBe(true);
    expect(await probe.newestHeldFor(CWD)).toBe(A);
    // Any holder (restart: not our target) still sees the SDK one.
    expect(await probe.heldByAny(CWD, B)).toBe(true);
  });

  it("resumeTarget skips a transcript another live CLI (an SDK sibling) holds", async () => {
    const dir = projects([[A, 1_000_000], [B, 1_100_000]]);
    const r = await resumeTarget({ cwd: CWD, createdAt: 900_000, projectsDir: dir, stored: A, fresh: false, held: async (id) => id === B });
    expect(r).toEqual({ claudeSessionId: A, resumed: true, reason: "newest" });
  });
});
