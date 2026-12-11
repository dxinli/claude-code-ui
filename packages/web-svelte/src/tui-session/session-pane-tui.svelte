<script lang="ts">
  import type { SessionInfo, TuiAttachResult } from "@claude-ui/protocol";
  import { tuiTerminalId } from "@claude-ui/protocol";
  import type { ConnectionStatus } from "@web/client.ts";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { decodeTuiOutput } from "@web/tui-output.ts";
  import { inputParts } from "@web/terminal-panel-model.ts";
  import TerminalView from "@/lib/terminal-view.svelte";
  import SessionPaneTuiHeader from "./session-pane-tui-header.svelte";

  /** One TUI Session's pane (DESIGN sections 3/11): the shared xterm view with the TUI wire callbacks. The
   *  Attach PTY is addressed as tui:<sessionId>; replay and live frames are base64, decoded before xterm.write
   *  (raw bytes are not UTF-8, C8). Input and resize go out only from this focused tab (focusedOnly, C4). */
  interface Props {
    id: string;
    s: SessionInfo;
    client: Client;
    status: ConnectionStatus;
    /** app.conn.tuiStates[s.id]: the state and the attached overlay (fed by tui.state broadcasts). */
    tuiState: { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string } | undefined;
    active: boolean;
    onCloseTab: () => void;
  }
  let { id, s, client, status, tuiState, active, onCloseTab }: Props = $props();
  const termId = s.terminalId || tuiTerminalId(s.id);
  let error = $state<string | undefined>();
  let restarting = $state(false);
  /** The attach sequence the view runs: bumped on the running frame so the same xterm resets and replays the restarted session. */
  let reattachTick = $state(0);
  let wasExited = $state(false);
  // Another tab (or this one) restarted the session: exited → running means a new runtime, so the view attaches again.
  $effect(() => {
    if (tuiState?.state === "exited") wasExited = true;
    else if (tuiState?.state === "running" && wasExited) {
      wasExited = false;
      reattachTick++;
    }
  });

  const attach = () =>
    client.request<TuiAttachResult>({ type: "tui.attach", sessionId: s.id }).catch((e: Error) => {
      if (e.message !== "disconnected") error = e.message;
      throw e; // the view keeps its (empty) screen; a reconnect attaches again
    });
  /** Restarts an exited session (tui.restart); the running frame (or this session's own state change) re-attaches the
   *  view through `reattachTick`, one attach path only. */
  const restart = (fresh: boolean) => {
    if (restarting) return;
    restarting = true;
    error = undefined;
    client
      .request({ type: "tui.restart", sessionId: s.id, ...(fresh && { fresh: true }) })
      .then(
        () => {}, // the tui.state running frame drives the re-attach
        (e: Error) => e.message !== "disconnected" && (error = e.message),
      )
      .finally(() => (restarting = false));
  };
  // base64 on the wire (raw pane bytes are not UTF-8): the bytes go to xterm.write as they are. A string would be
  // read as UTF-16 code points, turning CJK/emoji into Latin-1 garbage (C8).
  const replay = (scrollback: string) => decodeTuiOutput(scrollback);
  const subscribeOutput = (listener: (data: string | Uint8Array) => void) =>
    client.onTerminal((m) => {
      if (m.type !== "terminal.output" || m.terminalId !== termId) return;
      listener(decodeTuiOutput(m.data));
    });
  const sendInput = (data: string) => {
    for (const part of inputParts(data))
      client.request({ type: "terminal.input", terminalId: termId, data: part }).then(
        () => (error = undefined),
        (e: Error) => e.message !== "disconnected" && (error = e.message),
      );
  };
</script>

<SessionPaneTuiHeader
  session={s}
  state={tuiState?.state}
  attached={tuiState?.attached}
  {error}
  {restarting}
  onCloseTab={onCloseTab}
  onRestart={() => restart(false)}
  onRestartFresh={() => restart(true)}
/>

<TerminalView
  {status}
  viewKey={s.id}
  title={s.cwd}
  cwd={s.cwd}
  active={!!active}
  focusShell={{ current: true }}
  focusTick={0}
  {reattachTick}
  focusedOnly={true}
  attach={attach}
  subscribeOutput={subscribeOutput}
  replay={replay}
  input={sendInput}
  resize={(cols, rows) => status === "connected" && client.request({ type: "terminal.resize", terminalId: termId, cols, rows }).catch(() => {})}
  detach={() => client.request({ type: "tui.detach", sessionId: s.id }).catch(() => {})}
/>
