import { agentEventToNewEvent, type Session } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FACTORY_STARTER } from "../src/services/factory/starter";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * PRs an agent opened itself, from another branch than its session's (§9 "Session linkage"). A
 * merge ends the linked session, so a wrong link would end the wrong one.
 */

let env: GithubEnv;
const P = "p-gh";
const START = Date.parse("2026-11-10T09:00:00Z");
const MINUTE = 60_000;
const url = (n: number) => `https://github.com/acme/widgets/pull/${n}`;
const linked = (n: number) => env.service.data.pr(P, n)?.sessionId ?? null;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  env = createGithubEnv();
  await env.service.syncNow(P); // the silent first import
});
afterEach(async () => {
  await env.close();
  vi.useRealTimers();
});

const session = (patch: Partial<Session> = {}) =>
  env.addSession({ createdAt: new Date(START - MINUTE).toISOString(), ...patch });

type Status = "completed" | "failed" | "in_progress";
let runs = 0;
/** One turn of `s` with a command that ran from `from` (ms after the start) for 5 s. */
function ran(s: Session, command: string, text: string, from = 0, status: Status = "completed") {
  const ids = { threadId: "t1", turnId: `u${++runs}` };
  const item = {
    id: `c${runs}`,
    kind: "tool_call",
    toolKind: "command",
    toolName: "Bash",
    command,
  } as const;
  const push = (event: Parameters<typeof agentEventToNewEvent>[1]) =>
    env.store.append([agentEventToNewEvent(s.id, event)]);
  vi.setSystemTime(START + from);
  push({ type: "thread.started", thread: { id: "t1" } });
  push({ type: "turn.started", ...ids });
  push({ type: "item.started", ...ids, item: { ...item, status: "in_progress" } });
  if (status === "in_progress") return;
  vi.setSystemTime(START + from + 5_000);
  const output = { text, truncated: false };
  push({ type: "item.completed", ...ids, item: { ...item, output, status } });
  push({ type: "turn.completed", ...ids });
}

/** A PR GitHub says was created at `ms` after the start. */
const opened = (head: string, ms = 2_000, author = "octo") =>
  env.gh.addPr(head, { author, createdAt: new Date(START + ms).toISOString() }).number;

const create = (head: string) => `gh pr create --head octo:${head} | tail -1`;

describe("PRs an agent opened from another branch", () => {
  it("links each to the session whose command opened it", async () => {
    const [s, other] = [session(), session()];
    const [a, b] = [opened("feature/a"), opened("feature/b", 3_000)];
    ran(s, "gh pr create --fill", url(a));
    ran(other, "gh pr create --fill", url(b));
    // The URL was cut off: the head branch and the time say which PR it is.
    const named = opened("feature/named", 10 * MINUTE + 2_000);
    ran(s, create("feature/named"), "hint", 10 * MINUTE);
    await env.service.syncNow(P);
    expect([a, b, named].map(linked)).toEqual([s.id, other.id, s.id]);
    expect(env.repo.get(s.id).branch).toBe(s.branch);
  });

  it("links nobody when it isn't clear who opened it, and keeps the session a PR has", async () => {
    const s = session();
    // What the agent ran while someone opened the PR `head` at `link`, and what it printed.
    const unclear: ((head: string, link: string) => [string, string, Status?])[] = [
      (_, link) => ["gh pr view 1; gh pr list", link],
      (head, link) => [`echo "gh pr create --head ${head}" && gh pr view 1`, link],
      (head, link) => [`gh pr create -R acme/gadgets --head ${head}`, link],
      (head) => [`GH_REPO=acme/gadgets gh pr create --head ${head}`, ""],
      (head) => [`cd ../gadgets && gh pr create --head ${head}`, ""],
      (head) => [`gh pr create --head ${head}`, "https://github.com/acme/gadgets/pull/7"],
      (head) => [`gh pr create --head ${head}`, "error connecting", "failed"],
      (head) => [`gh pr create --head ${head} --web`, "Opening in your browser"],
    ];
    const seen = unclear.map((run, i) => {
      const from = (i + 1) * 10 * MINUTE;
      const n = opened(`feature/${i}`, from + 2_000);
      const [command, text, status] = run(`feature/${i}`, url(n));
      ran(s, command, text, from, status);
      return n;
    });

    const stranger = opened("feature/stranger", 2_000, "mallory");
    ran(s, create("feature/stranger"), url(stranger));
    const existing = opened("feature/existing", -10 * MINUTE);
    ran(s, create("feature/existing"), url(existing));
    // Two that may have opened it: of any role, and also while one's command still runs.
    const both = opened("feature/both");
    ran(s, create("feature/both"), "");
    ran(session(), create("feature/both"), "");
    const running = opened("feature/running");
    ran(session(), create("feature/running"), "", 0, "in_progress");
    ran(s, create("feature/running"), "");
    const pms = opened("feature/pm");
    ran(session({ role: "pm" }), create("feature/pm"), url(pms));
    const builders = opened("feature/builder");
    ran(session({ startedBy: FACTORY_STARTER }), create("feature/builder"), url(builders));

    const owner = session({ branch: "feature/owned" });
    const owned = opened("feature/owned");
    ran(s, create("feature/owned"), url(owned));

    await env.service.syncNow(P);
    const nobody = [...seen, stranger, existing, both, running, pms, builders];
    expect(nobody.map(linked)).toEqual(nobody.map(() => null));
    expect(linked(owned)).toBe(owner.id);
  });
});
