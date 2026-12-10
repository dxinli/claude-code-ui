// @module-tag user-visible
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "@claude-ui/protocol";
import { createTuiArea, type TuiAreaContext } from "../../src/area-tui.ts";
import type { Respond } from "../../src/dispatch.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// The tui area's real seams of ticket #4 (the runtime seams M0 replaces are not pinned here): the allowlisted-cwd gate of
// tui.create, the tmux-missing probe, and the session_not_found registry lookup for attach/detach. A fake runner keeps
// tmux out of the test (C11).
/** An existing folder the fake allowlist admits (statSync of a real path). */
const REAL = mkdtempSync(join(tmpdir(), "tui-area-"));
const setup = (cwdAllowed: string | undefined, run: TmuxRunner) => {
  const ctx: TuiAreaContext = {
    allowed: (p) => (p === cwdAllowed ? cwdAllowed : undefined),
    tui: createTuiManager({ socket: "/state/tmux.sock", run }),
  };
  const area = createTuiArea(ctx, { ws: {} as never, send: () => {}, sameHost: true, sameBrowser: true, fromHub: false, nonceFor: () => "" });
  const call = async (type: "tui.create" | "tui.attach" | "tui.detach", msg: Record<string, unknown>) => {
    let out: ServerMessage | undefined;
    const r: Respond = {
      reply: (result) => (out = { type: "reply", reqId: "1", result }),
      fail: (code, message) => (out = { type: "error", reqId: "1", code, message }),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return out;
  };
  return { call };
};

describe("tui.create gates the cwd with the daemon's allowlist", () => {
  it("refuses a folder outside the roots and a folder that is gone", async () => {
    const run: TmuxRunner = async () => ({ status: 0, stdout: "", stderr: "" });
    const outside = setup(undefined, run);
    const outsideMsg = await outside.call("tui.create", { name: "n", cwd: "/etc/shadow" });
    expect(outsideMsg).toMatchObject({ type: "error", code: "cwd_not_allowed" });

    const gone = setup(undefined, run);
    const goneMsg = await gone.call("tui.create", { name: "n", cwd: "/deleted/folder" });
    expect(goneMsg).toMatchObject({ type: "error", code: "cwd_not_allowed" });
  });

  it("answers tmux_missing when tmux is not installed, before anything else runs", async () => {
    const run: TmuxRunner = async () => ({ status: 127, stdout: "", stderr: "tmux: command not found" });
    const missing = setup(REAL, run);
    const msg = await missing.call("tui.create", { name: "n", cwd: REAL });
    expect(msg).toMatchObject({ type: "error", code: "tmux_missing" });
  });
});

describe("tui.attach and tui.detach answer session_not_found while the registry is empty", () => {
  it("a session the registry does not know is refused for attach and detach", async () => {
    const run: TmuxRunner = async () => ({ status: 0, stdout: "", stderr: "" });
    const s = setup(REAL, run);
    expect(await s.call("tui.attach", { sessionId: "ccui_x" })).toMatchObject({ type: "error", code: "session_not_found" });
    expect(await s.call("tui.detach", { sessionId: "ccui_x" })).toMatchObject({ type: "error", code: "session_not_found" });
  });
});
