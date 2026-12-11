// @module-tag user-visible
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRegistry, metaOf, parseRegistry, type TuiMeta } from "../../src/tui-session/registry.ts";

// The registry file (<stateDir>/tui-sessions.json, 0600): the rows that survive a daemon restart. A lost or corrupt
// file must never lose a live session (reconcile re-adopts it), a newer daemon's file is left untouched, and every
// save replaces the file atomically.

const ID = "11111111-2222-3333-4444-555555555555";
const CLAUDE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER = "99999999-8888-7777-6666-555555555555";

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, claudeSessionId: CLAUDE, name: "demo", cwd: "/repo", createdAt: 1_000, state: "running", ...o });

const dir = () => mkdtempSync(join(tmpdir(), "tui-registry-"));

describe("parseRegistry (version, normalise, drop-invalid)", () => {
  it("a missing or empty file is an empty registry", () => {
    expect(parseRegistry(undefined)).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry(null)).toEqual({ version: 1, sessions: [] });
  });

  it("keeps valid rows, drops an invalid one whole, ignores unknown fields, and stores no runtime fields", () => {
    const raw = {
      version: 1,
      sessions: [
        { ...meta({ exitedAt: 5, state: "exited", exitCode: 3 }), future: true, tmuxName: "ccui_x", attached: true },
        { ...meta({ sessionId: "not-a-uuid", name: "bad" }) },
        { ...meta({ claudeSessionId: "nope" }) },
        { ...meta(), cwd: 42 },
        { ...meta(), state: "idle" },
        { ...meta(), createdAt: "1" },
        { sessionId: OTHER, claudeSessionId: OTHER, name: "two", cwd: "/two", createdAt: 2, state: "running", exitCode: 7, exitedAt: 8 },
      ],
    };
    expect(parseRegistry(raw)).toEqual({
      version: 1,
      sessions: [meta({ exitedAt: 5, state: "exited", exitCode: 3 }), meta({ sessionId: OTHER, claudeSessionId: OTHER, name: "two", cwd: "/two", createdAt: 2, state: "running" })],
    });
  });

  it("a version other than 1 ignores every row; a missing version is M1's own shape and keeps them (M1 review #9)", () => {
    expect(parseRegistry({ version: 2, sessions: [meta()] })).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry({ version: 0, sessions: [meta()] })).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry({ sessions: [meta()] })).toEqual({ version: 1, sessions: [meta()] });
  });

  it("keeps a valid M2 hookToken and drops an invalid one while keeping the row (version stays 1)", () => {
    const token = "a".repeat(64);
    expect(parseRegistry({ version: 1, sessions: [meta({ hookToken: token })] })).toEqual({ version: 1, sessions: [meta({ hookToken: token })] });
    for (const bad of ["A".repeat(64), "a".repeat(63), "g".repeat(64), 42, null]) {
      expect(parseRegistry({ version: 1, sessions: [{ ...meta(), hookToken: bad }] })).toEqual({ version: 1, sessions: [meta()] });
    }
  });
});

describe("the M3 user-title flag", () => {
  it("round-trips userTitle: true and drops any other value while keeping the row", () => {
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), userTitle: true }] })).toEqual({ version: 1, sessions: [meta({ userTitle: true })] });
    expect(metaOf({ ...meta(), userTitle: true })).toEqual(meta({ userTitle: true }));
    for (const bad of [false, 1, "true", null]) {
      expect(parseRegistry({ version: 1, sessions: [{ ...meta(), userTitle: bad }] })).toEqual({ version: 1, sessions: [meta()] });
    }
  });
});

describe("the registry file", () => {
  it("saves 0600, round-trips, and leaves no temp file", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const reg = createRegistry({ file });
    reg.change((rows) => (rows.sessions = [meta()]));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, sessions: [meta()] });
    expect(readdirSync(d).filter((n) => n.includes(".tmp"))).toEqual([]);
    expect(createRegistry({ file }).get()).toEqual({ version: 1, sessions: [meta()] });
  });

  it("chmods a copied world-readable file to 0600 on the first read", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessions: [meta()] }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const reg = createRegistry({ file });
    expect(reg.get().sessions).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a corrupt file is renamed aside and the registry starts empty", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, "{ this is not json", { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get()).toEqual({ version: 1, sessions: [] });
    const kept = readdirSync(d).filter((n) => n.startsWith("tui-sessions.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(d, kept[0]!), "utf8")).toBe("{ this is not json");
  });

  it("a file without a version is read as M1's own (rows kept, not renamed aside)", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, JSON.stringify({ sessions: [meta()] }), { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get().sessions).toEqual([meta()]);
    expect(readdirSync(d)).toEqual(["tui-sessions.json"]);
  });

  it("a newer daemon's file is renamed aside and never overwritten", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const newer = JSON.stringify({ version: 2, sessions: [{ ...meta(), token: "secret" }] });
    writeFileSync(file, newer, { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get()).toEqual({ version: 1, sessions: [] });
    expect(readdirSync(d)).toContain("tui-sessions.json.v2.bak");
    expect(readFileSync(join(d, "tui-sessions.json.v2.bak"), "utf8")).toBe(newer);
  });

  it("change() applies to the file's latest content (another writer's rows survive)", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const a = createRegistry({ file });
    a.change((rows) => (rows.sessions = [meta()]));
    // A second reader/writer sees the first row and appends its own.
    const b = createRegistry({ file });
    b.change((rows) => rows.sessions.push(meta({ sessionId: OTHER })));
    expect(createRegistry({ file }).get().sessions.map((s) => s.sessionId)).toEqual([ID, OTHER]);
  });

  it("an in-memory registry (no file) keeps the rows", () => {
    const reg = createRegistry({});
    reg.change((rows) => (rows.sessions = [meta()]));
    expect(reg.get().sessions).toEqual([meta()]);
    expect(existsSync(join(tmpdir(), "tui-sessions.json"))).toBe(false);
  });
});

describe("metaOf", () => {
  it("persists only the six fields plus the tombstone's code and time", () => {
    const record = {
      sessionId: ID,
      claudeSessionId: CLAUDE,
      name: "demo",
      cwd: "/repo",
      createdAt: 1_000,
      state: "exited" as const,
      runtime: {},
      exitCode: 2,
      exitedAt: 9_000,
    };
    // Runtime-only fields (runtime, listeners, poll) never reach the file.
    expect(metaOf(record)).toEqual(meta({ state: "exited", exitCode: 2, exitedAt: 9_000 }));
    const running = { ...record, state: "running" as const, exitCode: undefined, exitedAt: undefined };
    expect(metaOf(running)).toEqual(meta());
  });

  it("round-trips the hookToken and refuses an invalid one", () => {
    const token = "b".repeat(64);
    expect(metaOf({ ...meta(), hookToken: token })).toEqual(meta({ hookToken: token }));
    expect(metaOf({ ...meta(), hookToken: "nope" })).toEqual(meta());
  });
});
