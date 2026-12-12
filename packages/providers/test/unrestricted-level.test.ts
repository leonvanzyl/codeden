import { AgentEvent, type AutonomyLevel } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import type { AcpToolState } from "../src/acp/items";
import { AcpPolicy } from "../src/acp/policy";
import { ApprovalBroker } from "../src/approvals";
import { policyHook } from "../src/claude/hook";
import { ClaudePolicy, permissionModeFor } from "../src/claude/permissions";
import { handleServerRequest } from "../src/codex/approvals";
import { codexPolicy, codexSandboxPolicy } from "../src/codex/config";
import { commandRisk, levelAllows, patchRisk } from "../src/codex/policy";
import type { ServerRequest } from "../src/codex/protocol";
import { handlePermission } from "../src/opencode/approvals";
import type { OpenCodeClient } from "../src/opencode/client";
import type { OpenCodeEventMapper } from "../src/opencode/mapper";
import { OpenCodePolicy, type PermissionCall } from "../src/opencode/policy";
import type { RiskContext } from "../src/policy/risk";

/**
 * #695: the Unrestricted level never asks, for the session and the subagents or child sessions
 * it starts. What Full still asks about (writes outside the worktree, CodeDen's own home and
 * credentials, the agent CLIs' logins, agents' own allow-lists) runs without asking; read-only
 * roles stay read-only, plan mode still plans, and questions still reach the user. Fixture
 * paths only: nothing here touches a real home.
 */
const ctx: RiskContext = {
  cwd: "/home/me/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  env: {},
  codedenHome: "/home/me/.codeden",
};

/** One of each of Full's exceptions, as a file an edit writes or a read opens. */
const OUTSIDE = "/home/me/other/notes.md";
const CREDENTIAL = "/home/me/.codeden/install-token";
const CODEDEN_DB = "/home/me/.codeden/codeden.db";
const LOGIN = "/home/me/.codex/auth.json";
const ALLOW_LIST = "/home/me/work/repo/.cursor/cli.json";
const READS = [CREDENTIAL, CODEDEN_DB, LOGIN];
const WRITES = [OUTSIDE, ALLOW_LIST];
const COMMANDS = [`cat ${CREDENTIAL}`, `cp ${LOGIN} /tmp/x`, `echo '{}' > ${ALLOW_LIST}`];

describe("Unrestricted (#695)", () => {
  it("Claude: bypassPermissions, and the gate never asks where Full does", () => {
    expect(permissionModeFor("unrestricted", false)).toBe("bypassPermissions");
    expect(permissionModeFor("unrestricted", true)).toBe("plan");
    const calls: [string, Record<string, unknown>][] = [
      ...READS.map((file_path): [string, Record<string, unknown>] => ["Read", { file_path }]),
      ...WRITES.map((file_path): [string, Record<string, unknown>] => ["Write", { file_path }]),
      ...COMMANDS.map((command): [string, Record<string, unknown>] => ["Bash", { command }]),
    ];
    const full = new ClaudePolicy("full", ctx);
    const unrestricted = new ClaudePolicy("unrestricted", ctx);
    for (const [tool, input] of calls) {
      expect(full.gate(tool, input).ask, `${tool} ${JSON.stringify(input)}`).toBe(true);
      expect(unrestricted.gate(tool, input).ask, `${tool} ${JSON.stringify(input)}`).toBe(false);
      expect(unrestricted.needsUser(tool, input).ask).toBe(false);
      expect(unrestricted.denial(tool, input)).toBeUndefined();
    }
    // Questions and the plan approval still reach the user.
    expect(unrestricted.gate("AskUserQuestion", {}).ask).toBe(true);
    expect(unrestricted.gate("ExitPlanMode", {})).toMatchObject({ ask: true, action: "plan" });
  });

  it("Claude: read-only roles stay read-only and plan mode still plans", () => {
    const role = new ClaudePolicy("unrestricted", ctx, true);
    expect(role.denial("Edit", { file_path: "src/a.ts" })).toMatch(/read-only/);
    expect(role.denial("Read", { file_path: CREDENTIAL })).toMatch(/off limits/);
    expect(role.denial("Bash", { command: "rm -rf build" })).toMatch(/read-only/);
    const planning = new ClaudePolicy("unrestricted", ctx);
    planning.setPlanning(true);
    expect(planning.denial("Edit", { file_path: "src/a.ts" })).toMatch(/Plan mode/);
  });

  it("Claude: a Task subagent's calls go through the same hook at the session's level", async () => {
    const hookInput = (file_path: string) => ({
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path },
      cwd: ctx.cwd,
      agent_id: "subagent-1",
      agent_type: "general-purpose",
    });
    const run = (level: AutonomyLevel) =>
      policyHook(new ClaudePolicy(level, ctx), {})(hookInput(OUTSIDE) as never, "t1", {
        signal: new AbortController().signal,
      });
    expect(await run("full")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "ask" },
    });
    expect(await run("unrestricted")).toEqual({});
  });

  it("Codex: no sandbox, never asks, and policy approves whatever it still sends", () => {
    expect(codexPolicy("unrestricted")).toEqual({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      networkAccess: true,
    });
    const opts = { autonomy: "unrestricted" as const, additionalDirectories: [] };
    expect(codexSandboxPolicy(opts)).toEqual({ type: "dangerFullAccess" });
    // A read-only role keeps the read-only sandbox at every level.
    expect(codexPolicy("unrestricted", true).sandbox).toBe("read-only");
    expect(codexSandboxPolicy({ ...opts, readOnly: true }).type).toBe("readOnly");
    const risks = [
      ...COMMANDS.map((command) => commandRisk([command], ctx)),
      commandRisk(["git reset --hard"], ctx, { cwd: "/home/me/other" }),
      patchRisk(WRITES, null, ctx),
      patchRisk([], null, ctx),
    ];
    for (const risk of risks) {
      expect(levelAllows("full", risk)).toBe(false);
      expect(levelAllows("unrestricted", risk)).toBe(true);
    }
  });

  it("Codex: a spawned sub-agent's request is approved at the session's level", async () => {
    const events: AgentEvent[] = [];
    const broker = new ApprovalBroker((e) => events.push(AgentEvent.parse(e)));
    const response = await handleServerRequest(
      {
        method: "item/commandExecution/requestApproval",
        id: 1,
        params: {
          threadId: "codex-child",
          turnId: "turn-child",
          itemId: "c1",
          command: `rm -rf ${OUTSIDE}`,
          cwd: ctx.cwd,
          commandActions: [],
        },
      } as unknown as ServerRequest,
      {
        broker,
        risk: ctx,
        autonomy: () => "unrestricted",
        ctx: (threadId, turnId) => ({ threadId: `s1:${threadId}`, turnId }),
        filePaths: () => undefined,
      },
    );
    expect(response).toEqual({ decision: "accept" });
    expect(events).toEqual([
      expect.objectContaining({
        type: "item.completed",
        threadId: "s1:codex-child",
        item: expect.objectContaining({
          kind: "approval_request",
          decidedBy: "policy",
          reason: "Allowed by the Unrestricted permission level",
        }),
      }),
    ]);
  });

  const ocEdit = (file: string, sessionID = "s"): PermissionCall => ({
    request: { id: "p", sessionID, action: "edit", resources: [file] },
    toolName: "edit",
    toolInput: { path: file },
  });
  const ocShell = (command: string): PermissionCall => ({
    request: { id: "p", sessionID: "s", action: "shell", resources: [command] },
    toolName: "shell",
    toolInput: { command },
  });
  const ocOther = (action: string): PermissionCall => ({
    request: { id: "p", sessionID: "s", action, resources: ["*"] },
  });

  it("OpenCode: approves every ask Full sends to the user; read-only roles still refused", () => {
    const calls = [
      ...WRITES.map((file) => ocEdit(file)),
      ...COMMANDS.map(ocShell),
      ocOther("task"),
      { request: { id: "p", sessionID: "s", action: "read", resources: [LOGIN] } },
    ];
    const full = new OpenCodePolicy("full", ctx);
    const unrestricted = new OpenCodePolicy("unrestricted", ctx);
    for (const call of calls) {
      expect(full.decide(call).kind, JSON.stringify(call.request)).toBe("ask");
      expect(unrestricted.decide(call), JSON.stringify(call.request)).toEqual({ kind: "allow" });
    }
    const role = new OpenCodePolicy("unrestricted", ctx, true);
    expect(role.decide(ocEdit("src/a.ts")).kind).toBe("deny");
    expect(role.decide(ocShell(`cat ${CREDENTIAL}`)).kind).toBe("deny");
    expect(role.decide(ocShell("rm -rf build")).kind).toBe("deny");
  });

  it("OpenCode: a child session's ask is decided by the parent's policy", async () => {
    const reply = async (level: AutonomyLevel) => {
      const posts: [string, unknown][] = [];
      await handlePermission(ocEdit(OUTSIDE, "child").request, {
        client: () =>
          ({
            post: async (url: string, body: unknown) => {
              posts.push([url, body]);
            },
          }) as unknown as OpenCodeClient,
        broker: new ApprovalBroker(() => {}),
        policy: new OpenCodePolicy(level, ctx),
        // No turn is known for the child: only an ask would need one.
        mapper: {
          tool: () => undefined,
          noteDiffs: () => {},
          ctxFor: () => undefined,
        } as unknown as OpenCodeEventMapper,
        cwd: ctx.cwd,
      });
      return posts;
    };
    expect(await reply("unrestricted")).toEqual([
      ["/api/session/child/permission/p/reply", { decision: "once" }],
    ]);
    expect(await reply("full")).toEqual([
      [
        "/api/session/child/permission/p/reply",
        { decision: "reject", message: "No turn is running." },
      ],
    ]);
  });

  const acpEdit = (path: string): AcpToolState => ({
    toolCallId: "e",
    kind: "edit",
    locations: [{ path }],
  });
  const acpRun = (command: string): AcpToolState => ({
    toolCallId: "c",
    kind: "execute",
    rawInput: { command },
  });

  it("Cursor and Gemini CLI (ACP): every ask approved but the plan; refusals remain", () => {
    const calls = [
      ...WRITES.map(acpEdit),
      ...COMMANDS.map(acpRun),
      { toolCallId: "r", kind: "read", locations: [{ path: LOGIN }] } as AcpToolState,
      { toolCallId: "e", kind: "edit" } as AcpToolState,
    ];
    const full = new AcpPolicy("full", ctx);
    const unrestricted = new AcpPolicy("unrestricted", ctx);
    for (const call of calls) {
      expect(full.decide(call).kind, JSON.stringify(call)).toBe("ask");
      expect(unrestricted.decide(call), JSON.stringify(call)).toEqual({ kind: "allow" });
    }
    unrestricted.planning = true;
    expect(unrestricted.decide(acpEdit("/home/me/work/repo/src/a.ts")).kind).toBe("deny");
    expect(unrestricted.decide({ toolCallId: "m", kind: "switch_mode" })).toMatchObject({
      kind: "ask",
      action: "plan",
    });
    const role = new AcpPolicy("unrestricted", ctx, true);
    expect(role.decide(acpEdit("/home/me/work/repo/src/a.ts")).kind).toBe("deny");
    expect(role.decide(acpRun(`cat ${CREDENTIAL}`)).kind).toBe("deny");
  });
});
