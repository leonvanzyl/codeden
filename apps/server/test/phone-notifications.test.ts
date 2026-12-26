import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PHONE_NOTIFY_DELAY_MS, PhoneNotifications } from "../src/services/phone-notifications";
import type { ProjectService } from "../src/services/projects/project-service";
import { SettingsStore } from "../src/settings-store";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

const TOKENS = { ntfy: "tk_very_secret", gotify: "A_very_secret" };
const HEADER = { ntfy: "authorization", gotify: "x-gotify-key" };
const PRIVATE = "rm -rf /srv/customer-data";

let env: GithubEnv;

beforeEach(() => {
  env = createGithubEnv();
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await env.close();
});

it("keeps the tokens to their own header: never in a message, a log, the status or an event", async () => {
  const settings = new SettingsStore(join(env.dir, "settings.json"));
  const logs: string[] = [];
  const requests: { url: string; headers: Headers; init: RequestInit }[] = [];
  let respond = async () => new Response("{}");
  const service = new PhoneNotifications({
    store: env.store,
    settings,
    secrets: env.secrets,
    inbox: env.inbox,
    projects: { get: () => env.githubProject } as unknown as ProjectService,
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, headers: new Headers(init.headers), init });
      return respond();
    }) as typeof fetch,
    log: (m) => logs.push(m),
  });
  service.start();
  for (const name of ["ntfy", "gotify"] as const) {
    await env.secrets.set(`${name}.token`, TOKENS[name]);
    settings.update({
      notifications: {
        phone: {
          enabled: true,
          service: name,
          topic: "codeden-test",
          gotifyServer: "https://push.example.com",
        },
      },
    });
    const at = new Date().toISOString();
    env.inbox.put({
      id: `inbox:${name}`,
      kind: "approval",
      status: "open",
      priority: "high",
      notify: "needs_you",
      title: PRIVATE,
      body: PRIVATE,
      projectId: env.githubProject.id,
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: at,
      updatedAt: at,
      resolvedAt: null,
      resolution: null,
    });
    respond = async () => new Response("{}");
    await vi.advanceTimersByTimeAsync(PHONE_NOTIFY_DELAY_MS);
    expect(service.status().lastFailure).toBeNull();
    const sent = requests.splice(0);
    expect(sent).toHaveLength(1);
    for (const { url, headers, init } of sent) {
      expect(headers.get(HEADER[name])).toContain(TOKENS[name]);
      headers.delete(HEADER[name]);
      const visible = JSON.stringify([url, [...headers], init.body]);
      expect(visible).not.toMatch(/very_secret|customer-data/);
      // A redirect would take the token along to a server the user never named.
      expect(init.redirect).toBe("manual");
    }

    // An error's own message can quote the header.
    respond = async () => {
      throw new TypeError(`"${TOKENS[name]}" is an invalid header value`);
    };
    expect((await service.test()).lastFailure?.reason).toMatch(/could not send the message$/);
    requests.length = 0;
  }
  service.stop();
  expect(logs).toHaveLength(2);
  expect(JSON.stringify([logs, service.status(), env.events])).not.toContain("very_secret");
});
