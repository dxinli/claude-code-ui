// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import { createTmuxAdapter, startCommand, type TmuxError, type TmuxRunner } from "../../src/tui-session/tmux.ts";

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

  it("has-session, attach-session, pipe-pane, capture-pane and kill-session take the session target", async () => {
    const r = recording();
    const a = setup(r.run);
    expect(await a.hasSession("ccui_1")).toBe(true);
    expect(a.attachSession("ccui_1")).toEqual(["attach-session", "-t", "ccui_1"]);
    expect(a.pipePane("ccui_1", "/state/ccui_1.fifo")).toEqual(["pipe-pane", "-t", "ccui_1", "-o", "exec cat > '/state/ccui_1.fifo'"]);
    expect(await a.capturePane("ccui_1")).toBe("");
    await a.killSession("ccui_1");
    expect(r.calls.map((c) => c[5])).toEqual(["has-session", "capture-pane", "kill-session"]);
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
  it("quotes every interpolated value; a resumed session passes --resume", () => {
    expect(startCommand({ cwd: "/home/me/repo", claudeBin: "/usr/bin/claude", sessionId: "abc", resume: "new" })).toBe(
      `unset PATH; exec "$SHELL" -lic 'cd '/home/me/repo' && exec '/usr/bin/claude' --session-id 'abc''`,
    );
    expect(startCommand({ cwd: "/w/x", claudeBin: "claude", sessionId: "s1", resume: "last" })).toBe(
      `unset PATH; exec "$SHELL" -lic 'cd '/w/x' && exec 'claude' --resume 's1''`,
    );
  });

  it("a claude path or session id with an apostrophe cannot break out of the quoting", () => {
    const cmd = startCommand({ cwd: "/w", claudeBin: "/opt/it's/claude", sessionId: "a'b", resume: "new" });
    expect(cmd).toBe(`unset PATH; exec "$SHELL" -lic 'cd '/w' && exec '/opt/it'\\''s/claude' --session-id 'a'\\''b''`);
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
