import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Automation,
  FACTORY_STARTER,
  type Session,
  SessionDetail,
  type StartedBy,
  StartSessionResponse,
} from "@codeden/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { automationToRow, rowToAutomation } from "../src/db/rows";
import { allowedLevel, unrestrictedRefused } from "../src/services/sessions/permissions";
import { removeTree } from "./support/remove-tree";

/**
 * #695: Unrestricted is for an agent session a person starts. Sessions the factory, a PM, the
 * orchestrator or an automation starts, and read-only roles, run at Full at most whatever the
 * defaults say, can't be raised to it, and an automation stored with it runs at Full.
 */
const USER: StartedBy = { kind: "user" };
const AGENT_STARTERS: StartedBy[] = [
  FACTORY_STARTER,
  { kind: "pm", id: "pm-1" },
  { kind: "orchestrator" },
  { kind: "automation", id: "a1" },
];

describe("who may run Unrestricted (#695)", () => {
  it("only an agent session a person started; everyone else gets Full", () => {
    expect(unrestrictedRefused({ role: "agent", startedBy: USER })).toBeNull();
    expect(allowedLevel("unrestricted", { role: "agent", startedBy: USER })).toBe("unrestricted");
    for (const startedBy of AGENT_STARTERS) {
      expect(unrestrictedRefused({ role: "agent", startedBy })).toMatch(/yourself/);
      expect(allowedLevel("unrestricted", { role: "agent", startedBy })).toBe("full");
      expect(allowedLevel("auto", { role: "agent", startedBy })).toBe("auto");
    }
    // Read-only roles, even when a person opened them.
    for (const role of ["pm", "orchestrator"] as const) {
      expect(unrestrictedRefused({ role, startedBy: USER })).toMatch(/never/);
      expect(allowedLevel("unrestricted", { role, startedBy: USER })).toBe("full");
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

describe("sessions on an Unrestricted default (#695)", () => {
  const TOKEN = "b".repeat(64);
  let home: string;
  let server: RunningServer;
  let projectId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };

  /** Start a session (it fails at once: no runner) and return it once its launch settled. */
  const start = async (startedBy: StartedBy, purpose: string): Promise<Session> => {
    const res = StartSessionResponse.parse(
      (await call("POST", "/sessions", { projectId, startedBy, purpose })).body,
    );
    if (res.status !== "started") throw new Error(res.status);
    await server.services.sessions.launching.get(res.sessionId);
    return SessionDetail.parse((await call("GET", `/sessions/${res.sessionId}`)).body).session;
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "codeden-unrestricted-"));
    const folder = join(home, "user", "work", "app");
    mkdirSync(folder, { recursive: true });
    server = await startServer({
      port: 0,
      dataDir: join(home, "data"),
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      userHome: join(home, "user"),
    });
    const created = await call("POST", "/projects", { source: { type: "local", path: folder } });
    projectId = (created.body as { project: { id: string } }).project.id;
    expect(
      (await call("PATCH", `/projects/${projectId}`, { autonomy: "unrestricted" })).status,
    ).toBe(200);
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
});
