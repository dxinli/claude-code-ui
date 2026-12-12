// The TUI Session manager (DESIGN sections 3/5): the tmux adapter, the persisted registry (<stateDir>/tui-sessions.json),
// the in-memory records (running and exited) and the startup reconcile. M0: one session end-to-end (create → attach →
// input/resize → replay). M1: the registry is the source of truth for which sessions exist; `start()` reconciles tmux
// reality once, never blocking `listen`, and never attaching or resuming (A1 step 4); `restart()` starts an exited
// session again from transcript reality (Q4/Q5); a 30 s drift poll re-reconciles a `/clear` inside the TUI.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ServerMessage, SessionListItem, TuiTranscriptResult } from "@claude-ui/protocol";
import { TUI_TRANSCRIPT_PARTS_MAX, tuiTerminalId } from "@claude-ui/protocol";
import { createTuiRuntime, type TuiRuntime } from "./runtime.ts";
import type { IPty } from "node-pty";
import { createTmuxAdapter, startCommand, tmuxMissingMessage, type TmuxAdapter, type TmuxAdapterOptions } from "./tmux.ts";
import { ensureFifo, fifoPath, makeFifo, type FifoSource } from "./fifo.ts";
import { TUI_RING_BUFFER_BYTES, TuiRingBuffer } from "./ring-buffer.ts";
import { createRegistry, metaOf } from "./registry.ts";
import { decide, tmuxNameOf, type PaneInfo } from "./reconcile.ts";
import { createTranscriptProbe, resumeTarget, type TranscriptProbe } from "./transcript-probe.ts";
import { projectFolder, transcriptFile, UUID } from "../claude-catalogue.ts";
import { parseHook } from "../tui-hooks/events.ts";
import { expireCard, initialHookState, reduce, type HookLiveState } from "../tui-hooks/state.ts";
import { createTimelineReader, type TimelineRef } from "../tui-hooks/timeline.ts";
import { HOOK_SCRIPT_NAME, hookToken, hookUrl, removeSettings, settingsJson, writeHookScript, writeSettings } from "../tui-hooks/settings.ts";
import { tuiLog, tuiWarn } from "../tui-log.ts";

/** One manager failure as the wire sees it (dispatch answers it via r.fail). */
export type TuiManagerFailure = { code: string; message: string };

export type CreateTuiSession = { cwd: string; name: string; resume?: "new" | "last" };

/** One subscriber of a session's Live Output (its connection is the drop/replay unit). */
export type TuiListener = { onOutput: (data: string) => void; backlog?: () => number; detach?: () => void };

/** One session's Live Output ring cap (ADR-0007): configurable per manager, 1 MiB default. */
export type TuiManagerOptions = TmuxAdapterOptions & {
  /** The tmux socket's directory: also the FIFO's and the registry's (an isolated instance gets an isolated state, Q3). */
  stateDir: string;
  /** The Claude projects folder (`~/.claude/projects`): transcript reality for the resume target and the /clear drift. */
  projectsDir?: string;
  /** The Claude config folder (`~/.claude`): `sessions/<pid>.json` tells whether a live CLI holds a Claude Session ID. */
  claudeDir?: string;
  allowed?: (path: unknown) => string | undefined;
  claudeBin?: () => string;
  broadcast?: (m: ServerMessage) => void;
  /** Each running session's cwd is a project, so its row lists in session.list (R15). */
  addProject?: (cwd: string) => void;
  ringBytes?: number;
  /** The transcript seam (tests); default: readdir/stat the projects folder and the CLI holder files. */
  transcript?: TranscriptProbe;
  /** How long a freshly started pane may report `running` with no prompt of its own before it counts as waiting (default
   *  10 s; tests shorten it). Only the fallback for a CLI without the Notification hook. */
  idleAfterMs?: number;
  /** The /clear drift poll interval (default 30 s; tests shorten it). */
  driftMs?: number;
  now?: () => number;
  /** Runtime seams (tests): the Attach PTY spawn, the master write, and the FIFO source factory. */
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
  /** M2: the loopback base URL (`http://127.0.0.1:<port>`); undefined before `listen` or when hooks are off. */
  hookBase?: () => string | undefined;
  /** M2: the per-session settings folder (default `<stateDir>/settings`). */
  hooksDir?: string;
  /** M2: the transcript read seam (the daemon's readTranscript main chain); absent: `tui.transcript` stays empty. */
  mainOf?: (ref: TimelineRef) => Promise<readonly unknown[]>;
  /** M2: the no-accepted-hook health window (default 20 s; tests shorten it). */
  hookHealthMs?: number;
  /** M2: the display-only permission card's TTL (default 5 s, matching the CLI's PermissionRequest HTTP timeout). */
  cardTtlMs?: number;
};

/** The registry row the protocol export merges into session.list (Q6: merge only here, listSessions stays SDK, C10).
 *  A TUI row is a full `SessionListItem` with `mode: "tui"`; the SDK-only fields are filled deliberately below (the defaults
 *  the row cannot carry), and `live` is left absent on purpose: the wire reads an absent `live` as "a process runs"
 *  (`live: false` means none), and a TUI row is also never idle-closed (R15). */
export type TuiSessionRow = SessionListItem & { mode: "tui" };

/** The manager's view of one TUI Session: its persisted fields plus this run's runtime state. */
export type TuiRecord = {
  sessionId: string;
  claudeSessionId: string;
  name: string;
  cwd: string;
  createdAt: number;
  state: "running" | "exited";
  exitCode?: number;
  exitedAt?: number;
  /** M2: the persisted per-session hook token (the loopback credential; never sent to a client). */
  hookToken?: string;
  /** Absent for an exited record (nothing runs; attach is session_not_found). */
  runtime?: TuiRuntime;
  listeners: Map<object, TuiListener>;
  poll?: NodeJS.Timeout;
  exited?: boolean;
  /** Consecutive polls that saw a dead pane whose exit status was not readable yet (a signal-killed pane never reports one). */
  deadNoCode?: number;
  /** M2 runtime base state (`running`/`needs_input`/`idle`) and its one display-only card; never persisted. */
  live: HookLiveState;
  /** M2 hook channel health for this pane (not the persisted session state). */
  hooks: "ok" | "degraded" | "unknown";
  /** M2: the timer that marks the channel degraded when no hook arrives while the runtime starts. */
  hookHealthTimer?: NodeJS.Timeout;
  /** The one-shot that drops a freshly started session to idle when its CLI announced no prompt (fallback for an older
   *  CLI with no Notification hook): a session sitting at its input line must not spin in the sidebar. */
  idleTimer?: NodeJS.Timeout;
  /** M2: the 5 s permission card TTL. */
  cardTimer?: NodeJS.Timeout;
  /** M2: the validated transcript path a hook reported (runtime only; /clear changes it). */
  transcriptPath?: string;
  /** M2: the transcript stamp at the last change broadcast. */
  transcriptStamp?: string;
  /** M2: the last transcript.changed broadcast (rate limit). */
  transcriptAt?: number;
  /** M2: the 250 ms debounced transcript check after a hook. */
  transcriptTimer?: NodeJS.Timeout;
  /** M2: the last derived title was applied (or the default was reset by /clear). */
  titleAdopted?: boolean;
  /** M3: the operator named this session; the name beats every Transcript-derived title (adoption never overrides it). */
  userTitle?: true;
  /** M2: a SessionEnd announced `exited`; the runtime stays ≤5 s for pane_dead_status, then `markExited` finalizes. */
  hookExited?: boolean;
  hookExitTimer?: NodeJS.Timeout;
  /** The one exit path: state exited, the poll stopped, tui.state broadcast, the registry saved. */
  setExited: () => void;
};

export type TuiManager = {
  /** Creates a TUI session in `cwd` (the area has already gated the path with `allowed`). */
  create(o: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** Atomically subscribes `owner`'s listener and snapshots the ring (Q1); a gone session is session_not_found. */
  attach(sessionId: string, owner: object, l: TuiListener): { scrollback: string } | TuiManagerFailure;
  detach(sessionId: string, owner: object): void;
  detachAll(owner: object): void;
  /** The input/resize seam of a `tui:` terminal id (area-terminal routes into it, Q1). */
  terminal(id: string): { sessionId: string; write(data: string): "unknown_terminal" | "input_backlog" | "write_failed" | undefined; resize(cols: number, rows: number): void } | undefined;
  /** The protocol-export rows (Q6): every record, stopped ones included (exited maps to the idle row state). */
  list(): TuiSessionRow[];
  /**
   * M2: one accepted hook payload, synchronously (no fs, no await: the CLI waits on the permission path). Returns
   * `not_found` for an unknown session and `unauthorized` for a bad token; any internal throw after the token check is
   * caught and still answers `ok` (a valid hook can never fail the TUI, C6). State/card frames are broadcast from here;
   * transcript/title work is scheduled, never awaited.
   */
  hook(sessionId: string, token: string, payload: unknown): "ok" | "not_found" | "unauthorized";
  /** M2: the read-only transcript page; fails `session_not_found` / `bad_request` like the wire. */
  transcript(sessionId: string, o?: { before?: string; limit?: number }): Promise<TuiTranscriptResult | TuiManagerFailure>;
  /** M2: after `listen`, re-inject every record's settings with the real port and sweep orphan files. */
  hooksReady(): void;
  /** The cwd a stored session runs in (the area's `isRemoving` gate on restart); undefined when unknown. */
  sessionCwd(sessionId: string): string | undefined;
  /** The startup reconcile (ADR-0002): idempotent, non-blocking, never attaches or resumes. */
  start(): Promise<void>;
  /** Resolves when the reconcile has applied and broadcast (test seam). */
  readonly ready: Promise<void>;
  /** Starts an exited session again in a new tmux session (same Session ID); resume from transcript reality, or `fresh`. */
  restart(sessionId: string, o?: { fresh?: boolean }): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** Closes a running session (R1/R15): kills tmux, stops the runtime, keeps the row/record as exited (restartable, C5).
   *  `not_running` for an already exited session; the record stays when the tmux kill fails. */
  closeSession(sessionId: string): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** M3: a user title (1..200 characters, trimmed) that wins over the Transcript's; persisted as `userTitle`. */
  rename(sessionId: string, name: string): TuiManagerFailure | undefined;
  /** M3: kills tmux even while running, then removes the record, settings and FIFO; the Transcript stays (C5). */
  delete(sessionId: string): Promise<TuiManagerFailure | undefined>;
  /** Test seam: one FIFO chunk of a live session (the poller's path in production). */
  onFifoChunk(sessionId: string, chunk: Buffer): void;
  /** Never kills tmux (C3): stops the pollers, the FIFO readers and the Attach PTYs, saves the registry. */
  close(): void;
  /** Every process's own exit (main.ts's `process.on("exit")`): kills the Attach PTYs only, never tmux, no I/O beyond saving. */
  closeProcess(): void;
  readonly adapter: TmuxAdapter;
};

const STATE_POLL_MS = 500;
/** The /clear drift poll (plan Q5): a poll, not a watcher; 30 s is inside one manual A7 step. */
const DRIFT_MS = 30_000;

export function createTuiManager(o: TuiManagerOptions): TuiManager {
  const adapter = createTmuxAdapter(o);
  const registry = createRegistry({ file: `${o.stateDir}/tui-sessions.json`, now: o.now });
  const transcript = o.transcript ?? (o.projectsDir ? createTranscriptProbe({ projectsDir: o.projectsDir, claudeDir: o.claudeDir ?? `${process.env.HOME ?? ""}/.claude` }) : undefined);
  const now = o.now ?? Date.now;
  const records = new Map<string, TuiRecord>();
  const broadcast = (m: ServerMessage) => o.broadcast?.(m);
  /** After close(): no async continuation (a drift tick, a reconcile in flight) may mutate records or save the registry. */
  let closed = false;

  // ---- M2: hook channel, live state and the read-only transcript -------------------------------------------------------

  /** The per-session settings folder (inside the daemon's private state dir; never static-served). */
  const hooksDir = o.hooksDir ?? join(o.stateDir, "settings");
  const hookHealthMs = o.hookHealthMs ?? 20_000;
  const idleAfterMs = o.idleAfterMs ?? 10_000;
  const cardTtlMs = o.cardTtlMs ?? 5_000;
  const reader = o.mainOf ? createTimelineReader({ mainOf: o.mainOf }) : undefined;
  const settingsFileOf = (sessionId: string) => join(hooksDir, `${sessionId}.json`);
  const digest = (t: string) => createHash("sha256").update(t).digest();
  /** Timing-safe token compare (the server's auth pattern): a malformed token is just a mismatch. */
  const tokenOk = (given: string, expected: string) => typeof given === "string" && timingSafeEqual(digest(given), digest(expected));
  const defaultName = (cwd: string) => basename(cwd) || cwd;
  let settingsWarned = false;

  /** The base state the wire sees: an exited row is `exited`, a running one its live hook state. */
  const stateOf = (r: TuiRecord) => (r.state === "exited" ? ("exited" as const) : r.live.live);
  /** The tui.state frame: live base state + activity + hook health. `attached` is carried on every frame (the listener
   *  count): a hook-driven state frame without it would erase the badge in a client that merges field by field. */
  const stateFrame = (r: TuiRecord, attached = r.listeners.size > 0): ServerMessage => ({
    type: "tui.state",
    sessionId: r.sessionId,
    state: stateOf(r),
    ...(r.state !== "exited" && r.live.activity !== undefined && { activity: r.live.activity }),
    hooks: r.hooks,
    attached,
  });
  const broadcastState = (r: TuiRecord, attached?: boolean) => broadcast(stateFrame(r, attached));

  /** Fills a missing token (reconcile migration); true when the registry must be saved. */
  const ensureToken = (r: TuiRecord): boolean => {
    if (r.hookToken) return false;
    r.hookToken = hookToken();
    return true;
  };

  /** Writes the shared script and this session's settings (0600). False: no base yet or a write failed; never throws. */
  const injectSettings = (r: TuiRecord): boolean => {
    const base = o.hookBase?.();
    if (!base || !r.hookToken) return false;
    try {
      const script = writeHookScript(hooksDir);
      writeSettings(settingsFileOf(r.sessionId), settingsJson(hookUrl(base, r.sessionId, r.hookToken), { node: process.execPath, script }));
      return true;
    } catch (e) {
      if (!settingsWarned) {
        settingsWarned = true;
        console.warn(`tui: hook settings are unavailable; activity degrades (the terminal is unaffected): ${(e as Error).message}`);
      }
      return false;
    }
  };

  /** Removes settings of sessions no longer in the registry (the shared script stays). Never before the registry
   *  records exist (an empty pre-reconcile map would sweep every live session), and never a create still in flight:
   *  `create()` writes its settings before it puts the record in the map. */
  let reconciled = false;
  const creating = new Set<string>();
  /** M3: sessions being deleted: a restart still awaiting a tmux probe/start re-checks this and leaves nothing behind. */
  const deleting = new Set<string>();
  /** The restart's answer after the session was deleted while it waited (nothing of it may survive). */
  const deletedUnder = (): TuiManagerFailure => ({ code: "session_not_found", message: "the TUI session was deleted" });
  const sweepSettings = () => {
    if (!reconciled) return;
    try {
      for (const name of readdirSync(hooksDir)) {
        if (name === HOOK_SCRIPT_NAME) continue;
        const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i.exec(name);
        if (m && !records.has(m[1]!) && !creating.has(m[1]!)) removeSettings(join(hooksDir, name));
      }
    } catch {}
  };

  /** M2 registry migration: every record gets a token (committed once), and orphan settings files go. */
  const ensureAllTokens = () => {
    let changed = false;
    for (const rec of records.values()) if (ensureToken(rec)) changed = true;
    if (changed) commit();
    sweepSettings();
  };

  /** Marks the channel healthy on the first accepted hook; a later missing event cannot silently keep it "ok". */
  const markHooksOk = (r: TuiRecord) => {
    clearTimeout(r.hookHealthTimer);
    r.hookHealthTimer = undefined;
    if (r.hooks === "ok") return;
    r.hooks = "ok";
    broadcastState(r);
  };

  /** While a runtime starts, no accepted hook for `hookHealthMs` means the channel is degraded (sidebars only). */
  const armHealth = (r: TuiRecord) => {
    clearTimeout(r.hookHealthTimer);
    r.hookHealthTimer = setTimeout(() => {
      if (closed || r.exited || r.state !== "running" || r.hooks === "ok") return;
      r.hooks = "degraded";
      broadcastState(r);
    }, hookHealthMs);
    r.hookHealthTimer.unref?.();
  };

  /** A fresh runtime is `running` until proven otherwise. The CLI's Notification hook proves it; an older CLI does not send
   *  one, so after `idleAfterMs` with no prompt of its own the pane is idle (nothing runs: a session's first turn can only
   *  start with a UserPromptSubmit, which clears this). */
  const armIdle = (r: TuiRecord) => {
    clearTimeout(r.idleTimer);
    r.idleTimer = setTimeout(() => {
      if (closed || r.exited || r.live.live !== "running" || r.live.activity !== "started") return;
      r.live = { ...r.live, live: "idle", activity: undefined };
      broadcastState(r);
      tuiLog("state", { session: r.sessionId, state: "idle", previous: "running" });
    }, idleAfterMs);
    r.idleTimer.unref?.();
  };

  /** Resolves the open card (if any) and broadcasts its outcome; clears the TTL. */
  const closeCard = (r: TuiRecord, decision: "allow" | "deny" | "timeout", cardId?: string) => {
    clearTimeout(r.cardTimer);
    r.cardTimer = undefined;
    const card = r.live.card;
    if (!card || (cardId !== undefined && card.cardId !== cardId)) return;
    r.live = { ...r.live, card: undefined };
    broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: card.cardId, decision });
  };

  /** A real SessionEnd: UI exits now, the runtime stays at most 5 s so pane_dead_status can still fill the exit code. */
  const onHookExit = (r: TuiRecord) => {
    if (r.exited || r.hookExited) return;
    r.hookExited = true;
    closeCard(r, "timeout");
    clearTimeout(r.cardTimer);
    r.state = "exited";
    if (r.exitedAt === undefined) r.exitedAt = now();
    commit();
    broadcast(stateFrame(r));
    clearTimeout(r.hookExitTimer);
    r.hookExitTimer = setTimeout(() => {
      if (!closed && !r.exited) markExited(r);
    }, 5_000);
    r.hookExitTimer.unref?.();
  };

  /** The transcript path of a record: an adopted hook path (only while it still names this record's Claude Session ID),
   *  else `<projects>/<folder>/<claudeSessionId>.jsonl`. It NEVER adopts a probe candidate: a fresh session's own file
   *  does not exist until its first prompt, and the newest file in the folder can be a previous conversation (and its
   *  title). The hookless /clear safety net is the 30 s drift poll, which only adopts a transcript a live CLI holds. */
  const resolveTranscriptPath = (r: TuiRecord): string | undefined => {
    if (!o.projectsDir) return undefined;
    if (r.transcriptPath) {
      // A `/clear` without hooks (drift) or an id adopted from SessionStart invalidates the old path.
      if (basename(r.transcriptPath) === `${r.claudeSessionId}.jsonl`) return r.transcriptPath;
      r.transcriptPath = undefined;
      r.transcriptStamp = undefined;
    }
    return transcriptFile(o.projectsDir, r.cwd, r.claudeSessionId);
  };

  /** Another record that already holds this Claude conversation, if any. A session's own transcript is its identity:
   *  adopting or resuming a sibling's id makes two rows show one history (and one title). An exited record still owns the
   *  conversation it would restart, so it counts too (deleting a session removes the record, which frees the id). */
  const otherOwner = (claudeSessionId: string, self: TuiRecord): TuiRecord | undefined => {
    for (const other of records.values()) if (other !== self && other.claudeSessionId === claudeSessionId) return other;
    return undefined;
  };

  /** The first derived title wins over the default folder name only (a user-given name always stays, M3). */
  const adoptTitle = (r: TuiRecord, title: string | undefined): boolean => {
    if (!title || r.userTitle || r.titleAdopted || r.name !== defaultName(r.cwd)) return false;
    r.name = title;
    r.titleAdopted = true;
    commit();
    broadcast({ type: "sessions.changed" });
    return true;
  };

  /** The transcript stat: stamps the baseline, broadcasts a relevant change (at most once per 500 ms) and adopts a title. */
  const checkTranscript = async (r: TuiRecord) => {
    if (closed || r.exited || r.state !== "running" || !o.projectsDir) return;
    const file = resolveTranscriptPath(r);
    if (!file || closed) return;
    let stamp = "";
    try {
      const st = statSync(file);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {}
    if (r.transcriptStamp === undefined) r.transcriptStamp = stamp;
    else if (stamp !== r.transcriptStamp) {
      r.transcriptStamp = stamp;
      const at = now();
      if (r.transcriptAt === undefined || at - r.transcriptAt >= 500) {
        r.transcriptAt = at;
        broadcast({ type: "transcript.changed", sessionId: r.sessionId });
      }
    }
    // A title may only come from this record's OWN transcript, never from a stale/other conversation's file. It is
    // attempted even when the stamp did not change: a hookless /clear drift clears the stamp and the first prompt may
    // already be in the new file (the reader's stamp cache makes the repeat cheap).
    if (reader && basename(file) === `${r.claudeSessionId}.jsonl`) {
      try {
        adoptTitle(r, await reader.title({ file, id: r.claudeSessionId, cwd: r.cwd }));
      } catch {}
    }
  };
  /** An accepted hook schedules a check 250 ms later (the transcript is written just after the event). */
  const scheduleTranscriptCheck = (r: TuiRecord) => {
    clearTimeout(r.transcriptTimer);
    r.transcriptTimer = setTimeout(() => void checkTranscript(r), 250);
    r.transcriptTimer.unref?.();
  };

  /** The 1 s transcript stamp poll while any record runs (the side panel refetches on its frames, never pushes). */
  let transcriptPoll: NodeJS.Timeout | undefined;
  const startTranscriptPoll = () => {
    if (closed || transcriptPoll || !o.projectsDir) return;
    transcriptPoll = setInterval(() => {
      for (const rec of records.values()) if (rec.state === "running" && rec.runtime && !rec.exited) void checkTranscript(rec);
    }, 1_000);
    transcriptPoll.unref?.();
  };

  /** A fresh runtime starts with the current stamp as its baseline: only writes from now on are "changed". */
  const baselineTranscript = (r: TuiRecord) => {
    r.transcriptStamp = undefined;
    if (!o.projectsDir) return;
    const file = r.transcriptPath ?? transcriptFile(o.projectsDir, r.cwd, r.claudeSessionId);
    try {
      const st = statSync(file);
      r.transcriptStamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      r.transcriptStamp = "";
    }
  };

  /** One accepted payload: token-checked by `hook`, applied synchronously; transcript/title work is scheduled. */
  const applyHook = (r: TuiRecord, payload: unknown) => {
    if (r.exited) return;
    const ev = parseHook(payload);
    if (!ev) return;
    markHooksOk(r);
    const prev = r.live;
    const { next, effect } = reduce(prev, ev, { now: now(), newId: () => randomUUID() });

    // SessionStart is the authoritative id (including /clear's new one). A transcript_path is trusted only inside this
    // record's own project folder and named after that id.
    if (effect.adopt) {
      const id = effect.adopt.claudeSessionId;
      const owner = UUID.test(id) ? otherOwner(id, r) : undefined;
      if (owner) tuiWarn("adopt.refused", { session: r.sessionId, reason: "another session runs that conversation" });
      if (UUID.test(id) && !owner && id !== r.claudeSessionId) {
        // A title that came from the previous conversation must not stick: the row goes back to its folder name until
        // the new conversation's first prompt names it. A user title (M3) survives the /clear.
        const hadAdoptedTitle = !r.userTitle && (r.titleAdopted || r.name !== defaultName(r.cwd));
        r.claudeSessionId = id;
        r.transcriptPath = undefined;
        r.transcriptStamp = undefined;
        r.titleAdopted = false;
        if (hadAdoptedTitle) {
          r.name = defaultName(r.cwd);
          broadcast({ type: "sessions.changed" });
        }
        commit();
      }
    }
    if (ev.transcriptPath && ev.sessionId && o.projectsDir) {
      try {
        const file = resolve(ev.transcriptPath);
        const folder = resolve(o.projectsDir, projectFolder(r.cwd));
        if (dirname(file) === folder && basename(file) === `${ev.sessionId}.jsonl`) r.transcriptPath = file;
      } catch {}
    }
    r.live = next;
    if (next.live !== prev.live) tuiLog("state", { session: r.sessionId, state: next.live, previous: prev.live });

    if (effect.titleReset !== undefined && !r.userTitle) {
      r.name = effect.titleReset;
      r.titleAdopted = false;
      commit();
      broadcast({ type: "sessions.changed" });
    }
    if (effect.resolveCard) {
      // The reducer already removed the card from `next`; the previous card's id is in the effect.
      clearTimeout(r.cardTimer);
      r.cardTimer = undefined;
      broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: effect.resolveCard.cardId, decision: effect.resolveCard.decision });
    }
    if (effect.openCard) {
      broadcast({ type: "permission", sessionId: r.sessionId, card: effect.openCard });
      clearTimeout(r.cardTimer);
      r.cardTimer = setTimeout(() => {
        if (closed) return;
        const expired = expireCard(r.live);
        if (expired.changed) {
          r.live = expired.next;
          broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: expired.effect.resolveCard!.cardId, decision: "timeout" });
        }
      }, cardTtlMs);
      r.cardTimer.unref?.();
    }
    if (effect.transcriptChanged) broadcast({ type: "transcript.changed", sessionId: r.sessionId });
    // Broadcast the base state only when it (or the card/activity) actually changed, and after a card frame.
    if (next !== prev && (next.live !== prev.live || next.activity !== prev.activity || next.card?.cardId !== prev.card?.cardId)) broadcastState(r);
    if (effect.exited) {
      onHookExit(r);
      return;
    }
    scheduleTranscriptCheck(r);
  };

  const hook = (sessionId: string, token: string, payload: unknown): "ok" | "not_found" | "unauthorized" => {
    const r = records.get(sessionId);
    if (!r) return "not_found";
    if (!r.hookToken || !tokenOk(token, r.hookToken)) return "unauthorized";
    try {
      applyHook(r, payload);
    } catch (e) {
      // A valid-token hook can never fail the CLI: log one redacted line, still answer 200. Never the body/token.
      // No session id/path here either (the hook endpoint's rule: logs carry no per-session secret-bearing path).
      console.warn(`tui: hook handling failed: ${(e as Error).message}`);
    }
    return "ok";
  };

  /** The wire row of one record (Q6 shape): an exited session is the idle row state (protocol list semantics), a running
   *  one carries its live hook state so a fresh page shows the right header before the first broadcast. */
  const row = (r: TuiRecord): TuiSessionRow => ({
    id: r.sessionId,
    cwd: r.cwd,
    state: r.state === "exited" ? "idle" : r.live.live,
    // SDK-only fields a TUI row has no meaning for: the SDK defaults, no Engine/mode choices (R15 hides their UI).
    model: "default",
    permissionMode: "default",
    effort: "default",
    mode: "tui",
    terminalId: tuiTerminalId(r.sessionId),
    permissionModes: [],
    title: r.name,
    lastActivity: r.createdAt,
    archived: false,
    transcript: false,
    // The base state on the row itself: a page load or a daemon restart seeds the header from the list, so an exited
    // row shows Restart without waiting for a tui.state frame that reconcile does not send (M1 review).
    tuiState: r.state === "exited" ? "exited" : r.live.live,
  });

  const record = (sessionId: string): TuiRecord | undefined => records.get(sessionId);

  /** Saves every record (running and exited) as the registry: the whole set, read from `records` at save time (a create
   *  during a reconcile is included, risk 1). A failed save is logged and stays in memory (the next save writes it). */
  const commit = () => {
    if (closed) return; // close() saved the last-good rows; an async continuation must not write an empty registry
    try {
      registry.change((d) => (d.sessions = [...records.values()].map(metaOf)));
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };

  /** A cwd still usable: exists and inside the allowlisted roots. */
  const cwdOk = (cwd: string) => {
    if (o.allowed && !o.allowed(cwd)) return false;
    try {
      return statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };

  /** Removes a session's FIFO once nothing can write to it again (prune/tombstone/gone); restart recreates it. */
  const sweepFifo = (sessionId: string) => {
    try {
      rmSync(fifoPath(o.stateDir, sessionId), { force: true });
    } catch {}
  };

  /** The runtime of one running session (create, reconcile #1, restart): FIFO reader, ring, one Attach PTY, listeners. */
  const wireRuntime = (rec: TuiRecord, holder: { rec: TuiRecord }) => {
    const fifo = fifoPath(o.stateDir, rec.sessionId);
    holder.rec = rec;
    const runtime = createTuiRuntime({
      sessionId: rec.sessionId,
      tmuxName: tmuxNameOf(rec.sessionId),
      attachArgv: adapter.attachArgv(tmuxNameOf(rec.sessionId)),
      cwd: rec.cwd,
      fifoPath: fifo,
      ring: new TuiRingBuffer(o.ringBytes ?? TUI_RING_BUFFER_BYTES),
      hasSession: (n) => adapter.hasSession(n),
      // A6: the runtime reconnects a lost FIFO once; the manager re-establishes the pipe-pane writer that closed with it.
      repairFifo: async () => {
        await ensureFifo(fifo);
        await adapter.runPipePane(tmuxNameOf(rec.sessionId), fifo);
      },
      // A second Attach PTY death, tmux still alive: exited, and the pane poll stops (it is done).
      onState: (state) => {
        if (state === "exited") holder.rec.setExited();
      },
      ...(o.spawnPty && { spawnPty: o.spawnPty }),
      ...(o.writeMaster && { writeMaster: o.writeMaster }),
      ...(o.makeSource && { makeSource: o.makeSource }),
    });
    rec.runtime = runtime;
    return runtime;
  };

  /** Starts the runtime: capture-pane seeds the ring before any live draw (Q6.7), then the Attach PTY and the FIFO reader.
   *  `capture`: the screen read by the caller before it touched the pane's pipe (the reconcile), else read here. */
  const startRuntime = async (rec: TuiRecord, capture?: string) => {
    const holder = { rec };
    const runtime = wireRuntime(rec, holder);
    let screen = capture ?? "";
    if (capture === undefined)
      try {
        screen = await adapter.capturePane(tmuxNameOf(rec.sessionId));
      } catch {}
    if (screen) runtime.seedRing(Buffer.from(screen));
    runtime.start();
    // M2: the transcript baseline, and the no-hook health window (a hookless/orphan pane degrades, never blocks).
    baselineTranscript(rec);
    if (rec.hooks !== "degraded") armHealth(rec);
    armIdle(rec);
    // The exit poll (DESIGN section 6.3): pane_dead is the signal; unref'd, cleared on exit and close.
    clearInterval(rec.poll);
    rec.poll = setInterval(() => void pollExit(rec), STATE_POLL_MS);
    rec.poll.unref?.();
    o.addProject?.(rec.cwd);
  };

  /** Every per-record timer (the exit poll, hook health/exit, the debounced transcript check, the card TTL). */
  const clearTimers = (rec: TuiRecord) => {
    clearInterval(rec.poll);
    rec.poll = undefined;
    clearTimeout(rec.hookExitTimer);
    clearTimeout(rec.hookHealthTimer);
    clearTimeout(rec.idleTimer);
    clearTimeout(rec.transcriptTimer);
    clearTimeout(rec.cardTimer);
    rec.hookExitTimer = rec.hookHealthTimer = rec.transcriptTimer = rec.cardTimer = undefined;
  };

  /** Drops the runtime of a record (listeners are told nothing extra: the state frame follows) and stops its poll. */
  const dropRuntime = (rec: TuiRecord) => {
    clearTimers(rec);
    for (const l of rec.listeners.values()) l.detach?.();
    rec.listeners.clear();
    rec.runtime?.close();
    rec.runtime = undefined;
  };

  const create = async ({ cwd, name, resume }: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (o.allowed && !o.allowed(cwd)) return { code: "cwd_not_allowed", message: `not inside the allowlisted roots: ${cwd}` };
    const bin = o.claudeBin?.();
    if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude CLI at ${bin ?? "(unset)"} is missing` };
    if (await adapter.missing()) return { code: "tmux_missing", message: tmuxMissingMessage() };
    if (resume === "last") return { code: "bad_request", message: 'resume: "last" needs a per-project choice; M3 restores it' };
    try {
      statSync(cwd).isDirectory();
    } catch {
      return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${cwd}` };
    }
    const sessionId = randomUUID();
    const claudeSessionId = randomUUID();
    let created = false; // new-session ran: a later failure kills it, never leaving an unmanaged tombstone
    // DESIGN section 7: the tmux name carries the whole Session ID (reconcile maps it back unambiguously).
    const tmuxName = tmuxNameOf(sessionId);
    // M2: the per-session token and settings are written BEFORE the CLI starts (`--settings` is read once at start).
    const rec: TuiRecord = {
      sessionId,
      claudeSessionId,
      name,
      cwd,
      createdAt: now(),
      state: "running",
      listeners: new Map(),
      setExited: () => {},
      hookToken: hookToken(),
      live: initialHookState(),
      hooks: "unknown",
    };
    rec.setExited = () => markExited(rec);
    // A reconcile sweep may run while this create awaits tmux: its settings file exists before its record does.
    creating.add(sessionId);
    const injected = injectSettings(rec);
    // C6: a missing/unwritable settings folder never fails the session; the sidebars degrade instead.
    if (!injected) rec.hooks = "degraded";
    try {
      await adapter.ensureConfig();
      await adapter.newSession(tmuxName, cwd, 120, 36, startCommand({ cwd, claudeBin: bin, sessionId: claudeSessionId, resume, ...(injected && { settingsFile: settingsFileOf(sessionId) }) }));
      created = true;
      await makeFifo(fifoPath(o.stateDir, sessionId));
      await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
      await adapter.setSessionOptions(tmuxName);
      records.set(sessionId, rec);
      creating.delete(sessionId);
      commit(); // the row survives a daemon restart from here on
      await startRuntime(rec);
      broadcast(stateFrame(rec));
      broadcast({ type: "sessions.changed" });
      startDrift();
      startTranscriptPoll();
      tuiLog("session.created", { session: sessionId, state: "running" });
      return { session: row(rec) };
    } catch (err) {
      // A partial create after new-session: no half-wired session is left behind (tmux killed, nothing registered).
      creating.delete(sessionId);
      const current = records.get(sessionId);
      if (current) dropRuntime(current);
      if (created)
        try {
          await adapter.killSession(tmuxName);
        } catch {}
      records.delete(sessionId);
      removeSettings(settingsFileOf(sessionId));
      commit();
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
  };

  /** The one exit path (pane_dead poll, a gone tmux server, a second Attach PTY death, a hook's real SessionEnd): idempotent. */
  const markExited = (rec: TuiRecord, exitCode?: number) => {
    if (rec.exited) return;
    rec.exited = true;
    rec.state = "exited";
    rec.exitCode = exitCode;
    if (rec.exitedAt === undefined) rec.exitedAt = now();
    tuiLog("state", { session: rec.sessionId, state: "exited", code: rec.exitCode ?? "unknown" });
    closeCard(rec, "timeout");
    clearTimers(rec);
    const runtime = rec.runtime;
    rec.runtime = undefined;
    for (const l of rec.listeners.values()) l.detach?.();
    rec.listeners.clear();
    runtime?.close();
    commit();
    // A SessionEnd already announced the exit; only the poll/hookless path broadcasts it.
    if (!rec.hookExited) broadcast(stateFrame(rec));
  };

  const pollExit = async (rec: TuiRecord) => {
    if (rec.exited) return;
    try {
      const info = await adapter.inspect(tmuxNameOf(rec.sessionId));
      if (info.dead) {
        // pane_dead_status is empty right at the exit (seen once) but a signal-killed pane never reports one ("80 24 1"):
        // wait a couple of polls for a code, then record the exit with an unknown code rather than never exiting.
        const code = /^-?\d+$/.test(info.deadStatus) ? Number(info.deadStatus) : undefined;
        if (code === undefined) {
          rec.deadNoCode = (rec.deadNoCode ?? 0) + 1;
          if (rec.deadNoCode <= 2) return;
        } else rec.deadNoCode = 0;
        tuiLog("pty.exit", { session: rec.sessionId, code: code ?? "unknown" });
        markExited(rec, code);
      } else rec.deadNoCode = 0;
    } catch {
      // A gone tmux server answers like a dead pane: mark it exited too.
      markExited(rec);
    }
  };

  const attach = (sessionId: string, owner: object, l: TuiListener): { scrollback: string } | TuiManagerFailure => {
    const rec = record(sessionId);
    if (!rec?.runtime) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // Atomic (Q1): register and snapshot in one synchronous step, no await between them. A re-attach of the same
    // owner replaces its previous runtime listener: the old one would stream to a stale callback.
    const previous = rec.listeners.get(owner);
    const { scrollback, detach } = rec.runtime.attach(l.onOutput, l.backlog);
    previous?.detach?.();
    rec.listeners.set(owner, { ...l, detach });
    broadcast(stateFrame(rec, true));
    tuiLog("attach", { session: sessionId, state: stateOf(rec), listeners: rec.listeners.size });
    return { scrollback };
  };

  const detach = (sessionId: string, owner: object) => {
    const rec = record(sessionId);
    const l = rec?.listeners.get(owner);
    if (rec && l) {
      l.detach?.();
      rec.listeners.delete(owner);
      tuiLog("detach", { session: sessionId, state: stateOf(rec), listeners: rec.listeners.size });
      if (!rec.listeners.size) broadcast(stateFrame(rec, false));
    }
  };

  const detachAll = (owner: object) => {
    for (const [id] of records) detach(id, owner);
  };

  const terminal = (id: string) => {
    if (!id.startsWith("tui:")) return undefined;
    const rec = record(id.slice(4));
    if (!rec?.runtime) return undefined;
    const runtime = rec.runtime;
    return {
      sessionId: rec.sessionId,
      write: (data: string) => runtime.write(data),
      resize: (cols: number, rows: number) => runtime.resize(cols, rows),
    };
  };

  // ---- Startup reconcile (plan section 2) -------------------------------------------------------------------------------

  /** The apply of one plan: the tmux/fs side effects; the record map is rewritten as plans are applied. */
  /** The exited state of a record: stamp `exitedAt` only on a running→exited transition (a persisted exited row keeps
   *  the real exit time, which is what the 7-day prune measures). `code` undefined keeps the row's last known code. */
  const exitRecord = (rec: TuiRecord, code?: number) => {
    if (rec.state !== "exited") rec.exitedAt = now();
    rec.state = "exited";
    rec.exited = true;
    if (code !== undefined) rec.exitCode = code;
  };

  const applyPlan = async (plans: ReturnType<typeof decide>) => {
    let changed = false;
    for (const p of plans) {
      if (closed) return changed; // close() won: no record may change after its last-good save
      const current = "sessionId" in p ? record(p.sessionId) : undefined;
      // A record with a runtime is live in THIS process (create() before/during the reconcile): a plan based on the
      // pre-reconcile row must neither replace it, rebuild a second runtime, nor mark it exited while its PTY runs (M1
      // review #1). Only the create's own row owns it.
      if (current?.runtime && p.kind !== "live") continue;
      if (p.kind === "prune") {
        const rec = current;
        if (rec?.runtime) continue;
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
        } catch {}
        rec && dropRuntime(rec);
        removeSettings(settingsFileOf(p.sessionId));
        sweepFifo(p.sessionId);
        records.delete(p.sessionId);
        changed = true;
      } else if (p.kind === "live") {
        const rec = current;
        // A create during the probe already wired its runtime: it is not an orphan to rebuild (risk 1).
        if (!rec || rec.runtime) continue;
        try {
          await rebuildLive(rec);
          changed = true;
        } catch {
          tuiWarn("reconnect.failed", { session: rec.sessionId });
          rec.runtime = undefined;
          rec.exited = false;
          markExited(rec);
          changed = true;
        }
      } else if (p.kind === "dead") {
        // Row 2: the tombstone is recorded (exit code, time) then cleaned. An already-exited row keeps its exitedAt so
        // the 7-day prune still measures from the real exit (M1 review #4).
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
          sweepFifo(p.sessionId);
          tuiLog("tombstone.cleaned", { session: p.sessionId, code: p.exitCode ?? "unknown" });
        } catch (e) {
          console.warn(`tui ${p.sessionId}: a dead tombstone stays (kill-session failed):`, e);
        }
        changed = true;
      } else if (p.kind === "gone") {
        // Rows 3/4/10: tmux gone (or the cwd unusable): exited, no kill. A persisted exited row keeps its exitedAt.
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        sweepFifo(p.sessionId);
        changed = true;
      } else if (p.kind === "adopt") {
        // Row 5: a live ccui_* with no row: the name's id when it is ccui_<uuid> (a lost registry keeps the ids).
        // A create during the probe already owns this id and its runtime: not an orphan (guarded above).
        // A live CLI's transcript is the conversation it is really in; else the newest of the folder; else a fresh id.
        const claudeSessionId = (await transcript?.newestHeldFor(p.cwd).catch(() => undefined)) ?? (await transcript?.newestFor(p.cwd).catch(() => undefined)) ?? randomUUID();
        const rec: TuiRecord = {
          sessionId: p.sessionId,
          claudeSessionId,
          name: p.cwd.split("/").filter(Boolean).pop() ?? p.cwd,
          cwd: p.cwd,
          createdAt: now(),
          state: "running",
          listeners: new Map(),
          setExited: () => {},
          hookToken: hookToken(),
          // An adopted pane was started without `--settings`: its hooks cannot work until it is restarted (R10).
          live: initialHookState(),
          hooks: "degraded",
        };
        rec.setExited = () => markExited(rec);
        records.set(p.sessionId, rec);
        tuiLog("session.adopted", { session: p.sessionId, state: "running" });
        try {
          await rebuildLive(rec);
        } catch (e) {
          console.warn(`tui ${p.sessionId}: adopting failed, marking it exited:`, e);
          rec.exited = false;
          markExited(rec);
        }
        changed = true;
      } else if (p.kind === "refuse") {
        // Row 6: an orphan in a forbidden cwd is ours to clean (it was ccui_*, never shown).
        try {
          await adapter.killSessionQuiet(p.tmuxName);
          tuiLog("session.refused", { tmux: p.tmuxName });
        } catch (e) {
          console.warn(`tui: could not kill the orphan ${p.tmuxName}:`, e);
        }
      }
    }
    return changed;
  };

  /** Row 1 / row 5: a live pane reconnects: unpipe, re-pipe once (risk 4: the old daemon's `cat` survives), backfill, runtime. */
  const rebuildLive = async (rec: TuiRecord) => {
    const tmuxName = tmuxNameOf(rec.sessionId);
    tuiLog("reconnect", { session: rec.sessionId, state: "running" });
    rec.state = "running";
    rec.exited = false;
    rec.exitCode = undefined;
    rec.exitedAt = undefined;
    // The backfill first: pipe-pane writes the pane's CURRENT screen into the pipe when it starts, and unpipe-pane
    // clears the pipe; capture-pane before both keeps the backfill from doubling the whole screen into the ring.
    let capture = "";
    try {
      capture = await adapter.capturePane(tmuxName);
    } catch {}
    // The old pipe-pane's `cat` is a tmux child that outlived the daemon: removed before the one new pipe (a second
    // writer on the same FIFO would confuse the reader, risk 4).
    await adapter.unpipePane(tmuxName);
    await ensureFifo(fifoPath(o.stateDir, rec.sessionId));
    await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, rec.sessionId));
    await startRuntime(rec, capture);
  };

  let started: Promise<void> | undefined;
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((r) => (resolveReady = r));
  const start = (): Promise<void> => {
    if (started) return started;
    started = (async () => {
      if (await adapter.missing()) {
        if (closed) return;
        console.warn("tui: tmux missing; TUI sessions are not reconciled");
        // The persisted rows stay listed as exited: without tmux nothing is known to run (the registry is untouched).
        for (const m of registry.get().sessions) {
          if (records.get(m.sessionId)?.runtime) continue; // a create before start owns its row
          const rec = restoreRecord(m);
          if (rec.state === "running") {
            rec.state = "exited";
            rec.exited = true;
          }
          records.set(m.sessionId, rec);
        }
        // Without tmux nothing runs, and the registry stays as the previous daemon left it (M1): tokens are filled on
        // the next reconcile that has tmux (hooks cannot run without a pane anyway).
        reconciled = true;
        return;
      }
      if (closed) return;
      const entries = registry.get().sessions;
      // The rows exist before any browser connects (a page connecting mid-reconcile sees them). A record create()
      // already put in `records` is never replaced: the restored object has no runtime and would double every reader
      // and Attach PTY (M1 review #1). Metadata is merged only into a record without a runtime.
      for (const m of entries) {
        const cur = records.get(m.sessionId);
        if (!cur) {
          records.set(m.sessionId, restoreRecord(m));
          continue;
        }
        if (cur.runtime) continue;
        Object.assign(cur, { claudeSessionId: m.claudeSessionId, name: m.name, cwd: m.cwd, createdAt: m.createdAt, state: m.state, exited: m.state === "exited", userTitle: m.userTitle, ...(m.hookToken !== undefined && { hookToken: m.hookToken }) });
        if (m.state === "exited") cur.live = { live: "idle" };
        if (m.exitCode !== undefined) cur.exitCode = m.exitCode;
        if (m.exitedAt !== undefined) cur.exitedAt = m.exitedAt;
      }
      let live = new Map<string, PaneInfo>();
      try {
        const probe = await adapter.reconcileProbe();
        live = probe.panes;
      } catch (e) {
        if (closed) return;
        console.warn("tui: reconcile probe failed, treating every session as gone:", e);
      }
      if (closed) return;
      const plans = decide(entries, live, { now: now(), cwdOk, newId: randomUUID });
      // Nothing to reconcile (no rows, no ccui_* tmux session): no save, no list refresh (a browser's first
      // session.list already answers the empty list; a stray broadcast would make unrelated clients refresh).
      const changed = entries.length || plans.length ? await applyPlan(plans) : false;
      if (closed) return;
      reconciled = true;
      ensureAllTokens();
      if (closed) return;
      if (changed) {
        commit(); // one save per apply round (the registry is the source of truth from here on)
        broadcast({ type: "sessions.changed" });
      }
      startDrift();
      startTranscriptPoll();
      tuiLog("reconcile", {
        sessions: entries.length,
        plans: plans.map((p) => p.kind).join(",") || "none",
        live: live.size,
      });
      // The listening event may have fired before this async reconcile finished (hooksReady deferred); the port is
      // known now, so the settings are written here too. hooksReady re-runs it harmlessly.
      if (o.hookBase?.()) applySettings();
    })().finally(resolveReady);
    return started;
  };

  /** The record of a persisted row: an exited one has no runtime, a running one is rebuilt by its plan. */
  const restoreRecord = (m: { sessionId: string; claudeSessionId: string; name: string; cwd: string; createdAt: number; state: "running" | "exited"; exitCode?: number; exitedAt?: number; hookToken?: string; userTitle?: true }): TuiRecord => {
    const rec: TuiRecord = {
      sessionId: m.sessionId,
      claudeSessionId: m.claudeSessionId,
      name: m.name,
      cwd: m.cwd,
      createdAt: m.createdAt,
      state: m.state,
      listeners: new Map(),
      setExited: () => {},
      live: m.state === "exited" ? { live: "idle" } : initialHookState(),
      hooks: "unknown",
      ...(m.hookToken !== undefined && { hookToken: m.hookToken }),
      ...(m.userTitle === true && { userTitle: true }),
      ...(m.exitCode !== undefined && { exitCode: m.exitCode }),
      ...(m.exitedAt !== undefined && { exitedAt: m.exitedAt }),
      ...(m.state === "exited" && { exited: true }),
    };
    rec.setExited = () => markExited(rec);
    return rec;
  };

  // ---- /clear drift (plan Q5) ---------------------------------------------------------------------------------------------

  let drift: NodeJS.Timeout | undefined;
  /** One tick: per running record's cwd, the newest transcript; if a live CLI holds it and it is not the stored one, reconcile. */
  const driftTick = async () => {
    if (closed || !transcript) return;
    const running = [...records.values()].filter((r) => r.state === "running" && r.runtime);
    if (!running.length) return;
    // The newest transcript a live CLI holds (not merely the newest: a `/clear` can leave the two files in the same mtime
    // instant, and a sibling SDK session's newer file is not this pane's conversation). None held: nothing this tick.
    // The floor is the record's own creation (Q5) — a long-running session's transcript is minutes old, not seconds.
    for (const rec of running) {
      let id: string | undefined;
      try {
        id = await transcript.newestHeldFor(rec.cwd, rec.createdAt - 60_000);
      } catch {}
      if (closed) return; // close() saved the last-good rows: this in-flight tick must not save again
      if (!id || id === rec.claudeSessionId) continue;
      const old = rec.claudeSessionId;
      rec.claudeSessionId = id;
      // The adopted id invalidates the old file path/stamp (a stale path would keep serving the old conversation); a
      // title taken from it goes back to the folder until the new conversation's first prompt names it.
      rec.transcriptPath = undefined;
      rec.transcriptStamp = undefined;
      const hadAdoptedTitle = !rec.userTitle && (rec.titleAdopted || rec.name !== defaultName(rec.cwd));
      rec.titleAdopted = false;
      if (hadAdoptedTitle) rec.name = defaultName(rec.cwd);
      commit();
      broadcast({ type: "transcript.changed", sessionId: rec.sessionId });
      if (hadAdoptedTitle) broadcast({ type: "sessions.changed" });
      tuiLog("drift.reconciled", { session: rec.sessionId, from: old, to: id });
    }
  };
  const startDrift = () => {
    // Only while a record runs; close() clears it (nothing to poll when every session is stopped).
    if (closed || drift || !transcript || ![...records.values()].some((r) => r.state === "running")) return;
    drift = setInterval(() => void driftTick(), o.driftMs ?? DRIFT_MS);
    drift.unref?.();
  };

  // ---- M3: rename and delete ----------------------------------------------------------------------------------------------

  /** A user title: trimmed, non-empty, at most 200 characters (the web title input's cap). It wins over the Transcript. */
  const rename = (sessionId: string, name: string): TuiManagerFailure | undefined => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const title = typeof name === "string" ? name.trim() : "";
    if (!title || title.length > 200) return { code: "bad_name", message: "name must be 1 to 200 characters" };
    rec.name = title;
    rec.userTitle = true;
    commit();
    broadcast({ type: "sessions.changed" });
  };

  /** R15: the tmux session is killed even while running; the record, its settings and its FIFO go. The Claude Code
   *  Transcript is never touched (C5). A failed kill keeps the whole live session (runtime, poll, listeners) so the
   *  operator can try again: nothing is dropped before tmux is gone. */
  const remove = async (sessionId: string): Promise<TuiManagerFailure | undefined> => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // A restart in flight is cancelled from here on: it re-checks the tombstone after each await (see `restart`).
    deleting.add(sessionId);
    try {
      await adapter.killSessionQuiet(tmuxNameOf(sessionId));
    } catch (e) {
      deleting.delete(sessionId);
      return { code: "delete_failed", message: String((e as { message?: string }).message ?? e) };
    }
    try {
      // tmux is gone: no more frames can arrive for this session, and the record leaves the map before any cleanup.
      dropRuntime(rec);
      records.delete(sessionId);
      commit();
    } finally {
      deleting.delete(sessionId);
    }
    // Best-effort cleanup of the files: a failure here (a locked FIFO) never fails or half-applies the delete.
    try {
      rmSync(fifoPath(o.stateDir, sessionId), { force: true });
    } catch {
      // A locked FIFO (or a folder left there) never fails the delete: the record is already gone (best-effort cleanup).
    }
    try {
      removeSettings(settingsFileOf(sessionId));
    } catch {
      // Same for the settings file (best-effort cleanup; the operator can remove a leftover by hand).
    }
    broadcast({ type: "sessions.changed", deleted: sessionId });
  };

  /** A1: closes a running session on purpose. The tmux session is killed and the runtime stopped, but the record and row
   *  stay as `exited` (the one exit path broadcasts `tui.state` and commits); the session is restartable and its Claude Code
   *  Transcript is untouched (C5). Distinct from delete, which removes the record. */
  const closeSession = async (sessionId: string): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    if (rec.state !== "running") return { code: "not_running", message: `TUI session ${sessionId} is not running` };
    try {
      await adapter.killSessionQuiet(tmuxNameOf(sessionId));
    } catch (e) {
      // tmux may still hold the session: keep it running (the runtime, poll and listeners are untouched) so the operator
      // can try again rather than seeing an exited row over a live pane.
      return { code: "tmux_failed", message: String((e as { message?: string }).message ?? e) };
    }
    // The poll may have won the race while the kill awaited: markExited is idempotent and keeps its exit code.
    markExited(rec);
    broadcast({ type: "sessions.changed" });
    return { session: row(rec) };
  };

  // ---- Restart (plan Q4) --------------------------------------------------------------------------------------------------

  /** True once the session was deleted (its tombstone or its record removal): a restart still awaiting must not revive it. */
  const goneNow = (sessionId: string) => deleting.has(sessionId) || !records.has(sessionId);

  const restart = async (sessionId: string, { fresh = false } = {}): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (closed) return { code: "tmux_failed", message: "the daemon is shutting down" };
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    if (rec.state !== "exited") return { code: "not_exited", message: `TUI session ${sessionId} is running; close it inside the terminal instead` };
    if (!cwdOk(rec.cwd)) return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${rec.cwd}` };
    const bin = o.claudeBin?.();
    if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude CLI at ${bin ?? "(unset)"} is missing` };
    if (await adapter.missing()) return goneNow(sessionId) ? deletedUnder() : { code: "tmux_missing", message: tmuxMissingMessage() };
    if (goneNow(sessionId)) return deletedUnder();
    // The resume target is transcript reality (Q5): the newest transcript within the floor wins (a `/clear` typed just
    // before the exit), else the stored id only when its file exists, else a fresh conversation.
    // At restart no CLI is alive for this pane, but an SDK sibling in the same folder may hold the newest transcript:
    // such a conversation is never the resumed target (M1 review #3).
    const target = transcript && o.projectsDir
      ? await resumeTarget({
          projectsDir: o.projectsDir,
          cwd: rec.cwd,
          stored: rec.claudeSessionId,
          fresh,
          createdAt: rec.createdAt,
          held: (id) => transcript.heldByAny(rec.cwd, id),
          claimed: (id) => !!otherOwner(id, rec),
        })
      : fresh
        ? { claudeSessionId: randomUUID(), resumed: false as const, reason: "fresh" as const }
        : { claudeSessionId: rec.claudeSessionId, resumed: true as const, reason: "stored" as const };
    if (goneNow(sessionId)) return deletedUnder();
    if (target.reason === "no-file") console.warn(`tui ${sessionId}: no transcript for the stored Claude Session ID; starting a new conversation`);
    const tmuxName = tmuxNameOf(sessionId);
    // Before anything touches the same-named tmux session: the old runtime (FIFO reader, Attach PTY, poll) is gone, so a
    // second reader/PTY can never overlap the new session (M1 review #6). Normally the exit path already dropped it.
    dropRuntime(rec);
    // M2: reuse the persisted token (a browser tab and the running CLI stay in sync), re-inject before the CLI starts.
    ensureToken(rec);
    const injected = injectSettings(rec);
    try {
      await adapter.ensureConfig();
      // A leftover tombstone (exited before a reconcile, or a failed kill) holds the name: cleaned first.
      await adapter.killSessionQuiet(tmuxName);
      await adapter.newSession(
        tmuxName,
        rec.cwd,
        120,
        36,
        startCommand({ cwd: rec.cwd, claudeBin: bin, sessionId: target.claudeSessionId, resume: target.resumed ? target.claudeSessionId : undefined, ...(injected && { settingsFile: settingsFileOf(sessionId) }) }),
      );
      // A delete ran while the tmux session was being started: kill it, leave no record, runtime, FIFO or settings behind.
      if (goneNow(sessionId)) {
        await adapter.killSessionQuiet(tmuxName).catch(() => {});
        return deletedUnder();
      }
    } catch (err) {
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
    try {
      await ensureFifo(fifoPath(o.stateDir, sessionId));
      await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
      await adapter.setSessionOptions(tmuxName);
      rec.claudeSessionId = target.claudeSessionId;
      rec.state = "running";
      rec.exited = false;
      rec.exitCode = undefined;
      rec.exitedAt = undefined;
      // M2: a new runtime starts with a clean reducer and hook health. A fresh conversation also resets the title and
      // drops any adopted /clear path; a resume keeps them.
      clearTimeout(rec.cardTimer);
      clearTimeout(rec.hookExitTimer);
      clearTimeout(rec.hookHealthTimer);
      rec.cardTimer = rec.hookExitTimer = rec.hookHealthTimer = undefined;
      rec.live = initialHookState();
      rec.hookExited = false;
      rec.hooks = injected ? "unknown" : "degraded";
      if (goneNow(sessionId)) {
        dropRuntime(rec);
        await adapter.killSessionQuiet(tmuxName).catch(() => {});
        return deletedUnder();
      }
      if (fresh && !rec.userTitle) {
        rec.name = defaultName(rec.cwd);
        rec.titleAdopted = false;
        rec.transcriptPath = undefined;
      }
      commit();
      await startRuntime(rec);
    } catch (err) {
      try {
        await adapter.killSession(tmuxName);
      } catch {}
      // Still the pre-restart exited row: its exitedAt/exitCode are the real ones (a failed restart does not age it).
      rec.state = "exited";
      rec.exited = true;
      commit();
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    }
    broadcastState(rec);
    broadcast({ type: "sessions.changed" });
    startTranscriptPoll();
    return { session: row(rec) };
  };

  // ---- M2: transcript request and hook-settings handoff ---------------------------------------------------------------

  /** The read-only timeline page of one record (the panel's request/reply; the transcript file is the store, C5). */
  const transcriptOf = async (sessionId: string, opts: { before?: string; limit?: number } = {}): Promise<TuiTranscriptResult | TuiManagerFailure> => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // The wire's bad_request is answered even when no reader is configured (tests and a hookless build).
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > TUI_TRANSCRIPT_PARTS_MAX)) return { code: "bad_request", message: `limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}` };
    if (opts.before !== undefined && typeof opts.before !== "string") return { code: "bad_request", message: "before must be a part id" };
    if (!reader) return { parts: [] };
    const file = resolveTranscriptPath(rec);
    if (!file) return { parts: [] };
    try {
      const result = await reader.page({ file, id: rec.claudeSessionId, cwd: rec.cwd }, opts);
      // The title is only ever taken from this record's own conversation.
      if (basename(file) === `${rec.claudeSessionId}.jsonl`) adoptTitle(rec, result.title);
      return result;
    } catch (e) {
      if ((e as { code?: string }).code === "bad_request") return { code: "bad_request", message: (e as Error).message };
      return { parts: [] };
    }
  };

  /** After `listen` (and after the startup reconcile restored the records): the real port exists, so every record's
   *  settings are (re)written with the current URL. A live pane that started on another port keeps its old URL until it
   *  is restarted; the health timer then degrades it. Deferred until `start()` applies: the listening event can fire
   *  while the async reconcile is still probing tmux, and sweeping then would delete every live session's settings. */
  const applySettings = () => {
    if (closed) return;
    let changed = false;
    for (const rec of records.values()) {
      if (ensureToken(rec)) changed = true;
      // Every record keeps its settings (a restart reuses token/path); only a running one arms the health window.
      const injected = injectSettings(rec);
      if (rec.state !== "running" || rec.exited) continue;
      rec.hooks = injected ? "unknown" : "degraded";
      if (injected) armHealth(rec);
      else broadcastState(rec);
    }
    if (changed) commit();
    sweepSettings();
  };

  const hooksReady = () => {
    if (closed) return;
    if (started) void started.then(applySettings, applySettings);
    else applySettings();
  };

  const close = () => {
    // Graceful stop only (server.close, stopAll): at most stops our pollers, FIFO readers and Attach PTYs; never
    // kill-session (C3). A signal does not run this: every transition calls commit() synchronously, so the file is
    // always last-good; the tmux server is detached and survives (the running Attach PTY child included).
    if (closed) return;
    for (const rec of records.values()) {
      clearTimers(rec);
      rec.runtime?.close();
    }
    clearInterval(drift);
    drift = undefined;
    clearInterval(transcriptPoll);
    transcriptPoll = undefined;
    reader?.drop();
    // Save while `closed` is still false, then fence every async continuation out (a drift tick or reconcile in
    // flight would otherwise save the now-empty records, M1 review #5).
    commit();
    closed = true;
    records.clear();
  };

  /** At process exit a Ctrl-C on the Attach PTYs outlives us: end them, keep every tmux session (C3). The registry is
   *  last-good already (every transition commits); the save here can still land before the exit. */
  const closeProcess = () => {
    if (closed) return; // a graceful close already saved the registry; an empty overwrite here would lose the rows
    for (const rec of records.values()) rec.runtime?.close();
    commit();
  };

  return {
    adapter,
    create,
    attach,
    detach,
    detachAll,
    terminal,
    list: () => [...records.values()].map(row),
    hook,
    transcript: transcriptOf,
    hooksReady,
    sessionCwd: (sessionId) => record(sessionId)?.cwd,
    start,
    ready,
    restart,
    closeSession,
    rename,
    delete: remove,
    onFifoChunk: (sessionId, chunk) => record(sessionId)?.runtime?.onFifoChunk(chunk),
    close,
    closeProcess,
  };
}
