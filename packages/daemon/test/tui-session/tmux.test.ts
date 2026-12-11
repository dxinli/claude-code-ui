// @module-tag user-visible
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { quote } from "../../src/tui-session/quote.ts";
import { createTmuxAdapter, startCommand, tmuxMissingMessage, TMUX_CONF, TMUX_SESSION_OPTS, type TmuxError, type TmuxRunner } from "../../src/tui-session/tmux.ts";





// POSIX-only assertions (shell syntax, $SHELL execution); skipped on Windows (C12: the MVP is WSL/Linux).
const posix = process.platform !== "win32";

// DESIGN section 7 command table with a fake runner: no tmux runs in CI (C11). The runner records the exact argv it is
// given and answers canned output, so command shape and stdout parsing are both asserted.
const setup = (run: TmuxRunner) => createTmuxAdapter({ socket: "/state/tmux.sock", configFile: "/conf/tmux.conf", tmuxBin: "tmux", run });

/** A runner that records argv and answers `answer` for every command. */
const recording = (answer: { status: number; stdout?: string; stderr?: string } = { status: 0, stdout: "" }) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
  };
  return { calls, run };
};

const boom = (code: string, message: string): TmuxError => ({ code, message });

describe("tmux adapter command shapes (DESIGN section 7)", () => {
  it("new-session addresses the daemon's socket and config, with the quoted start command last", async () => {
    const r = recording();
    const a = setup(r.run);
    await a.newSession("ccui_1", "/home/me/repo", 120, 36, "cmd");
    expect(r.calls[0]).toEqual(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "new-session", "-d", "-s", "ccui_1", "-c", "/home/me/repo", "-x", "120", "-y", "36", "cmd"]);
  });

  it("has-session, attach argv, pipe-pane, capture-pane and kill-session take the session target", async () => {
    const r = recording();
    const a = setup(r.run);
    expect(await a.hasSession("ccui_1")).toBe(true);
    expect(a.attachArgv("ccui_1")).toEqual(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "attach-session", "-t", "ccui_1"]);
    await a.runPipePane("ccui_1", "/state/ccui_1.fifo");
    expect(await a.capturePane("ccui_1")).toBe("");
    await a.killSession("ccui_1");
    expect(r.calls.map((c) => c[5])).toEqual(["has-session", "pipe-pane", "capture-pane", "kill-session"]);
    expect(r.calls.find((c) => c.includes("pipe-pane"))!.at(-1)).toBe("exec cat > '/state/ccui_1.fifo'");
    expect(r.calls.every((c) => c[0] === "tmux" && c[1] === "-S" && c[2] === "/state/tmux.sock")).toBe(true);
  });

  it("without a config file the commands carry the socket only", async () => {
    const calls: string[][] = [];
    const a = createTmuxAdapter({ socket: "/s.sock", run: async (argv) => (calls.push(argv), { status: 0, stdout: "", stderr: "" }) });
    await a.newSession("ccui_1", "/w", 80, 24, "cmd");
    expect(calls[0]).toEqual(["tmux", "-S", "/s.sock", "new-session", "-d", "-s", "ccui_1", "-c", "/w", "-x", "80", "-y", "24", "cmd"]);
  });
});

describe("tmux adapter output parsing", () => {
  it("inspect reads width, height, dead, exit status and the cwd (cwd with spaces stays one value)", async () => {
    const a = setup(recording({ status: 0, stdout: "120 36 false 0 /home/me/my repo\n" }).run);
    expect(await a.inspect("ccui_1")).toEqual({ width: 120, height: 36, dead: false, deadStatus: "0", cwd: "/home/me/my repo" });
  });

  it("inspect of a dead pane whose path is empty is not garbage: dead, its code, no cwd", async () => {
    // tmux collapses the empty path, so a dead pane's line ends after the status ("120 36 1 0").
    const a = setup(recording({ status: 0, stdout: "120 36 1 0\n" }).run);
    expect(await a.inspect("ccui_1")).toEqual({ width: 120, height: 36, dead: true, deadStatus: "0", cwd: "" });
  });

  it("list-sessions reads one session name per line", async () => {
    const a = setup(recording({ status: 0, stdout: "ccui_1\nccui_2\n\n" }).run);
    expect(await a.listSessions()).toEqual(["ccui_1", "ccui_2"]);
  });

  it("garbage from display-message is a typed tmux failure, not a parse crash", async () => {
    const a = setup(recording({ status: 0, stdout: "nope\n" }).run);
    await expect(a.inspect("ccui_1")).rejects.toEqual(boom("tmux_failed", "unexpected tmux output: nope"));
  });
});

describe("tmux adapter error mapping (DESIGN section 4.2)", () => {
  it("a missing binary reports tmux_missing and nothing else runs", async () => {
    const r = recording({ status: 127, stderr: "tmux: command not found\n" });
    const a = setup(r.run);
    expect(await a.missing()).toBe(true);
    expect(r.calls).toEqual([["tmux", "-V"]]);
    // A6: the user is told how to install it (the per-package-manager command), never left with a silent failure.
    expect(tmuxMissingMessage()).toContain("sudo apt install tmux");
    expect(tmuxMissingMessage()).toContain("sudo dnf install tmux");
    expect(tmuxMissingMessage()).toContain("sudo pacman -S tmux");
    expect(tmuxMissingMessage()).toContain("brew install tmux");
  });

  it("a taken socket maps to port_in_use, a dead server to session_not_found", async () => {
    const a = setup(recording({ status: 1, stderr: "open /state/tmux.sock: address already in use\n" }).run);
    await expect(a.newSession("ccui_1", "/w", 80, 24, "cmd")).rejects.toEqual(boom("port_in_use", "open /state/tmux.sock: address already in use"));

    const b = setup(recording({ status: 1, stderr: "no server running on /state/tmux.sock\n" }).run);
    await expect(b.newSession("ccui_1", "/w", 80, 24, "cmd")).rejects.toEqual(boom("session_not_found", "no server running on /state/tmux.sock"));
  });

  it("has-session of a gone session is false, not an error; another failure keeps its code", async () => {
    const gone = setup(recording({ status: 1, stderr: "can't find session: ccui_1\n" }).run);
    expect(await gone.hasSession("ccui_1")).toBe(false);
    const dead = setup(recording({ status: 1, stderr: "permission denied\n" }).run);
    await expect(dead.hasSession("ccui_1")).rejects.toEqual(boom("tmux_failed", "permission denied"));
  });

  it("an unclassified failure maps to tmux_failed with tmux's message for the user", async () => {
    const a = setup(recording({ status: 1, stderr: "some other failure\n" }).run);
    await expect(a.newSession("ccui_1", "/w", 80, 24, "cmd")).rejects.toEqual(boom("tmux_failed", "some other failure"));
  });
});

describe("tmux start command (DESIGN section 7)", () => {
  it("quotes the whole -c script once; a resumed session passes --resume, a new one --session-id", () => {
    const cmd = startCommand({ cwd: "/home/me/repo", claudeBin: "/usr/bin/claude", sessionId: "abc", resume: "new" });
    // The design's shape: the login shell runs the script as one quoted -c argument.
    expect(cmd.startsWith(`unset PATH; exec "$SHELL" -lic `)).toBe(true);
    expect(cmd.endsWith("'")).toBe(true);
    // Balanced single quotes: an odd count is the "unterminated quote" failure this guards against.
    expect((cmd.match(/'/g) ?? []).length % 2).toBe(0);
    expect(cmd).toContain("--session-id");
    expect(startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "last" })).toContain("--resume");
    expect(startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "last" })).not.toContain("--session-id");
  });

  it.runIf(posix)("sh -n accepts the command: plain cwd, cwd with a space, cwd with an apostrophe", () => {
    // The regression this guards: an odd number of single quotes made sh reject the command ("unterminated quote"),
    // so no TUI session could ever start.
    for (const cwd of ["/home/me/repo", "/home/me/my repo", "/home/me/it's/repo"]) {
      const cmd = startCommand({ cwd, claudeBin: "/usr/bin/claude", sessionId: "abc", resume: "new" });
      expect(spawnSync("/bin/sh", ["-n", "-c", cmd], { encoding: "utf8" }).status).toBe(0);
    }
  });

  it("passes --settings before --session-id/--resume, quoting the path", () => {
    const settingsFile = "/state/settings/session.json";
    const fresh = startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "new", settingsFile });
    expect(fresh).toContain("--settings");
    expect(fresh).toContain(settingsFile);
    expect(fresh.indexOf("--settings")).toBeLessThan(fresh.indexOf("--session-id"));
    const resumed = startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "s1", settingsFile });
    expect(resumed.indexOf("--settings")).toBeLessThan(resumed.indexOf("--resume"));
    // A state dir with an apostrophe stays one shell word inside the outer -c script.
    const tricky = startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "new", settingsFile: "/state/settings/it's/session.json" });
    if (posix) for (const cmd of [fresh, resumed, tricky]) expect(spawnSync("/bin/sh", ["-n", "-c", cmd], { encoding: "utf8" }).status).toBe(0);
  });

  it.runIf(posix)("the login shell receives -l -i -c and the exact script, resume included", () => {
    // The whole point of quoting the script once: $SHELL's argv is the script verbatim, whatever quotes it holds.
    const dir = mkdtempSync(join(tmpdir(), "tui-start-"));
    try {
      const argvFile = join(dir, "argv");
      writeFileSync(join(dir, "fake-shell"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\n`);
      chmodSync(join(dir, "fake-shell"), 0o700);
      const res = spawnSync("/bin/sh", ["-c", startCommand({ cwd: "/home/me/repo", claudeBin: "/usr/bin/claude", sessionId: "abc", resume: "new" })], {
        env: { SHELL: join(dir, "fake-shell"), PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      // One word "-lic" (sh reads it as -l -i -c) and the script verbatim: the quoting is what is under test.
      expect(readFileSync(argvFile, "utf8").split("\n").filter(Boolean)).toEqual([
        "-lic",
        "cd '/home/me/repo' && exec '/usr/bin/claude' --session-id 'abc'",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(posix)("an apostrophe in the claude path or session id reaches claude literally, not as shell", () => {
    // C9: a folder or path named with an apostrophe must not run as shell. The script passes quote()'s escaping
    // through; the shell parsing the script must see the values verbatim.
    const dir = mkdtempSync(join(tmpdir(), "tui-start-"));
    try {
      const argvFile = join(dir, "claude-argv");
      writeFileSync(join(dir, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\n`);
      chmodSync(join(dir, "claude"), 0o700);
      const cmd = startCommand({ cwd: dir, claudeBin: join(dir, "claude"), sessionId: "a'b", resume: "new" });
      // First the -c script lands verbatim on $SHELL's argv, then the script itself runs claude with the values.
      const shellFile = join(dir, "shell-argv");
      writeFileSync(join(dir, "fake-shell"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(shellFile)}\n`);
      chmodSync(join(dir, "fake-shell"), 0o700);
      expect(spawnSync("/bin/sh", ["-c", cmd], { env: { SHELL: join(dir, "fake-shell"), PATH: "/usr/bin:/bin" }, encoding: "utf8" }).status).toBe(0);
      const script = readFileSync(shellFile, "utf8").split("\n").filter(Boolean)[1];
      expect(script).toBe(`cd ${quote(dir)} && exec ${quote(join(dir, "claude"))} --session-id 'a'\\''b'`);
      expect(spawnSync("/bin/sh", ["-c", script!], { env: { PATH: dir }, encoding: "utf8" }).status).toBe(0);
      // "$@" carries the arguments after argv[0] (the claude path exec set): the id arrives verbatim.
      expect(readFileSync(argvFile, "utf8").split("\n").filter(Boolean)).toEqual(["--session-id", "a'b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tmux server config and session options (DESIGN section 7)", () => {
  it("TMUX_CONF carries the server options and ensureConfig writes it 0600 once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-conf-"));
    try {
      expect(TMUX_CONF).toContain('set -s terminal-overrides ",xterm-256color:smcup@:rmcup@"');
      expect(TMUX_CONF).toContain("set -g history-limit 10000");
      expect(TMUX_CONF).toContain('set -g default-terminal "xterm-256color"');
      expect(TMUX_CONF).toContain("set -g focus-events on");
      const file = join(dir, "tmux.conf");
      const a = createTmuxAdapter({ socket: "/s", configFile: file, run: async () => ({ status: 0, stdout: "", stderr: "" }) });
      await a.ensureConfig();
      expect(readFileSync(file, "utf8")).toBe(TMUX_CONF);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // The same content is not rewritten; a different file is.
      await a.ensureConfig();
      writeFileSync(file, "set -g status\n");
      await a.ensureConfig();
      expect(readFileSync(file, "utf8")).toBe(TMUX_CONF);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("attachArgv is the full argv under the Attach PTY, setSessionOptions one set call", async () => {
    const r = recording();
    const a = setup(r.run);
    expect(a.attachArgv("ccui_1")).toEqual(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "attach-session", "-t", "ccui_1"]);
    await a.setSessionOptions("ccui_1");
    // One option per set call, in the DESIGN's order (tmux rejects several options in one invocation).
    expect(r.calls.filter((c) => c.includes("set"))).toEqual(
      TMUX_SESSION_OPTS.reduce<string[][]>((acc, k, i) => (i % 2 === 0 ? (acc.push(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "set", "-g", k, TMUX_SESSION_OPTS[i + 1]!]), acc) : acc), []),
    );
  });
});

describe("tmux adapter is deterministic under injection", () => {
  it("answers missing() false when the binary runs", async () => {
    const a = setup(recording({ status: 0, stdout: "tmux 3.4\n" }).run);
    expect(await a.missing()).toBe(false);
  });
  it("runs every command through the injected runner, in order", async () => {
    const r = recording();
    const a = setup(r.run);
    await a.newSession("ccui_1", "/w", 80, 24, "cmd");
    await a.hasSession("ccui_1");
    await a.unpipePane("ccui_1");
    expect(r.calls).toHaveLength(3);
  });
});

describe("startup reconcile primitives (M1)", () => {
  it("reconcileProbe lists the names, then reads each ccui_* pane (dead, code, cwd with spaces, command last)", async () => {
    const calls: string[][] = [];
    const run: TmuxRunner = async (argv) => {
      calls.push(argv);
      if (argv.includes("list-sessions")) return { status: 0, stdout: "work\nccui_1\nccui_2\n", stderr: "" };
      const name = argv[argv.indexOf("-t") + 1];
      return { status: 0, stdout: name === "ccui_1" ? "1 7 /home/me/my repo sleep\n" : "0   /work/repo claude\n", stderr: "" };
    };
    const a = setup(run);
    const probe = await a.reconcileProbe();
    expect(probe.names).toEqual(["work", "ccui_1", "ccui_2"]);
    expect(probe.panes.get("ccui_1")).toEqual({ dead: true, exitCode: 7, cwd: "/home/me/my repo", command: "sleep" });
    // A live pane has no exit code (the empty pane_dead_status field).
    expect(probe.panes.get("ccui_2")).toEqual({ dead: false, exitCode: undefined, cwd: "/work/repo", command: "claude" });
    // A foreign session is listed but never probed (ADR-0002: only ccui_*).
    expect(calls.filter((c) => c.includes("display-message")).length).toBe(2);
    expect(calls[0]).toEqual(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "list-sessions", "-F", "#{session_name}"]);
    expect(calls[1]).toEqual(["tmux", "-S", "/state/tmux.sock", "-f", "/conf/tmux.conf", "display-message", "-t", "ccui_1", "-p", "#{pane_dead} #{pane_dead_status} #{pane_current_path} #{pane_current_command}"]);
  });

  it("reconcileProbe reads a dead pane with no path/command as a tombstone (two fields)", async () => {
    const run: TmuxRunner = async (argv) =>
      argv.includes("list-sessions") ? { status: 0, stdout: "ccui_1\n", stderr: "" } : { status: 0, stdout: "1 0\n", stderr: "" };
    expect((await setup(run).reconcileProbe()).panes.get("ccui_1")).toEqual({ dead: true, exitCode: 0, cwd: "", command: "" });
  });

  it("reconcileProbe of a server with no sessions, or a name gone between the list and the read, is no data", async () => {
    const none = setup(recording({ status: 1, stderr: "no server running on /state/tmux.sock\n" }).run);
    expect(await none.reconcileProbe()).toEqual({ names: [], panes: new Map() });
    const run: TmuxRunner = async (argv) =>
      argv.includes("list-sessions") ? { status: 0, stdout: "ccui_1\n", stderr: "" } : { status: 1, stdout: "", stderr: "can't find session: ccui_1\n" };
    expect(await setup(run).reconcileProbe()).toEqual({ names: ["ccui_1"], panes: new Map() });
  });

  it("killSessionQuiet swallows a gone session and keeps any other failure", async () => {
    const gone = setup(recording({ status: 1, stderr: "can't find session: ccui_1\n" }).run);
    await expect(gone.killSessionQuiet("ccui_1")).resolves.toBeUndefined();
    const broken = setup(recording({ status: 1, stderr: "permission denied\n" }).run);
    await expect(broken.killSessionQuiet("ccui_1")).rejects.toEqual(boom("tmux_failed", "permission denied"));
  });

  it("startCommand resume emits --resume <id> (and sh accepts it)", () => {
    const cmd = startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", resume: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expect(cmd).toContain("--resume");
    expect(cmd).not.toContain("--session-id");
    if (posix) expect(spawnSync("/bin/sh", ["-n", "-c", cmd], { encoding: "utf8" }).status).toBe(0);
  });
});

describe("real tmux empty-field shapes (M1 review #7/#8)", () => {
  it("inspect of a signal-killed pane (three fields) is dead with an unknown code", async () => {
    // tmux 3.4: `display-message -p '#{window_width} #{window_height} #{pane_dead} #{pane_dead_status} #{pane_current_path}'`
    // prints "80 24 1" for a signal-killed pane (empty status and path collapse away).
    const a = setup(recording({ status: 0, stdout: "80 24 1\n" }).run);
    expect(await a.inspect("ccui_1")).toEqual({ width: 80, height: 24, dead: true, deadStatus: "", cwd: "" });
  });

  it("inspect of a live pane whose status is empty reads the path from the fourth field", async () => {
    // "80 24 0  /cwd": the empty exit status collapses, so field 4 is the path, not a status.
    const a = setup(recording({ status: 0, stdout: "80 24 0  /cwd/with space\n" }).run);
    expect(await a.inspect("ccui_1")).toEqual({ width: 80, height: 24, dead: false, deadStatus: "", cwd: "/cwd/with space" });
  });

  it("reconcileProbe reads the bare dead tombstone '1' (no status, no path)", async () => {
    const run: TmuxRunner = async (argv) =>
      argv.includes("list-sessions") ? { status: 0, stdout: "ccui_1\n", stderr: "" } : { status: 0, stdout: "1\n", stderr: "" };
    expect((await setup(run).reconcileProbe()).panes.get("ccui_1")).toEqual({ dead: true, exitCode: undefined, cwd: "", command: "" });
  });
});
