// Area: the TUI Session mode (`tui.*`, DESIGN section 4, ADR-0006). Per connection: the attached sessions; `close`
// detaches them (the tmux session keeps running, C3). tui.create is the allowlisted-cwd gate + the manager; tui.attach
// registers the listener, snapshots the ring and answers tui.attach.result with the request's reqId directly (the reply
// is its own message shape, not `{type:"reply"}`), then the live frames stream on the same socket.
import { statSync } from "node:fs";
import type { TuiTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import { tuiTerminalId } from "@claude-ui/protocol";

export type TuiAreaContext = Pick<DaemonContext, "allowed" | "isRemoving" | "tui" | "addProject">;

export function createTuiArea(ctx: TuiAreaContext, conn: Connection): Area<TuiTypes> {
  const { allowed, isRemoving, tui, addProject } = ctx;

  const create = async (msg: Msg<"tui.create">, r: Respond) => {
    const cwd = allowed(msg.cwd);
    if (!cwd) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    let exists = false;
    try {
      exists = statSync(cwd).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) return r.fail("cwd_not_allowed", `not a directory inside the allowlisted roots: ${msg.cwd}`);
    if (isRemoving(cwd)) return r.fail("worktree_removing", "This worktree is being removed");
    const created = await tui.create({ cwd, name: msg.name, resume: msg.resume });
    if (created && "code" in created) return r.fail(created.code, created.message);
    // Like session.create: a created session's cwd is a project, so its row shows in session.list (R15).
    addProject(cwd);
    return r.reply(created);
  };

  const attach = (msg: Msg<"tui.attach">, r: Respond) => {
    const terminalId = tuiTerminalId(msg.sessionId);
    const attached = tui.attach(msg.sessionId, conn.ws, {
      onOutput: (data) => conn.send({ type: "terminal.output", terminalId, data }),
      backlog: () => conn.ws.bufferedAmount,
    });
    if (!attached || "code" in attached) return r.fail(attached.code, attached.message);
    // The reply of tui.attach is its own message shape: sent directly with the request's reqId, then the live
    // terminal.output frames stream on this socket (the snapshot precedes them on the wire).
    conn.send({ type: "tui.attach.result", reqId: msg.reqId, sessionId: msg.sessionId, terminalId, scrollback: attached.scrollback });
  };

  /** A restarted session's cwd is a project too; a worktree being removed is refused exactly like tui.create, and the
   *  manager gates the path again (cwd_not_allowed when gone). */
  const restart = async (msg: Msg<"tui.restart">, r: Respond) => {
    const cwd = tui.sessionCwd(msg.sessionId);
    if (cwd && isRemoving(cwd)) return r.fail("worktree_removing", "This worktree is being removed");
    const restarted = await tui.restart(msg.sessionId, { fresh: msg.fresh });
    if (restarted && "code" in restarted) return r.fail(restarted.code, restarted.message);
    addProject(restarted.session.cwd);
    return r.reply(restarted);
  };

  const handlers: Handlers<TuiTypes> = {
    "tui.create": create,
    "tui.attach": attach,
    "tui.restart": restart,
    /** A1: close a running session but keep its row/record as exited (restartable; the Transcript stays, C5). */
    "tui.close": async (msg, r) => {
      const closed = await tui.closeSession(msg.sessionId);
      if ("code" in closed) return r.fail(closed.code, closed.message);
      return r.reply(closed);
    },
    "tui.transcript": async (msg, r) => {
      const result = await tui.transcript(msg.sessionId, {
        ...(msg.before !== undefined && { before: msg.before }),
        ...(msg.limit !== undefined && { limit: msg.limit }),
      });
      if ("code" in result) return r.fail(result.code, result.message);
      return r.reply(result);
    },
    "tui.detach": async (msg, r) => {
      tui.detach(msg.sessionId, conn.ws);
      return r.reply({});
    },
    /** M3: a user title that wins over the Transcript's; the manager persists it with the record. */
    "tui.rename": async (msg, r) => {
      const failed = tui.rename(msg.sessionId, msg.name);
      return failed ? r.fail(failed.code, failed.message) : r.reply({});
    },
    /** M3: kill tmux + remove the record, settings and FIFO; never the Transcript (C5). The list refresh follows the
     *  broadcast (`sessions.changed` with `deleted`), which closes every tab of the session. */
    "tui.delete": async (msg, r) => {
      const failed = await tui.delete(msg.sessionId);
      return failed ? r.fail(failed.code, failed.message) : r.reply({});
    },
  };
  return {
    handlers,
    close() {
      tui.detachAll(conn.ws);
    },
  };
}
