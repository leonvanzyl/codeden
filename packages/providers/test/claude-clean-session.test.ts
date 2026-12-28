import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HookCallback, Options, Query } from "@anthropic-ai/claude-agent-sdk";
import type { SessionOptions } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/claude/adapter";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeden-clean-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Open a session on a stubbed SDK and return the options its CLI is launched with. */
async function launchOptions(extra: Partial<SessionOptions>): Promise<Options> {
  let launched: Options | undefined;
  const adapter = new ClaudeAdapter({
    executable: { kind: "native", path: "/bin/claude" } as never,
    loadSdk: async () =>
      ({
        query: (params: { options: Options }) => {
          launched = params.options;
          return {
            [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }),
            supportedModels: async () => [],
            supportedCommands: async () => [],
            close: () => {},
          } as unknown as Query;
        },
        resolveSettings: async (opts: { cwd?: string }) => ({
          effective:
            opts.cwd === home
              ? { enabledPlugins: { "a@market": true, "agents-md@builtin": true } }
              : {},
        }),
      }) as never,
  });
  const session = await adapter.openSession({
    sessionId: "s1",
    role: "agent",
    cwd: home,
    codedenHome: home,
    autonomy: "auto",
    speed: "fast",
    mcpServers: [
      { transport: "http", name: "codeden", url: "http://127.0.0.1:1/mcp", trusted: true },
    ],
    additionalDirectories: [],
    planMode: false,
    ...extra,
  });
  await session.close();
  if (!launched) throw new Error("not launched");
  return launched;
}

/** What must hold with the switch on or off: CodeDen's gate, its MCP server, every source. */
async function expectCodedenInForce(options: Options) {
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
  const signal = new AbortController().signal;
  const input = { tool_name: "Bash", tool_input: { command: "git push --force" }, cwd: home };
  expect(await hook(input as never, "t1", { signal })).toMatchObject({
    hookSpecificOutput: { permissionDecision: "ask" },
  });
  expect(options.canUseTool).toBeTypeOf("function");
  expect(options.extraArgs?.["mcp-config"]).toBeTruthy();
  expect(options.allowedTools).toEqual(["mcp__codeden"]);
  // Absent: user, project and local all load, and with them CLAUDE.md and permission rules.
  expect(options).not.toHaveProperty("settingSources");
}

describe("clean Claude sessions", () => {
  it("turns off settings hooks and plugins, and nothing of CodeDen's", async () => {
    const options = await launchOptions({ cleanSession: true });
    expect(options.settings).toEqual({
      disableAllHooks: true,
      enabledPlugins: { "a@market": false },
      fastMode: true,
    });
    await expectCodedenInForce(options);
  });

  it("changes nothing when off", async () => {
    const options = await launchOptions({});
    expect(options.settings).toEqual({ fastMode: true });
    await expectCodedenInForce(options);
  });
});
