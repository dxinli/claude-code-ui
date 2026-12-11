// @module-tag user-visible
// @module-tag slow
import { spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";

// The startup reconcile against a real tmux server (C11: never a real claude; the "TUI" is a `sleep` in a tmux session),
// on its own socket and state dir (never the daily instance). Skipped on Windows (C12) and in CI (tmux is not guaranteed).
// The fake-runner matrix covers the same decisions; this proves the tmux argv and output parsing against tmux 3.x.

const posix = process.platform !== "win32";
const tmux = spawnSync("tmux", ["-V"], { encoding: "utf8" });
const hasTmux = tmux.status === 0;
const run = posix && hasTmux && !process.env.CI;

const options = (stateDir: string, conf: string): TuiManagerOptions => ({
  socket: join(stateDir, "tmux.sock"),
  configFile: conf,
  stateDir,
  projectsDir: join(stateDir, "projects"),
  claudeDir: join(stateDir, "claude"),
  claudeBin: () => "/bin/true", // never started here: a create would start /bin/true, which exits at once
  allowed: () => stateDir,
  broadcast: () => {},
  addProject: () => {},
  // No Attach PTY here: a node-pty under vitest's worker is not this test's subject (the FIFO and tmux are). The seam
  // only records that a runtime was wired (reconcile start, restart), which is what the assertions read.
  spawnPty: () => ({ fd: 9, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} }) as never,
  writeMaster: () => 0,
  // A FIFO source that opens the file (a missing FIFO is still a runtime failure) but does not poll.
  makeSource: (path: string) => {
    let fd: number | undefined;
    return {
      start: () => void (fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)),
      stop: () => void (fd !== undefined && closeSync(fd)),
    };
  },
  now: () => 100 * SEVEN_DAYS,
});

describe.runIf(run)("the startup reconcile on a real tmux server", () => {
  it("a live session reconnects with its backfill; kill-server exits it; a stray ccui_* is adopted", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tui-tmux-")));
    const conf = join(dir, "tmux.conf");
    const sid = randomUUID();
    const stray = randomUUID();
    const sock = ["-S", join(dir, "tmux.sock")];
    const managers: TuiManager[] = [];
    try {
      // The previous daemon's session: a tmux session under the same socket, a pane that is alive and quiet.
      const tmuxRun = (words: string[]) => spawnSync("tmux", [...sock, ...words], { encoding: "utf8" });
      expect(tmuxRun(["new-session", "-d", "-s", tmuxNameOf(sid), "-c", dir, "-x", "80", "-y", "24", "sleep 300"]).status).toBe(0);
      expect(tmuxRun(["new-session", "-d", "-s", tmuxNameOf(stray), "-c", dir, "-x", "80", "-y", "24", "sleep 300"]).status).toBe(0);
      // The registry knows the first session only (the second is the orphan).
      writeFileSync(
        join(dir, "tui-sessions.json"),
        JSON.stringify({
          version: 1,
          sessions: [{ sessionId: sid, claudeSessionId: randomUUID(), name: "kept", cwd: dir, createdAt: 1, state: "running" }],
        }),
        { mode: 0o600 },
      );
      const first = createTuiManager(options(dir, conf));
      managers.push(first);
      await first.start();
      const row = (id: string) => first.list().find((r) => r.id === id);
      expect(row(sid)?.state).toBe("running");
      expect(row(stray)?.state).toBe("running"); // adopted
      // The session was re-piped (unpipe, then one pipe-pane to its own FIFO on this daemon's server): the probe read it back.
      expect(tmuxRun(["display-message", "-t", tmuxNameOf(sid), "-p", "#{pane_dead}"]).stdout.trim()).toBe("0");
      // The registry saved the adopted row and the running one.
      const saved = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions as { sessionId: string; state: string }[];
      expect(saved.map((s) => [s.sessionId, s.state]).sort()).toEqual([[sid, "running"], [stray, "running"]].sort());

      // The server goes away: every session is exited, never resumed.
      expect(tmuxRun(["kill-server"]).status).toBe(0);
      const second = createTuiManager(options(dir, conf));
      managers.push(second);
      await second.start();
      expect(second.list().every((r) => r.state === "idle")).toBe(true);
      expect(second.list()).toHaveLength(2);
    } finally {
      spawnSync("tmux", [...sock, "kill-server"], { encoding: "utf8" });
      for (const m of managers) m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
