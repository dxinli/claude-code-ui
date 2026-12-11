<script lang="ts">
  import type { PermissionCard, SessionInfo, TuiAttachResult } from "@claude-ui/protocol";
  import { tuiTerminalId } from "@claude-ui/protocol";
  import type { ConnectionStatus } from "@web/client.ts";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { createResizeThrottle, validSize } from "@web/resize-throttle.ts";
  import { decodeTuiOutput } from "@web/tui-output.ts";
  import { inputParts } from "@web/terminal-panel-model.ts";
  import TerminalView, { type TerminalController } from "@/lib/terminal-view.svelte";
  import { phone } from "@/lib/runes/narrow.svelte";
  import PermissionCardView from "./permission-card.svelte";
  import SessionPaneTuiTranscript from "./session-pane-tui-transcript.svelte";
  import SessionPaneTuiHeader from "./session-pane-tui-header.svelte";
  import TuiMobileKeys from "./tui-mobile-keys.svelte";

  /** One TUI Session's pane (DESIGN sections 3/11): the shared xterm view with the TUI wire callbacks. The
   *  Attach PTY is addressed as tui:<sessionId>; replay and live frames are base64, decoded before xterm.write
   *  (raw bytes are not UTF-8, C8). Input and resize go out only from this focused tab (focusedOnly, C4).
   *  M2 adds the display-only permission banner and the read-only transcript side panel; neither enters the
   *  terminal path (C1/C2/C13). */
  interface Props {
    id: string;
    s: SessionInfo;
    client: Client;
    status: ConnectionStatus;
    /** app.conn.tuiStates[s.id]: the state, activity, hook health and the attached overlay (fed by tui.state broadcasts). */
    tuiState: { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown" } | undefined;
    /** The row title (the first human prompt once the transcript names it). */
    title?: string;
    /** app.conn.tuiCards[s.id]: the display-only permission card. */
    card?: PermissionCard;
    /** app.conn.transcriptTicks[s.id]: a transcript.changed refetch trigger. */
    transcriptTick?: number;
    /** The focused split: only the focused pane sends input/resize (C4). */
    active: boolean;
    /** On screen; defaults to `active`. A split's other pane is visible without being focused (R12). */
    visible?: boolean;
    /** Uploads a pasted/dropped file and answers its local path (the pane sends the path into the terminal). */
    onUpload?: (file: File) => Promise<string>;
    onCloseTab: () => void;
    /** A1: closes the running session (kept as an exited, restartable record), distinct from Delete. */
    onCloseSession?: () => void;
  }
  let { id, s, client, status, tuiState, title, card, transcriptTick = 0, active, visible, onUpload, onCloseTab, onCloseSession }: Props = $props();
  const termId = $derived(s.terminalId || tuiTerminalId(s.id));
  const isPhone = phone();
  /** A5: an exited session has no runtime; the pane shows the exited header + Restart and never attaches. */
  const running = $derived(tuiState?.state !== "exited");
  const onScreen = $derived(visible ?? active);
  let error = $state<string | undefined>();
  let restarting = $state(false);
  /** M2: the read-only transcript panel; on a phone it overlays the terminal. */
  let transcriptOpen = $state(false);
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
  /** A3/R14: a pasted or dropped file is uploaded (the existing upload path), then its LOCAL PATH is typed into the
   *  terminal input as a Claude Code file reference. The screen is never parsed (C2): the path is the browser's own data. */
  const attachFiles = async (files: File[]) => {
    if (!onUpload || !files.length || !running || status !== "connected") return;
    for (const file of files) {
      try {
        const path = await onUpload(file);
        sendInput(`${path} `);
      } catch (e) {
        error = (e as Error).message;
      }
    }
  };
  const filesOf = (dt: DataTransfer | null) => (dt ? [...dt.files] : []);
  const onpaste = (e: ClipboardEvent) => {
    const files = filesOf(e.clipboardData);
    if (!files.length) return; // a text paste stays xterm's own (bracketed paste)
    e.preventDefault();
    void attachFiles(files);
  };
  const ondragover = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  };
  const ondrop = (e: DragEvent) => {
    const files = filesOf(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    void attachFiles(files);
  };
  // C4 / A7 step 2: one size source per session and one send per 50 ms window; the last size of a storm wins. The
  // view already gates on `active`; the throttle re-checks it at send time and a hidden tab cancels a queued size.
  const resizeThrottle = createResizeThrottle((cols, rows) => {
    if (status !== "connected") return;
    client.request({ type: "terminal.resize", terminalId: termId, cols, rows }).catch(() => {});
  });
  const sendResize = (cols: number, rows: number) => {
    if (!active || status !== "connected" || !validSize(cols, rows)) return void resizeThrottle.cancel();
    resizeThrottle.send(cols, rows);
  };
  $effect(() => {
    if (!active) resizeThrottle.cancel();
  });
  $effect(() => () => resizeThrottle.cancel());
  // M3 (C4): the phone key bar is the same input path (terminal.input on the tui: id), and only the focused tab sends.
  // The Ctrl latch turns the next typed letter into its control byte inside the shared xterm view.
  let ctrlLatched = $state(false);
  let termApi = $state<TerminalController>();
  const sendKey = (seq: string) => {
    if (!active || status !== "connected") return;
    sendInput(seq);
  };
</script>

<SessionPaneTuiHeader
  session={s}
  {title}
  state={tuiState?.state}
  attached={tuiState?.attached}
  activity={tuiState?.activity}
  hooks={tuiState?.hooks}
  {error}
  transcriptOpen={transcriptOpen}
  onToggleTranscript={() => (transcriptOpen = !transcriptOpen)}
  {restarting}
  onCloseTab={onCloseTab}
  onCloseSession={onCloseSession}
  onRestart={() => restart(false)}
  onRestartFresh={() => restart(true)}
/>

<PermissionCardView card={card} />

<div class="relative flex min-h-0 flex-1">
  <div class="flex min-w-0 flex-1 flex-col" role="presentation" {onpaste} {ondragover} {ondrop}>
    <TerminalView
      {status}
      viewKey={s.id}
      title={s.cwd}
      cwd={s.cwd}
      active={!!active}
      visible={onScreen}
      enabled={running}
      focusShell={{ current: true }}
      focusTick={0}
      {reattachTick}
      focusedOnly={true}
      attach={attach}
      subscribeOutput={subscribeOutput}
      replay={replay}
      input={sendInput}
      resize={sendResize}
      detach={() => client.request({ type: "tui.detach", sessionId: s.id }).catch(() => {})}
      bind:controller={termApi}
      ctrlLatched={ctrlLatched}
      onCtrlConsumed={() => (ctrlLatched = false)}
    />
    {#if tuiState?.state !== "exited"}
      <TuiMobileKeys
        onKey={sendKey}
        hasSelection={() => termApi?.hasSelection() ?? false}
        copySelection={() => termApi?.copySelection()}
        ctrl={ctrlLatched}
        onCtrl={(on) => (ctrlLatched = on)}
      />
    {/if}
  </div>
  {#if transcriptOpen}
    {#if isPhone.current}
      <!-- Phone: the panel overlays the terminal, which keeps its size and input behind it. -->
      <div class="absolute inset-0 z-10 flex bg-background" data-testid="tui-transcript-overlay">
        <SessionPaneTuiTranscript {client} sessionId={s.id} tick={transcriptTick} />
      </div>
    {:else}
      <div class="w-[420px] shrink-0 xl:w-[520px]">
        <SessionPaneTuiTranscript {client} sessionId={s.id} tick={transcriptTick} />
      </div>
    {/if}
  {/if}
</div>
