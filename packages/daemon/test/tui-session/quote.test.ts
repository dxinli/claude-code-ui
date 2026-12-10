// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { quote } from "../../src/tui-session/quote.ts";

// C9: every value that reaches a shell inside a tmux command goes through quote (DESIGN §7); a broken escape lets a
// value run as shell, so these are injection cases a user can reach by naming a folder.
describe("shell quote (DESIGN §7)", () => {
  it("wraps a plain value and keeps its content verbatim", () => {
    expect(quote("/home/me/repo")).toBe("'/home/me/repo'");
    expect(quote("claude --session-id abc123")).toBe("'claude --session-id abc123'");
  });

  it("escapes an apostrophe so it cannot close the quoting (command injection)", () => {
    expect(quote("it's")).toBe("'it'\\''s'");
    expect(quote("a'; rm -rf ~ #")).toBe("'a'\\''; rm -rf ~ #'");
  });

  it("quotes an empty value as an empty string, not a missing argument", () => {
    expect(quote("")).toBe("''");
  });

  it("keeps newlines, dollar signs, backticks and backslashes literal inside the quotes", () => {
    const v = "a\nb$(id)`whoami`\\x";
    expect(quote(v)).toBe(`'${v}'`);
    expect(quote("$HOME/x `y` z")).toBe("'$HOME/x `y` z'");
  });

  it("quotes a value with unicode and spaces as one argument", () => {
    expect(quote("/tmp/chat 侬 好")).toBe("'/tmp/chat 侬 好'");
  });
});
