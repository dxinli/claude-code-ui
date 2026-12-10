// Area: the TUI Session mode (`tui.*`, DESIGN section 4, ADR-0006). Per connection: none yet (M0 adds the attached map);
// its handlers are the thin seams of ticket #4: the allowlisted-cwd gate of tui.create is real, the runtime answers its
// documented placeholder until M0 replaces them.
import { statSync } from "node:fs";
import type { SessionInfo } from "@claude-ui/protocol";
import type { TuiTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";

export type TuiAreaContext = Pick<DaemonContext, "allowed" | "tui">;

export function createTuiArea(ctx: TuiAreaContext, _conn: Connection): Area<TuiTypes> {
  const { allowed, tui } = ctx;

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
    const failure = await tui.create({ cwd, name: msg.name, resume: msg.resume });
    if (failure) return r.fail(failure.code, failure.message);
    // M0 replaces this seam: the reply is the created session (SessionInfo with mode "tui", TuiCreateResult).
    const session: SessionInfo = { id: "", cwd, state: "idle", model: "default", permissionMode: "default", effort: "default", mode: "tui", permissionModes: [] };
    return r.reply({ session });
  };

  const handlers: Handlers<TuiTypes> = {
    "tui.create": create,
    "tui.attach": async (msg, r) => {
      const failure = await tui.attach(msg.sessionId);
      return failure ? r.fail(failure.code, failure.message) : r.reply({});
    },
    "tui.detach": async (msg, r) => {
      const failure = await tui.detach(msg.sessionId);
      return failure ? r.fail(failure.code, failure.message) : r.reply({});
    },
  };
  return { handlers };
}
