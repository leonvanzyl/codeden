import { describe, expect, it } from "vitest";
import {
  EventEnvelope,
  GithubIssue,
  isLocalWorkUrl,
  localWorkUrl,
  Project,
  parseLocalWorkUrl,
  tracksWork,
} from "../src";

const at = "2026-12-26T10:00:00.000Z";
const envelope = { seq: 1, ts: at, sessionId: null };

describe("local work", () => {
  it("round-trips its events", () => {
    const url = localWorkUrl("p-1", 4);
    const issue = { projectId: "p-1", number: 4, title: "Say hello", state: "open", url };
    const run = {
      projectId: "p-1",
      tree: "a".repeat(40),
      commands: ["npm test"],
      state: "failure",
      results: [
        {
          command: "npm test",
          passed: false,
          timedOut: false,
          exitCode: 1,
          durationMs: 9,
          output: "no",
        },
      ],
      startedAt: at,
      finishedAt: at,
    };
    const events = [
      {
        type: "issue.opened",
        payload: {
          issue: GithubIssue.parse({
            ...issue,
            labels: [],
            author: "you",
            body: "",
            comments: 0,
            createdAt: at,
            updatedAt: at,
            closedAt: null,
          }),
        },
      },
      {
        type: "local.change.saved",
        payload: {
          change: {
            projectId: "p-1",
            number: 5,
            body: "",
            mergeSha: null,
            undoneSha: null,
            updatedAt: at,
          },
        },
      },
      {
        type: "local.comment.added",
        payload: {
          comment: { id: 1, projectId: "p-1", number: 4, author: "you", body: "Hi", createdAt: at },
        },
      },
      { type: "local.checks.finished", payload: { run } },
    ];
    for (const event of events) {
      const parsed = EventEnvelope.parse({ ...envelope, ...event });
      expect(EventEnvelope.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      expect(parsed).toMatchObject(event);
    }
  });

  it("tells its addresses from any other", () => {
    expect(parseLocalWorkUrl(localWorkUrl("p/1 ä", 12))).toEqual({
      projectId: "p/1 ä",
      number: 12,
    });
    expect(isLocalWorkUrl("https://github.com/octo/app/issues/12")).toBe(false);
    expect(parseLocalWorkUrl("codeden://work/p-1/12/files")).toBeNull();
  });

  it("belongs to factories with git alone, and keeps the repository it moves to", () => {
    const github = {
      owner: "o",
      repo: "r",
      remoteUrl: "https://github.com/o/r",
      defaultBranch: "main",
    };
    const base = {
      id: "p-1",
      name: "app",
      slug: "app",
      path: "/app",
      defaultBranch: "main",
      defaultProvider: null,
      autonomy: null,
      timezone: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
    };
    const local = Project.parse({ ...base, kind: "local", autonomyMode: "software_factory" });
    expect(tracksWork(local)).toBe(true);
    expect(tracksWork({ ...local, isGitRepo: false })).toBe(false);
    expect(tracksWork({ ...local, autonomyMode: "assisted" })).toBe(false);
    const moving = Project.parse({ ...local, pendingGithub: github });
    expect(moving).toMatchObject({ kind: "local", pendingGithub: github });
  });
});
