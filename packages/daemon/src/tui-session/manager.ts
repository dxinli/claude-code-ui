// The TUI Session manager (DESIGN section 3): owns its tmux adapter, its session registry and the wire codes its failures
// answer. This is the #4 skeleton: it validates what can be validated now (tmux present, session known) and answers a
// documented placeholder until the M0 runtime (PTY, FIFO, RingBuffer, attach atomicity) replaces the seams.
import { createTmuxAdapter, type TmuxAdapter, type TmuxAdapterOptions } from "./tmux.ts";

/** One manager failure as the wire sees it (dispatch answers it via r.fail). */
export type TuiManagerFailure = { code: string; message: string };

export type CreateTuiSession = { cwd: string; name: string; resume?: "new" | "last" };

export type TuiManager = {
  /** Creates a TUI session in `cwd` (the area has already gated the path with `allowed`). */
  create(o: CreateTuiSession): Promise<TuiManagerFailure | undefined>;
  /** Attachs/detachs `sessionId`; a session the registry does not know is `session_not_found`. */
  attach(sessionId: string): Promise<TuiManagerFailure | undefined>;
  detach(sessionId: string): Promise<TuiManagerFailure | undefined>;
  /** The tmux adapter for reconcile/restart (M1). */
  readonly adapter: TmuxAdapter;
};

export function createTuiManager(o: TmuxAdapterOptions & { allowed?: (path: unknown) => string | undefined }): TuiManager {
  const adapter = createTmuxAdapter(o);
  /** Sessions created this run; M0 adds metadata, the RingBuffer and the Attach PTY. */
  const sessions = new Set<string>();
  const create = async ({ cwd, name, resume }: CreateTuiSession): Promise<TuiManagerFailure | undefined> => {
    if (o.allowed && !o.allowed(cwd)) return { code: "cwd_not_allowed", message: `not inside the allowlisted roots: ${cwd}` };
    if (await adapter.missing()) return { code: "tmux_missing", message: "tmux is not installed; install it to run TUI sessions" };
    // The M0 runtime starts the tmux session, the FIFO and the Attach PTY; until then creation is refused with a
    // documented placeholder (the wire surface and error mapping are what this skeleton proves).
    void name;
    void resume;
    return { code: "not_implemented", message: `TUI runtime is not implemented yet; session ${name} in ${cwd} was not started` };
  };
  const session = (sessionId: string): TuiManagerFailure | undefined =>
    sessions.has(sessionId) ? undefined : { code: "session_not_found", message: `no TUI session ${sessionId}` };
  return {
    adapter,
    create,
    attach: (sessionId) => Promise.resolve(session(sessionId)),
    detach: (sessionId) => Promise.resolve(session(sessionId)),
    // M1 stores metadata in <stateDir>/tui-sessions.json (0600) and registers created sessions here.
  };
}
