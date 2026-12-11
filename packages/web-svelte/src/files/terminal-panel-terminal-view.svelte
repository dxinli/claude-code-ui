<script lang="ts">
  import type { TerminalAttachResult } from "@claude-ui/protocol";
  import { inputParts } from "@web/terminal-panel-model.ts";
  import type { ConnectionStatus } from "@web/client.ts";
  import type { Client } from "./terminal-panel.types.ts";
  import TerminalView from "@/lib/terminal-view.svelte";

  /** The shell terminal panel's terminal view (DESIGN section 11): the shared xterm view with the panel's wire
   *  callbacks (terminal.attach/attach result `{buffer}` → `{scrollback}`, terminal.output UTF-8 strings). */
  interface Props {
    client: Client;
    status: ConnectionStatus;
    id: string;
    title: string;
    cwd: string;
    onSend?: (text: string) => void;
    active: boolean;
    viewKey: string;
    focusShell: { current: boolean };
    focusTick: number;
    onInputError: (message: string | undefined) => void;
  }
  let { client, status, id, title, cwd, onSend, active, viewKey, focusShell, focusTick, onInputError }: Props = $props();

  const sendInput = (data: string) => {
    for (const part of inputParts(data))
      client.request({ type: "terminal.input", terminalId: id, data: part }).then(
        () => onInputError(undefined),
        (e: Error) => e.message !== "disconnected" && onInputError(e.message),
      );
  };
  const subscribeOutput = (listener: (data: string) => void) =>
    client.onTerminal((m) => {
      if (m.terminalId !== id || m.type !== "terminal.output") return;
      listener(m.data);
    });
</script>

<TerminalView
  {status}
  {title}
  {cwd}
  {active}
  viewKey={id}
  {focusShell}
  {focusTick}
  onSend={onSend}
  attach={() =>
    client
      .request<TerminalAttachResult>({ type: "terminal.attach", terminalId: id })
      .then((r) => ({ scrollback: r.buffer }))
  }
  subscribeOutput={subscribeOutput}
  replay={(scrollback) => scrollback}
  input={sendInput}
  resize={(cols, rows) => status === "connected" && client.request({ type: "terminal.resize", terminalId: id, cols, rows }).catch(() => {})}
  detach={() => client.request({ type: "terminal.detach", terminalId: id }).catch(() => {})}
/>
