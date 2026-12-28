import { describe, expect, it } from "vitest";
import { AcpPolicy } from "../src/acp/policy";
import { ClaudePolicy } from "../src/claude/permissions";
import { OpenCodePolicy, type PermissionCall } from "../src/opencode/policy";
import type { RiskContext } from "../src/policy/risk";

/**
 * Unrestricted refuses a change to a path only known when the command runs once, asking for the
 * literal path, then asks the user. Command strings are only classified, never run.
 */
const ctx: RiskContext = {
  cwd: "/home/me/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  env: {},
  codedenHome: "/home/me/.codeden",
  shell: "posix",
};
const UNKNOWN = 'rm -rf "$X/dist"';
const bash = (command: string) => ["Bash", { command }] as const;

describe("a path only known when the command runs, at Unrestricted", () => {
  it("is refused once with the reason, then asks (Claude)", () => {
    const policy = new ClaudePolicy("unrestricted", ctx);
    expect(policy.denial(...bash(UNKNOWN))).toMatch(/\$X\/dist.*literal path/s);
    // The hook and `canUseTool` both check the call sent again: neither refuses it.
    for (let i = 0; i < 2; i += 1) {
      expect(policy.denial(...bash(UNKNOWN))).toBeUndefined();
      expect(policy.gate(...bash(UNKNOWN)).ask).toBe(true);
    }
    // Another call, or the same one in another folder, is refused on its own.
    expect(policy.denial(...bash(UNKNOWN), "/tmp/x")).toMatch(/literal path/);
    for (const command of ['cd "$X" && make', 'echo x > "$X"', 'cp a "$X"']) {
      expect(policy.denial(...bash(command)), command).toMatch(/literal path/);
    }
  });

  it("isn't refused once the user allowed it for the session (Claude)", () => {
    const policy = new ClaudePolicy("unrestricted", ctx);
    policy.allowForSession(...bash(UNKNOWN));
    expect(policy.denial(...bash(UNKNOWN))).toBeUndefined();
    expect(policy.gate(...bash(UNKNOWN)).ask).toBe(false);
  });

  it("is refused once with the reason, then asks (OpenCode)", () => {
    const policy = new OpenCodePolicy("unrestricted", ctx);
    const call = {
      request: { id: "p", sessionID: "s", action: "shell", resources: [UNKNOWN] },
      toolInput: { command: UNKNOWN },
    } as unknown as PermissionCall;
    expect(policy.decide(call)).toMatchObject({
      kind: "deny",
      message: expect.stringMatching(/literal path/),
    });
    expect(policy.decide(call)).toMatchObject({ kind: "ask" });
  });

  it("asks right away over ACP, which has no field for the reason", () => {
    const call = { toolCallId: "c", kind: "execute", rawInput: { command: UNKNOWN } } as const;
    expect(new AcpPolicy("unrestricted", ctx).decide(call)).toMatchObject({ kind: "ask" });
  });

  it.each([
    "rm -rf ~/.codex/$X",
    'rm -rf "$X/.codex/auth.json"',
    'rm -rf "$X/.cursor/cli.json"',
    'rm -rf "$X/.codeden/install-token"',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell default, not a template.
    "rm -rf ${X:-/home/me/.codex}",
    'echo x > "$X/.codex/auth.json"',
    'cp a ~/.codex/"$X"',
  ])("asks right away when the path shows a guard: %s", (command) => {
    const policy = new ClaudePolicy("unrestricted", ctx);
    expect(policy.denial(...bash(command))).toBeUndefined();
    expect(policy.gate(...bash(command)).ask).toBe(true);
  });

  it.each(["supervised", "auto", "full"] as const)("asks right away at %s", (level) => {
    const policy = new ClaudePolicy(level, ctx);
    expect(policy.denial(...bash(UNKNOWN))).toBeUndefined();
    expect(policy.gate(...bash(UNKNOWN)).ask).toBe(true);
  });
});
