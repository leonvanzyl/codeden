import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Automation,
  FACTORY_STARTER,
  RunAutomationResponse,
  type RunnerCommand,
  type Session,
  SessionDetail,
  type StartedBy,
  StartSessionResponse,
} from "@codeden/contracts";
import { classifyRead } from "@codeden/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { openDatabase } from "../src/db/client";
import { automationToRow, rowToAutomation } from "../src/db/rows";
import { EventStore } from "../src/events/store";
import type { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import { SessionLauncher } from "../src/services/sessions/launcher";
import { allowedLevel, unrestrictedRefused } from "../src/services/sessions/permissions";
import { updateSession } from "../src/services/sessions/reconfigure";
import { SessionRepo } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/**
 * #695: Unrestricted is for an agent session a person starts. Sessions the factory, a PM, the
 * orchestrator or an automation starts, and read-only roles, run at Full at most whatever the
 * defaults say, can't be raised to it, and an automation stored with it runs at Full. A project's
 * "Agents may run Unrestricted" switch lifts that for the agent work in that project only.
 */
const USER: StartedBy = { kind: "user" };
const AGENT_STARTERS: StartedBy[] = [
  FACTORY_STARTER,
  { kind: "pm", id: "pm-1" },
  { kind: "orchestrator" },
  { kind: "automation", id: "a1" },
];
const forkOf = (startedBy: StartedBy) =>
  ({ sessionId: "src", kind: "fork", startedBy }) as Session["forkedFrom"];
const OFF: string[] = [];

describe("who may run Unrestricted (#695)", () => {
  it("only an agent session a person started; everyone else gets Full", () => {
    const mine = { role: "agent" as const, projectId: "A", startedBy: USER };
    expect(unrestrictedRefused(mine, OFF)).toBeNull();
    expect(allowedLevel("unrestricted", mine, OFF)).toBe("unrestricted");
    for (const startedBy of AGENT_STARTERS) {
      const agentWork = { role: "agent" as const, projectId: "A", startedBy };
      expect(unrestrictedRefused(agentWork, OFF)).toMatch(/yourself/);
      expect(allowedLevel("unrestricted", agentWork, OFF)).toBe("full");
      expect(allowedLevel("auto", agentWork, OFF)).toBe("auto");
      // A person's fork or handoff of that work carries the same unreviewed text.
      const fork = { ...mine, forkedFrom: forkOf(startedBy) };
      expect(allowedLevel("unrestricted", fork, OFF)).toBe("full");
    }
    // A person accepting a triage decision starts a session on a brief an automation wrote.
    const triage = { ...mine, input: { from: "automation" as const } };
    expect(allowedLevel("unrestricted", triage, OFF)).toBe("full");
    expect(unrestrictedRefused({ ...triage, input: { from: "user" } }, OFF)).toBeNull();
    // Read-only roles, even when a person opened them.
    for (const role of ["pm", "orchestrator"] as const) {
      expect(unrestrictedRefused({ role, projectId: "A", startedBy: USER }, OFF)).toMatch(/never/);
      expect(allowedLevel("unrestricted", { role, projectId: "A", startedBy: USER }, OFF)).toBe(
        "full",
      );
    }
  });

  it("lets agent work run it in a project whose switch is on, and nowhere else", () => {
    const on = ["A"];
    for (const startedBy of AGENT_STARTERS) {
      const inA = { role: "agent" as const, projectId: "A", startedBy };
      expect(unrestrictedRefused(inA, on)).toBeNull();
      expect(allowedLevel("unrestricted", inA, on)).toBe("unrestricted");
      expect(allowedLevel("full", inA, on)).toBe("full");
      const fork = { role: "agent" as const, projectId: "A", startedBy: USER };
      expect(allowedLevel("unrestricted", { ...fork, forkedFrom: forkOf(startedBy) }, on)).toBe(
        "unrestricted",
      );
      // Another project, and the orchestrator's own sessions (no project), keep the clamp.
      expect(allowedLevel("unrestricted", { ...inA, projectId: "B" }, on)).toBe("full");
      expect(allowedLevel("unrestricted", { ...inA, projectId: null }, on)).toBe("full");
    }
    const triage = {
      role: "agent" as const,
      projectId: "A",
      startedBy: USER,
      input: { from: "automation" as const },
    };
    expect(allowedLevel("unrestricted", triage, on)).toBe("unrestricted");
    // The orchestrator and PMs stay read-only roles.
    for (const role of ["pm", "orchestrator"] as const) {
      expect(unrestrictedRefused({ role, projectId: "A", startedBy: USER }, on)).toMatch(/never/);
    }
  });

  it("reads an automation stored with Unrestricted as Full", () => {
    const now = new Date().toISOString();
    const base = automationToRow(
      Automation.parse({
        id: "a1",
        name: "Lint",
        description: null,
        source: "database",
        templateId: null,
        trigger: { type: "manual" },
        action: { type: "message_pm", message: "hi" },
        target: { type: "project", projectId: "p1" },
        createdAt: now,
        updatedAt: now,
      }),
    );
    const stored = (action: unknown) =>
      rowToAutomation({ ...base, action, approvedAutonomy: "unrestricted" } as never);
    const session = stored({ type: "start_session", prompt: "Lint", autonomy: "unrestricted" });
    expect(session.action).toMatchObject({ autonomy: "full" });
    expect(session.approvedAutonomy).toBe("full");
    const triage = stored({ type: "triage", policy: { autonomy: "unrestricted" } });
    expect(triage.action).toMatchObject({ policy: { autonomy: "full" } });
  });
});

describe("what reaches the runner (#695)", () => {
  const pmSession: Session = {
    ...sampleSession,
    id: "s-pm",
    projectId: "A",
    startedBy: { kind: "pm" },
  };

  it("sends Full for agent work whose stored level says Unrestricted, unless its project's switch is on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeden-unrestricted-runner-"));
    const database = openDatabase(join(dir, "codeden.db"));
    try {
      const repo = new SessionRepo(database.db, new EventStore(database.db));
      repo.create(pmSession, {
        workspaceMode: "worktree",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
      });
      const sent: RunnerCommand[] = [];
      const runner = {
        request: async (command: RunnerCommand) => {
          sent.push(command);
          return {};
        },
      } as unknown as RunnerPort;
      await updateSession(repo, runner, pmSession.id, { autonomy: "unrestricted" }, OFF);
      await updateSession(repo, runner, pmSession.id, { autonomy: "unrestricted" }, ["B"]);
      await updateSession(repo, runner, pmSession.id, { autonomy: "unrestricted" }, ["A"]);
      expect(sent.map((c) => (c as { autonomy?: string }).autonomy)).toEqual([
        "full",
        "full",
        "unrestricted",
      ]);
    } finally {
      database.close();
      await removeTree(dir);
    }
  });

  it("launches it at the level its project allows, with CodeDen's guards still in place", () => {
    const home = join(tmpdir(), "codeden-unrestricted-home");
    let on: string[] = [];
    const runner = {
      mcpProxyUrl: () => null,
      providers: () => [],
    } as unknown as RunnerPort;
    const launcher = new SessionLauncher({
      repo: {} as SessionRepo,
      projects: { get: () => null } as unknown as ProjectService,
      runner,
      inbox: {} as never,
      home,
      worktreesDir: join(home, "wt"),
      orchestratorDir: join(home, "orchestrator"),
      tokens: {} as never,
      agentsUnrestricted: () => on,
    });
    const session = { ...pmSession, autonomy: "unrestricted" as const, cwd: "/work/repo" };
    const off = launcher.sessionOptions(session);
    expect(off.autonomy).toBe("full");
    expect(off.systemPrompt).toContain("Your permission level is Full");
    on = ["A"];
    const opts = launcher.sessionOptions(session);
    expect(opts).toMatchObject({ autonomy: "unrestricted", readOnly: false, codedenHome: home });
    expect(opts.systemPrompt).toContain("Your permission level is Unrestricted");
    // The level changes, not the guards: CodeDen's credentials still ask at every level
    // (`unrestricted-level.test.ts` in the providers checks each provider at Unrestricted).
    const token = classifyRead(join(home, "install-token"), {
      cwd: "/work/repo",
      codedenHome: home,
    });
    expect(token).toMatchObject({ risky: true, codeden: true });
  });
});

describe("sessions on an Unrestricted default (#695)", () => {
  const TOKEN = "b".repeat(64);
  let home: string;
  let server: RunningServer;
  let projectId: string;
  let otherId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };

  /** A session once its launch settled (it fails at once: no runner). */
  const settled = async (id: string): Promise<Session> => {
    await server.services.sessions.launching.get(id);
    return SessionDetail.parse((await call("GET", `/sessions/${id}`)).body).session;
  };
  const start = async (
    startedBy: StartedBy,
    purpose: string,
    input?: unknown,
    inProject?: string,
  ) => {
    const res = StartSessionResponse.parse(
      (
        await call("POST", "/sessions", {
          projectId: inProject ?? projectId,
          startedBy,
          purpose,
          input,
        })
      ).body,
    );
    if (res.status !== "started") throw new Error(res.status);
    return settled(res.sessionId);
  };
  const addProject = async (name: string) => {
    const folder = join(home, "user", "work", name);
    mkdirSync(folder, { recursive: true });
    const created = await call("POST", "/projects", { source: { type: "local", path: folder } });
    const id = (created.body as { project: { id: string } }).project.id;
    expect((await call("PATCH", `/projects/${id}`, { autonomy: "unrestricted" })).status).toBe(200);
    return id;
  };
  const setSwitch = async (projects: string[]) => {
    const res = await call("PATCH", "/settings", {
      autonomy: { agentsUnrestrictedProjects: projects },
    });
    expect(res.status).toBe(200);
  };
  const runAutomation = async (inProject: string) => {
    const created = await call("POST", "/automations", {
      projectId: inProject,
      name: `Nightly ${Math.random()}`,
      trigger: { type: "manual" },
      action: { type: "start_session", prompt: "Tidy up" },
    });
    expect(created.status).toBe(201);
    const id = (created.body as { automation: { id: string } }).automation.id;
    const ran = RunAutomationResponse.parse(
      (await call("POST", `/automations/${id}/run`, { projectId: inProject })).body,
    );
    if (ran.status !== "started" || !ran.sessionId) throw new Error(ran.status);
    return settled(ran.sessionId);
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "codeden-unrestricted-"));
    server = await startServer({
      port: 0,
      dataDir: join(home, "data"),
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      userHome: join(home, "user"),
    });
    projectId = await addProject("app");
    otherId = await addProject("other");
  });
  afterAll(async () => {
    await server?.close();
    await removeTree(home);
  });

  it("starts a person's session on it, and the factory's, a PM's or an automation's on Full", async () => {
    expect((await start(USER, "Mine")).autonomy).toBe("unrestricted");
    for (const [i, startedBy] of AGENT_STARTERS.entries()) {
      const session = await start(startedBy, `Agent work ${i}`);
      expect(session.autonomy, startedBy.kind).toBe("full");
      // Nor can anyone raise it afterwards: the level picker and Apply to open sessions.
      const raised = await call("PATCH", `/sessions/${session.id}`, { autonomy: "unrestricted" });
      expect(raised.status).toBe(400);
      expect(raised.body).toMatchObject({ error: { code: "unrestricted_refused" } });
    }
  });

  it("starts an accepted triage decision's session, on a brief an automation wrote, on Full", async () => {
    const input = { text: "Fix the flaky test", from: "automation" };
    expect((await start(USER, "Triaged", input)).autonomy).toBe("full");
  });

  it("runs an automation that names no level on Full, even by Run now", async () => {
    expect((await runAutomation(projectId)).autonomy).toBe("full");
  });

  it("lets agent work in a project whose switch is on run Unrestricted, and only there", async () => {
    await setSwitch([projectId]);
    try {
      for (const [i, startedBy] of AGENT_STARTERS.entries()) {
        const inA = await start(startedBy, `Switched work ${i}`);
        expect(inA.autonomy, startedBy.kind).toBe("unrestricted");
        const inB = await start(startedBy, `Other work ${i}`, undefined, otherId);
        expect(inB.autonomy, startedBy.kind).toBe("full");
        // Raising follows the same rule.
        expect(
          (await call("PATCH", `/sessions/${inB.id}`, { autonomy: "unrestricted" })).status,
        ).toBe(400);
      }
      const lowered = await start({ kind: "pm", id: "pm-1" }, "Raised again");
      await call("PATCH", `/sessions/${lowered.id}`, { autonomy: "full" });
      const raised = await call("PATCH", `/sessions/${lowered.id}`, { autonomy: "unrestricted" });
      expect(raised.status).toBe(200);
      const triage = { text: "Fix the flaky test", from: "automation" };
      expect((await start(USER, "Triaged here", triage)).autonomy).toBe("unrestricted");
      expect((await runAutomation(projectId)).autonomy).toBe("unrestricted");
      expect((await runAutomation(otherId)).autonomy).toBe("full");
      // Automations still can't ask for it themselves.
      const asked = await call("POST", "/automations", {
        projectId,
        name: "Asks for it",
        trigger: { type: "manual" },
        action: { type: "start_session", prompt: "x", autonomy: "unrestricted" },
      });
      expect(asked.status).toBe(400);
    } finally {
      await setSwitch([]);
    }
  });

  it("doesn't let the orchestrator hand a project Settings' Unrestricted default", async () => {
    const updateProject = (autonomy: string | null) =>
      server.services.tools.call(
        "update_project",
        { projectId, autonomy },
        {
          role: "orchestrator",
          sessionId: "orchestrator",
          projectId: null,
          caller: "mcp",
          signal: new AbortController().signal,
        },
      );
    await call("PATCH", "/settings", { autonomy: { default: "unrestricted" } });
    try {
      expect(await updateProject(null)).toMatchObject({ isError: true, text: /only the user/ });
      expect(await updateProject("unrestricted")).toMatchObject({ isError: true });
    } finally {
      await call("PATCH", "/settings", { autonomy: { default: "auto" } });
    }
    expect(await updateProject(null)).not.toMatchObject({ isError: true });
    // Back to the project's own Unrestricted for the tests that follow.
    expect(
      (await call("PATCH", `/projects/${projectId}`, { autonomy: "unrestricted" })).status,
    ).toBe(200);
  });

  it("moves the project's open agent work to Full when the switch is turned off", async () => {
    await setSwitch([projectId]);
    const withStatus = async (startedBy: StartedBy, purpose: string, status: Session["status"]) => {
      const session = await start(startedBy, purpose);
      expect(session.autonomy).toBe("unrestricted");
      server.services.sessionRepo.update(session.id, (s) => ({ ...s, status }));
      return session.id;
    };
    const work = await withStatus({ kind: "pm", id: "pm-1" }, "Idle when turned off", "idle");
    // A failed turn leaves the agent running for the next message.
    const failed = await withStatus(FACTORY_STARTER, "Failed when turned off", "failed");
    const done = await withStatus(FACTORY_STARTER, "Done before", "completed");
    const mine = await withStatus(USER, "Mine stays", "idle");
    await setSwitch([]);
    const deadline = Date.now() + 60_000;
    const levelOf = async (id: string) => (await settled(id)).autonomy;
    while (
      ((await levelOf(work)) !== "full" || (await levelOf(failed)) !== "full") &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await levelOf(work)).toBe("full");
    expect(await levelOf(failed)).toBe("full");
    // Ended work runs at Full if it is ever resumed (`allowedLevel` at launch).
    expect(await levelOf(done)).toBe("unrestricted");
    expect(await levelOf(mine)).toBe("unrestricted");
  });
});
