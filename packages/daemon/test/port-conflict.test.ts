// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { handleListenError, portConflictMessage } from "../src/port-conflict.ts";

// R10 / A6: a taken port fails fast and prints the checks the operator can run, the WSL mirrored-network hint, and the
// flag that moves the daemon. No stack trace, no half-alive server.
describe("port conflict message (R10, A6)", () => {
  it("names the port, the Linux checks and the way out", () => {
    const text = portConflictMessage({ port: 4280, platform: "linux" });
    expect(text).toContain("port 4280 is already in use");
    expect(text).toContain("ss -ltnp 'sport = :4280'");
    expect(text).toContain("lsof -nP -iTCP:4280 -sTCP:LISTEN");
    expect(text).toContain("claude-ui --port <n>");
    expect(text).toContain("PORT=<n>");
    expect(text).not.toContain("WSL hint");
  });

  it("adds the WSL mirrored-networking hint only inside a WSL distro", () => {
    const text = portConflictMessage({ port: 4280, platform: "linux", wsl: true });
    expect(text).toContain("WSL hint");
    expect(text).toContain("mirrored networking");
    expect(text).toContain("netstat -ano | findstr :4280");
    expect(text).toContain("networkingMode=nat");
    expect(portConflictMessage({ port: 4280, platform: "linux" })).not.toContain("WSL hint");
  });

  it("uses the Windows and macOS checks on those platforms", () => {
    const win = portConflictMessage({ port: 5000, platform: "win32" });
    expect(win).toContain("netstat -ano | findstr :5000");
    expect(win).toContain("Get-NetTCPConnection -LocalPort 5000");
    const mac = portConflictMessage({ port: 5000, platform: "darwin" });
    expect(mac).toContain("lsof -nP -iTCP:5000 -sTCP:LISTEN");
    expect(mac).not.toContain("ss -ltnp");
  });

  it("says when the daemon was binding every interface (--lan)", () => {
    expect(portConflictMessage({ port: 4280, platform: "linux", lan: true })).toContain("every interface");
  });
});

describe("the listen error handler", () => {
  it("prints the message and exits 1 on EADDRINUSE", () => {
    const reported: string[] = [];
    const exits: number[] = [];
    const handled = handleListenError(Object.assign(new Error("in use"), { code: "EADDRINUSE" }), {
      port: 4280,
      platform: "linux",
      wsl: true,
      report: (line) => reported.push(line),
      exit: (code) => exits.push(code),
    });
    expect(handled).toBe(true);
    expect(exits).toEqual([1]);
    expect(reported.join("\n")).toContain("WSL hint");
  });

  it("leaves any other listen error to the caller (no silent hang)", () => {
    const exits: number[] = [];
    const handled = handleListenError(Object.assign(new Error("denied"), { code: "EACCES" }), {
      port: 4280,
      platform: "linux",
      report: () => {},
      exit: (code) => exits.push(code),
    });
    expect(handled).toBe(false);
    expect(exits).toEqual([]);
  });
});
