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

  const attach = () =>
    client.request<TuiAttachResult>({ type: "tui.attach", sessionId: s.id }).catch((e: Error) => {
      if (e.message !== "disconnected") error = e.message;
      throw e; // the view keeps its (empty) screen; a reconnect attaches again
    });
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

<SessionPaneTuiHeader session={s} state={tuiState?.state} attached={tuiState?.attached} error={error} onCloseTab={onCloseTab} />

<TerminalView
  {status}
  viewKey={s.id}
  title={s.cwd}
  cwd={s.cwd}
  active={!!active}
  focusShell={{ current: true }}
  focusTick={0}
  focusedOnly={true}
  attach={attach}
  subscribeOutput={subscribeOutput}
  replay={replay}
  input={sendInput}
  resize={(cols, rows) => status === "connected" && client.request({ type: "terminal.resize", terminalId: termId, cols, rows }).catch(() => {})}
  detach={() => client.request({ type: "tui.detach", sessionId: s.id }).catch(() => {})}
/>
