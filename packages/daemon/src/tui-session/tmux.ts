// The tmux contract of the TUI Session mode (DESIGN section 7, ADR-0002): every command is an argv array (never a
// string-concatenated command, C9); the runner it is handed to is injected so tests assert exact argv and stdout parsing
// without spawning tmux (C11). Socket and config file come from the caller (<stateDir>/tmux.sock, <configDir>/tmux.conf).
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { quote } from "./quote.ts";

/** One `ccui_*` tmux session as the reconcile probe reads it: its pane is alive, its exit code, its cwd, its command. */
export type PaneProbe = { dead: boolean; exitCode?: number; cwd: string; command: string };

/** The startup reconcile probe: every session name and the pane of each `ccui_*` one. */
export type ReconcileProbe = { names: string[]; panes: Map<string, PaneProbe> };

/** One tmux run: its exit status and captured output. */
export type TmuxRun = { status: number; stdout: string; stderr: string };

/** Runs one tmux command (argv). Injected in tests; the default spawns tmux detached (daemon exit must not kill it, C3). */
export type TmuxRunner = (argv: string[]) => Promise<TmuxRun>;

/** A tmux failure as the wire sees it: `code` is a wire error code (the tui.create comment lists them), `message` is for the user. */
export type TmuxError = { code: string; message: string };

export type TmuxAdapterOptions = {
  /** The tmux server socket (<stateDir>/tmux.sock). */
  socket: string;
  /** Server config file (<configDir>/tmux.conf); passed with -f. */
  configFile?: string;
  /** The tmux binary; default "tmux" on PATH (C12: absent tmux is reported, not worked around). */
  tmuxBin?: string;
  /** Injected command runner (tests); default spawns tmux. */
  run?: TmuxRunner;
};

/** The default runner: one detached tmux process; a missing binary reports status 127 like a shell would. */
const spawnRunner: TmuxRunner = (argv) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    const done = (status: number) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout, stderr });
    };
    child.on("error", (err) => done((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1));
    child.on("close", (status) => done(status ?? 1));
  });

/** The adapter's methods (DESIGN section 7 command table + the missing probe). */
export type TmuxAdapter = ReturnType<typeof createTmuxAdapter>;

/** The tmux server config (DESIGN section 7): written 0600 at `<configDir>/tmux.conf` when missing or different. */
export const TMUX_CONF = `set -s terminal-overrides ",xterm-256color:smcup@:rmcup@"
set -g history-limit 10000
set -g default-terminal "xterm-256color"
set -g focus-events on
`;

/** The session options applied right after new-session (DESIGN section 7): one set call, tmux server scope. */
export const TMUX_SESSION_OPTS = ["status", "off", "mouse", "off", "remain-on-exit", "on", "focus-events", "on", "window-size", "latest"];

/** Fail-fast copy for a host without tmux (A6, C12): the install command per package manager, never a silent downgrade. */
export const tmuxMissingMessage = (): string =>
  "tmux is not installed; install it to run TUI sessions (Debian/Ubuntu: sudo apt install tmux; Fedora/RHEL: sudo dnf install tmux; Arch: sudo pacman -S tmux; macOS: brew install tmux).";

/** A failed tmux run as the wire code it maps to (DESIGN section 4.2): a taken socket is not a missing binary, a dead server
 * answers like a gone session, anything else is a generic tmux failure. */
const failOf = (run: TmuxRun): TmuxError => {
  const text = `${run.stderr}\n${run.stdout}`.trim();
  if (/already exists|already in use|address already in use|failed to connect to server/i.test(text)) return { code: "port_in_use", message: text || "tmux socket is taken" };
  // "error connecting ... No such file or directory": no socket yet, i.e. the server never started (reconcile: no sessions).
  if (/no server running|error connecting|can't find session|unknown session|can't find pane|no such session/i.test(text)) return { code: "session_not_found", message: text || "no such tmux session" };
  return { code: "tmux_failed", message: text || `tmux exited ${run.status}` };
};

/** One entry of the DESIGN section 7 command table. */
export function createTmuxAdapter(o: TmuxAdapterOptions) {
  const bin = o.tmuxBin ?? "tmux";
  const run = o.run ?? spawnRunner;
  /** Every command addresses this daemon's server: socket, then config file. */
  const base = () => [bin, "-S", o.socket, ...(o.configFile ? ["-f", o.configFile] : [])];
  /** Runs one command word; a failed tmux run is a typed TmuxError, never a raw throw (handlers answer via r.fail). */
  const exec = async (words: string[]): Promise<string> => {
    const res = await run([...base(), ...words]);
    if (res.status !== 0) throw failOf(res);
    return res.stdout;
  };

  return {
    /** tmux is installed and runnable (the server itself starts lazily with the first session, ADR-0002). */
    async missing(): Promise<boolean> {
      try {
        const res = await run([bin, "-V"]);
        return res.status === 127 || /enoent/i.test(`${res.stderr}`);
      } catch {
        return true;
      }
    },
    /** DESIGN section 6.1: a detached tmux session `name` in `cwd` at `cols` x `rows` running `command`. */
    async newSession(name: string, cwd: string, cols: number, rows: number, command: string): Promise<void> {
      await exec(["new-session", "-d", "-s", name, "-c", cwd, "-x", String(cols), "-y", String(rows), command]);
    },
    /** False when the session is gone (has-session exits 1); any other failure is rethrown as its wire code. */
    async hasSession(name: string): Promise<boolean> {
      try {
        await exec(["has-session", "-t", name]);
        return true;
      } catch (e) {
        if ((e as TmuxError).code === "session_not_found") return false;
        throw e;
      }
    },
    /** Under the Attach PTY (DESIGN section 6.2): the adapter builds the argv, M0 owns the PTY. */
    attachSession(name: string): string[] {
      return ["attach-session", "-t", name];
    },
    /** The Attach PTY's full argv (the socket/config base + attach-session): handed to node-pty, not run(). */
    attachArgv(name: string): string[] {
      return [...base(), "attach-session", "-t", name];
    },
    /** The session options of DESIGN section 7, set right after new-session (one option per call). */
    async setSessionOptions(name: string): Promise<void> {
      for (let i = 0; i < TMUX_SESSION_OPTS.length; i += 2) await exec(["set", "-g", TMUX_SESSION_OPTS[i]!, TMUX_SESSION_OPTS[i + 1]!]);
    },
    /** Writes `<configDir>/tmux.conf` (0600) when missing or different; `-f` of every command needs it to exist. */
    async ensureConfig(): Promise<void> {
      const text = TMUX_CONF;
      try {
        if (existsSync(o.configFile ?? "") && readFileSync(o.configFile!, "utf8") === text) return;
      } catch {}
      writeFileSync(o.configFile ?? "", text, { mode: 0o600 });
    },
    /** pipe-pane into the FIFO, then RingBuffer (DESIGN section 6.1). */
    pipePane(name: string, fifo: string): string[] {
      return ["pipe-pane", "-t", name, "-o", `exec cat > ${quote(fifo)}`];
    },
    async unpipePane(name: string): Promise<void> {
      await exec(["pipe-pane", "-t", name]);
    },
    /** pipe-pane into the FIFO, then RingBuffer (DESIGN section 6.1): the words of pipePane, run. */
    async runPipePane(name: string, fifo: string): Promise<void> {
      await exec(["pipe-pane", "-t", name, "-o", `exec cat > ${quote(fifo)}`]);
    },
    /** One display-message read (DESIGN section 6.3): width, height, dead, exit status, cwd (the cwd may contain spaces). */
    async inspect(name: string): Promise<{ width: number; height: number; dead: boolean; deadStatus: string; cwd: string }> {
      const tpl = "#{window_width} #{window_height} #{pane_dead} #{pane_dead_status} #{pane_current_path}";
      const out = await exec(["display-message", "-t", name, "-p", tpl]);
      // tmux collapses empty fields: a live pane with no status is "80 24 0  /cwd" (the 4th field is the path), a dead
      // pane "120 36 1 0" (status, no path), and a signal-killed pane "80 24 1" (three fields: dead, no status/path).
      const parts = out.trim().split(/\s+/);
      if (parts.length < 3) throw { code: "tmux_failed", message: `unexpected tmux output: ${out.trim()}` } as TmuxError;
      const rest = parts.slice(3);
      const hasStatus = rest[0] !== undefined && /^-?\d+$/.test(rest[0]);
      return {
        width: Number(parts[0]),
        height: Number(parts[1]),
        // tmux formats pane_dead as 0/1 (`true` is accepted for a fake/formatted source).
        dead: parts[2] === "1" || parts[2] === "true",
        deadStatus: hasStatus ? rest[0]! : "",
        cwd: (hasStatus ? rest.slice(1) : rest).join(" "),
      };
    },
    /** The registry's session names (startup reconcile, ADR-0002): one per line. */
    async listSessions(): Promise<string[]> {
      return (await exec(["list-sessions", "-F", "#{session_name}"])).split("\n").map((l) => l.trim()).filter(Boolean);
    },
    /** The startup reconcile's one round (ADR-0002): list-sessions, then one display-message per `ccui_*` name. A gone name between the
     *  two calls is no data for that name; a server that is not running is an empty result, not an error. */
    async reconcileProbe(): Promise<ReconcileProbe> {
      let names: string[];
      try {
        names = (await exec(["list-sessions", "-F", "#{session_name}"])).split("\n").map((l) => l.trim()).filter(Boolean);
      } catch (e) {
        if ((e as TmuxError).code === "session_not_found") return { names: [], panes: new Map() };
        throw e;
      }
      const panes = new Map<string, PaneProbe>();
      const tpl = "#{pane_dead} #{pane_dead_status} #{pane_current_path} #{pane_current_command}";
      for (const name of names) {
        if (!name.startsWith("ccui_")) continue;
        let out: string;
        try {
          out = await exec(["display-message", "-t", name, "-p", tpl]);
        } catch (e) {
          if ((e as TmuxError).code === "session_not_found") continue; // gone between the list and the read
          throw e;
        }
        // dead, then an exit status or the start of the path (empty status collapses to one space: "0  /work/repo"). A
        // signal-killed pane is the bare "1": dead, no status, no path — still a tombstone to clean.
        const text = out.trim();
        const m = text.match(/^(\S+)(?:\s+(\d+))?(?:\s*(.*))?$/);
        if (!m) continue;
        const [d, status, rest] = [m[1]!, m[2], m[3] ?? ""];
        const tail = rest.match(/^(.*?)\s+(\S+)$/);
        panes.set(name, {
          dead: d === "1" || d === "true",
          exitCode: status && /^\d+$/.test(status) ? Number(status) : undefined,          cwd: tail ? tail[1]! : rest,
          command: tail ? tail[2]! : "",
        });
      }
      return { names, panes };
    },
    /** kill-session that treats a session already gone as success (reconcile cleanup, restart's stale tombstone). */
    async killSessionQuiet(name: string): Promise<void> {
      try {
        await exec(["kill-session", "-t", name]);
      } catch (e) {
        if ((e as TmuxError).code !== "session_not_found") throw e;
      }
    },
    /** Replay backfill when the RingBuffer is short (DESIGN section 6.3), escape sequences as the pane holds them. */
    async capturePane(name: string): Promise<string> {
      return exec(["capture-pane", "-t", name, "-p", "-e"]);
    },
    async killSession(name: string): Promise<void> {
      await exec(["kill-session", "-t", name]);
    },
  };
}

/** DESIGN section 7 start command: the login shell in `cwd` running `claude` with a fresh or resumed Claude Session ID;
 * every interpolated value goes through quote() (C9). `resume: true` or a Claude Session ID resumes that conversation
 * (`--resume`); absent or "new" starts `--session-id <sessionId>`.
 * The inner script is built first and quoted exactly once as the `-c` argument: quote() of a value inside single quotes
 * cannot nest (a `'` closes the quoting), so the values are quoted inside the script and the script itself is quoted. */
export const startCommand = ({
  cwd,
  claudeBin,
  sessionId,
  resume,
  settingsFile,
}: {
  cwd: string;
  claudeBin: string;
  sessionId: string;
  /** `true` or a Claude Session ID: resume that conversation (`--resume`); absent or "new": start `--session-id <sessionId>`. */
  resume?: string | boolean;
  /** M2: the per-session hook settings file, merged by the CLI (`--settings`). */
  settingsFile?: string;
}): string => {
  const resumed = resume === true || (typeof resume === "string" && resume !== "new");
  const settings = settingsFile ? `--settings ${quote(settingsFile)} ` : "";
  const script = `cd ${quote(cwd)} && exec ${quote(claudeBin)} ${settings}${resumed ? `--resume ${quote(sessionId)}` : `--session-id ${quote(sessionId)}`}`;
  return `unset PATH; exec "$SHELL" -lic ${quote(script)}`;
};
