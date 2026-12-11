// Fail-fast on a taken port (R10, A6): `server.listen` emits EADDRINUSE and, without a handler, Node prints a bare stack
// trace and exits. The operator gets the platform's own "who holds this port" command, the WSL mirrored-networking trap
// (Windows and the distro share the port space there), and the flag that moves the daemon. Pure formatting + a tiny
// handler, so the text is unit-tested and main.ts only wires it.
export type PortConflictOptions = {
  port: number;
  platform: NodeJS.Platform;
  /** This process runs in a WSL distro (not a Docker container on a Microsoft kernel). */
  wsl?: boolean;
  /** The daemon binds 0.0.0.0 (--lan), not only loopback. */
  lan?: boolean;
};

/** The checks the operator can run, one per platform (the first is the one usually installed). */
const checks = (port: number, platform: NodeJS.Platform): string[] => {
  if (platform === "win32") return [`netstat -ano | findstr :${port}`, `Get-NetTCPConnection -LocalPort ${port}`];
  if (platform === "darwin") return [`lsof -nP -iTCP:${port} -sTCP:LISTEN`];
  return [`ss -ltnp 'sport = :${port}'`, `lsof -nP -iTCP:${port} -sTCP:LISTEN`];
};

/** The whole fail-fast message: what happened, who to ask, the WSL trap, and how to start elsewhere. */
export function portConflictMessage(o: PortConflictOptions): string {
  const lines = [
    `claude-ui: port ${o.port} is already in use.`,
    `Another process (another Claude UI, or something else) is listening ${o.lan ? "on this port of every interface" : "on this port"}.`,
    "Check who owns it:",
    ...checks(o.port, o.platform).map((c) => `  ${c}`),
  ];
  if (o.wsl) {
    lines.push(
      `WSL hint: with mirrored networking, Windows and this distro share the port space, so a Windows process or another distro can hold port ${o.port}.`,
      `Run \`netstat -ano | findstr :${o.port}\` in PowerShell (or switch %UserProfile%\\.wslconfig to \`networkingMode=nat\`, then \`wsl --shutdown\`).`,
    );
  }
  lines.push(`Start Claude UI on another port: claude-ui --port <n> (or set PORT=<n>).`);
  return lines.join("\n");
}

export type ListenErrorOptions = PortConflictOptions & {
  /** Prints the message (the daemon's stderr). */
  report: (line: string) => void;
  /** Ends the process: a fail-fast start must not keep a half-configured daemon alive. */
  exit: (code: number) => void;
};

/**
 * Handles one `server` "error". True when it was a port conflict: the message is printed and the process exits 1.
 * Any other error is not ours: the caller rethrows it (a crash would otherwise be swallowed as a silent hang).
 */
export function handleListenError(err: unknown, o: ListenErrorOptions): boolean {
  if ((err as NodeJS.ErrnoException)?.code !== "EADDRINUSE") return false;
  o.report(portConflictMessage(o));
  o.exit(1);
  return true;
}
