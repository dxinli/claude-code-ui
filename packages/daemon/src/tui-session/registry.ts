// The TUI Session registry (DESIGN section 5, ADR-0002): the rows that survive a daemon restart, in
// `<stateDir>/tui-sessions.json` (0600, temp file + rename through createJsonFile, one atomic file per save).
// Semantics:
// - 0600 on creation and on every read of a copied file (chmod once, like loadToken).
// - Single writer: only this daemon's manager. Two daemons must use one stateDir each (the tmux socket is per stateDir);
//   two daemons sharing one stateDir are a documented limit (no lock; json-file's last write wins).
// - No settings token until M2 (hooks), then an optional `hookToken`: the per-session loopback credential, 64 lowercase hex
//   characters (0600 here and in the settings file). REGISTRY_VERSION stays 1: the field is additive, an older daemon drops
//   unknown fields and its rows still load; hooks then fail and the sidebars degrade (acceptable on downgrade).
import { chmodSync, readFileSync, renameSync, statSync } from "node:fs";
import { UUID } from "../claude-catalogue.ts";
import { createJsonFile } from "../json-file.ts";

export type TuiSessionState = "running" | "exited";

/** The per-session hook credential shape (GH-7 plan §2.1): 32 random bytes as lowercase hex. */
const HOOK_TOKEN = /^[0-9a-f]{64}$/;

/** One persisted row (DESIGN section 5's metadata): the tmux name is derived (`ccui_<sessionId>`), never stored twice. */
export type TuiMeta = {
  sessionId: string;
  /** The reconciled Claude Session ID (transcript reality, Q5), the `--resume` target of a restart. */
  claudeSessionId: string;
  name: string;
  cwd: string;
  /** Epoch ms; the anchor of the transcript probe's floor and of the 7-day prune. */
  createdAt: number;
  state: TuiSessionState;
  /** Set when state is "exited" and known (the dead pane's status; unknown for a crash-killed server). */
  exitCode?: number;
  /** Epoch ms, set when state is "exited", cleared on restart. Not part of the prune measure (createdAt is). */
  exitedAt?: number;
  /** M2: the loopback hook endpoint's per-session token; absent on a row created before hooks (reconcile fills it). */
  hookToken?: string;
  /** M3: the user renamed this session; the name wins over a Transcript-derived title (adoption never overrides it). */
  userTitle?: true;
};

export type TuiRegistryData = { version: 1; sessions: TuiMeta[] };

export const REGISTRY_VERSION = 1;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One raw row as a valid TuiMeta, or undefined when any field is wrong (the row is dropped whole). */
const normalise = (raw: unknown): TuiMeta | undefined => {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || !UUID.test(r.sessionId)) return undefined;
  if (typeof r.claudeSessionId !== "string" || !UUID.test(r.claudeSessionId)) return undefined;
  if (typeof r.name !== "string" || typeof r.cwd !== "string") return undefined;
  if (!isNum(r.createdAt)) return undefined;
  if (r.state !== "running" && r.state !== "exited") return undefined;
  const out: TuiMeta = { sessionId: r.sessionId, claudeSessionId: r.claudeSessionId, name: r.name, cwd: r.cwd, createdAt: r.createdAt, state: r.state };
  // An invalid token is dropped, the row kept (hooks regenerate on the next reconcile; the session is unaffected).
  if (typeof r.hookToken === "string" && HOOK_TOKEN.test(r.hookToken)) out.hookToken = r.hookToken;
  // M3: only the literal true marks a user title; any other value is dropped and the row kept.
  if (r.userTitle === true) out.userTitle = true;
  // Tombstone fields belong to an exited row only: a running row's are dropped, reconcile decides it is alive.
  if (r.state === "exited") {
    if (isNum(r.exitCode)) out.exitCode = r.exitCode;
    if (isNum(r.exitedAt)) out.exitedAt = r.exitedAt;
  }
  return out;
};

/** The persisted fields of a record (runtime state — listeners, pollers, the ring — never reaches the file). */
export const metaOf = (r: Pick<TuiMeta, "sessionId" | "claudeSessionId" | "name" | "cwd" | "createdAt" | "state"> & { exitCode?: number; exitedAt?: number; hookToken?: string; userTitle?: true }): TuiMeta => {
  const out: TuiMeta = { sessionId: r.sessionId, claudeSessionId: r.claudeSessionId, name: r.name, cwd: r.cwd, createdAt: r.createdAt, state: r.state };
  if (r.exitCode !== undefined) out.exitCode = r.exitCode;
  if (r.exitedAt !== undefined) out.exitedAt = r.exitedAt;
  if (typeof r.hookToken === "string" && HOOK_TOKEN.test(r.hookToken)) out.hookToken = r.hookToken;
  if (r.userTitle === true) out.userTitle = true;
  return out;
};

/** Reads the parsed file (`createJsonFile.parse`): a missing or unknown shape is empty; a version not 1 is another daemon's. `corrupt`: the file did not parse. */
export function parseRegistry(raw: unknown, corrupt?: boolean): TuiRegistryData {
  if (corrupt) return { version: REGISTRY_VERSION, sessions: [] };
  if (!raw || typeof raw !== "object") return { version: REGISTRY_VERSION, sessions: [] };
  const r = raw as { version?: unknown; sessions?: unknown };
  // A file without `version` is the M1 shape (the plan: missing = 1); any other version is another daemon's.
  const version = r.version === undefined ? REGISTRY_VERSION : r.version;
  if (version !== REGISTRY_VERSION) return { version: REGISTRY_VERSION, sessions: [] };
  if (!Array.isArray(r.sessions)) return { version: REGISTRY_VERSION, sessions: [] };
  return { version: REGISTRY_VERSION, sessions: r.sessions.flatMap((s) => normalise(s) ?? []) };
}

/** Renames `file` beside itself (best effort): a corrupt or newer file is kept for the operator, never silently overwritten. */
const keepAside = (file: string, suffix: string) => {
  try {
    renameSync(file, `${file}.${suffix}`);
  } catch {}
};

/**
 * The registry of `<stateDir>/tui-sessions.json`. `get` is the latest rows (the first call parses the file: corrupt and
 * newer-version files are renamed aside first); `change` applies to the latest content and saves.
 */
export function createRegistry({ file, now = Date.now }: { file?: string | undefined; now?: () => number }) {
  let prepared = false;
  /** Before the first read: 0600 a copied file, and set aside a corrupt or newer-daemon file before it is parsed. */
  const prepare = () => {
    if (prepared || !file) return void (prepared = true);
    prepared = true;
    try {
      if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
    } catch {} // missing: created 0600 by the first save
    try {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      const v = (raw as { version?: unknown } | null)?.version;
      // Missing version is M1's own format (the plan: treat as 1): not renamed.
      if (v !== undefined && v !== REGISTRY_VERSION) keepAside(file, `v${String(v).replace(/[^0-9]/g, "") || "unknown"}.bak`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      // Only invalid JSON is kept aside (createJsonFile's parse then starts empty); an unreadable file (EACCES) is not moved.
      if (e instanceof SyntaxError) keepAside(file, `corrupt-${now()}`);
    }
  };
  const json = createJsonFile<TuiRegistryData>(file, parseRegistry, "TUI session registry");
  return {
    get: (): TuiRegistryData => (prepare(), json.get()),
    /** Applies `fn` to the latest data and saves; a failed save throws, the change stays in memory. */
    change: (fn: (d: TuiRegistryData) => void) => {
      prepare();
      json.change(fn);
    },
  };
}

export type TuiRegistry = ReturnType<typeof createRegistry>;
