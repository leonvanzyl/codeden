import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeProviderConfig, ForgeRepo, GithubIssue, GithubPr } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { triggersCi } from "../src/services/factory/ci-policy";
import { prDiffKey } from "../src/services/factory/diff-key";
import { GiteaForgeAdapter } from "../src/services/forge/gitea-adapter";
import { GiteaAuth, parseTeaConfig } from "../src/services/forge/gitea-auth";
import {
  combineGiteaPrFiles,
  computeReviewDecision,
  giteaToRestIssue,
  normalizeGiteaTimestamp,
  splitUnifiedDiff,
  summarizeGiteaStatus,
  toGiteaPr,
} from "../src/services/forge/gitea-diff";
import { toGithubIssue } from "../src/services/github/diff";
import { MemorySecretStore } from "../src/services/secrets";

const PROVIDER = ForgeProviderConfig.parse({
  id: "local-gitea",
  name: "Local Gitea",
  type: "gitea",
  baseUrl: "http://localhost:3000",
  sshHost: "gitea-local",
});

const REPO = ForgeRepo.parse({
  providerId: "local-gitea",
  providerType: "gitea",
  baseUrl: "http://localhost:3000",
  owner: "alice",
  repo: "widgets",
  remoteUrl: "http://localhost:3000/alice/widgets.git",
  defaultBranch: "main",
});

function jsonRes(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Minimal stateful fake Gitea API v1 server covering every CodeDen operation. */
function createFakeGitea() {
  const state = {
    validToken: "gitea-pat-1",
    labels: [{ id: 10, name: "bug" }],
    nextLabelId: 11,
    issues: [
      {
        number: 1,
        title: "Broken button",
        state: "open" as "open" | "closed",
        html_url: "http://localhost:3000/alice/widgets/issues/1",
        labels: [{ id: 10, name: "bug" }],
        user: { login: "alice" },
        body: "Clicking submit fails.",
        comments: 1,
        created_at: "2026-12-01T10:00:00Z",
        updated_at: "2026-12-01T11:00:00Z",
        closed_at: null as string | null,
      },
    ],
    comments: new Map<
      number,
      Array<{
        id: number;
        user: { login: string };
        body: string;
        created_at: string;
        html_url: string;
      }>
    >([
      [
        1,
        [
          {
            id: 101,
            user: { login: "bob" },
            body: "Can reproduce on Linux.",
            created_at: "2026-12-01T10:30:00Z",
            html_url: "http://localhost:3000/alice/widgets/issues/1#issuecomment-101",
          },
        ],
      ],
    ]),
    prs: [
      {
        number: 2,
        title: "Fix submit button",
        body: "Fixes #1",
        state: "open" as "open" | "closed",
        html_url: "http://localhost:3000/alice/widgets/pulls/2",
        draft: false,
        merged: false,
        merged_at: null as string | null,
        merge_commit_sha: null as string | null,
        closed_at: null as string | null,
        created_at: "2026-12-01T12:00:00Z",
        updated_at: "2026-12-01T12:30:00Z",
        mergeable: true,
        user: { login: "alice" },
        head: {
          ref: "codeden/fix-button",
          sha: "head111",
          repo: { full_name: "alice/widgets" },
        },
        base: { ref: "main", sha: "base000" },
        additions: 5,
        deletions: 2,
        changed_files: 1,
        requested_reviewers: [{ login: "carol" }],
      },
    ],
    reviews: new Map<
      number,
      Array<{
        id: number;
        user: { login: string };
        state: string;
        body: string;
        submitted_at: string;
        html_url: string;
      }>
    >([
      [
        2,
        [
          {
            id: 201,
            user: { login: "bob" },
            state: "APPROVED",
            body: "Looks great!",
            submitted_at: "2026-12-01T12:15:00Z",
            html_url: "http://localhost:3000/alice/widgets/pulls/2#issuecomment-201",
          },
        ],
      ],
    ]),
    branches: new Map<string, string>([["main", "merge999"]]),
    filesByRef: new Map<string, Map<string, { sha: string; content: string }>>([
      [
        "parent888",
        new Map([
          [
            "src/app.ts",
            {
              sha: "blob-old",
              content: Buffer.from("export const ok = true;\n").toString("base64"),
            },
          ],
        ]),
      ],
      [
        "merge999",
        new Map([
          [
            "src/app.ts",
            {
              sha: "blob-new",
              content: Buffer.from("export const ok = false;\n").toString("base64"),
            },
          ],
          ["src/bad.ts", { sha: "blob-bad", content: Buffer.from("oops\n").toString("base64") }],
        ]),
      ],
    ]),
    batchCommits: [] as Array<{ branch: string; message: string; files: unknown[] }>,
    mergedRequests: [] as Array<Record<string, unknown>>,
    updatedBranches: [] as number[],
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `token ${state.validToken}`) {
      return jsonRes({ message: "unauthorized" }, 401);
    }
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (method === "GET" && path === "/user") return jsonRes({ login: "alice" });
    if (method === "GET" && path === "/repos/alice/widgets") {
      return jsonRes({ name: "widgets", has_actions: true });
    }
    if (method === "GET" && path === "/repos/alice/widgets/contents/.gitea/workflows") {
      return jsonRes([{ name: "ci.yml", type: "file" }]);
    }

    // Collaborator permissions
    const perm = /^\/repos\/alice\/widgets\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (method === "GET" && perm?.[1]) {
      const who = decodeURIComponent(perm[1]).toLowerCase();
      if (who === "alice") return jsonRes({ permission: "admin" });
      if (who === "bob") return jsonRes({ permission: "write" });
      return jsonRes({ permission: "read" });
    }

    // Labels
    if (method === "GET" && path === "/repos/alice/widgets/labels") return jsonRes(state.labels);
    if (method === "POST" && path === "/repos/alice/widgets/labels") {
      const created = { id: state.nextLabelId++, name: rawBody.name as string };
      state.labels.push(created);
      return jsonRes(created, 201);
    }

    // Issues list & CRUD
    if (method === "GET" && path === "/repos/alice/widgets/issues") {
      const filterState = url.searchParams.get("state") ?? "open";
      const all = [
        ...state.issues,
        ...state.prs.map((p) => ({
          number: p.number,
          title: p.title,
          state: p.state,
          html_url: p.html_url,
          labels: [],
          user: p.user,
          body: p.body,
          comments: 0,
          created_at: p.created_at,
          updated_at: p.updated_at,
          closed_at: p.closed_at,
          pull_request: { merged: p.merged, merged_at: p.merged_at },
        })),
      ];
      return jsonRes(filterState === "all" ? all : all.filter((i) => i.state === filterState));
    }
    if (method === "POST" && path === "/repos/alice/widgets/issues") {
      const num =
        Math.max(...state.issues.map((i) => i.number), ...state.prs.map((p) => p.number)) + 1;
      const labelIds: number[] = rawBody.labels ?? [];
      const labels = state.labels.filter((l) => labelIds.includes(l.id));
      const issue = {
        number: num,
        title: rawBody.title as string,
        state: "open" as const,
        html_url: `http://localhost:3000/alice/widgets/issues/${num}`,
        labels,
        user: { login: "alice" },
        body: (rawBody.body as string) ?? "",
        comments: 0,
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T00:00:00Z",
        closed_at: null,
      };
      state.issues.push(issue);
      return jsonRes(issue, 201);
    }

    const issueMatch = /^\/repos\/alice\/widgets\/issues\/(\d+)$/.exec(path);
    if (issueMatch?.[1]) {
      const num = Number(issueMatch[1]);
      const found = state.issues.find((i) => i.number === num);
      if (!found) return jsonRes({ message: "not found" }, 404);
      if (method === "GET") return jsonRes(found);
      if (method === "PATCH") {
        if (rawBody.state) found.state = rawBody.state;
        return jsonRes(found);
      }
    }

    const issueLabels = /^\/repos\/alice\/widgets\/issues\/(\d+)\/labels(?:\/(\d+))?$/.exec(path);
    if (issueLabels?.[1]) {
      const num = Number(issueLabels[1]);
      const found = state.issues.find((i) => i.number === num);
      if (!found) return jsonRes({ message: "not found" }, 404);
      if (method === "POST") {
        for (const id of rawBody.labels as number[]) {
          const lbl = state.labels.find((l) => l.id === id);
          if (lbl && !found.labels.some((x) => x.id === lbl.id)) found.labels.push(lbl);
        }
        return jsonRes(found.labels);
      }
      if (method === "DELETE" && issueLabels[2]) {
        const id = Number(issueLabels[2]);
        found.labels = found.labels.filter((l) => l.id !== id);
        return new Response(null, { status: 204 });
      }
    }

    const issueComments = /^\/repos\/alice\/widgets\/issues\/(\d+)\/comments$/.exec(path);
    if (issueComments?.[1]) {
      const num = Number(issueComments[1]);
      const list = state.comments.get(num) ?? [];
      if (method === "GET") return jsonRes(list);
      if (method === "POST") {
        const entry = {
          id: 500 + list.length,
          user: { login: "alice" },
          body: rawBody.body as string,
          created_at: "2026-12-06T00:05:00Z",
          html_url: `http://localhost:3000/alice/widgets/issues/${num}#issuecomment-${500 + list.length}`,
        };
        list.push(entry);
        state.comments.set(num, list);
        return jsonRes(entry, 201);
      }
    }

    // Pull requests
    if (method === "GET" && path === "/repos/alice/widgets/pulls") {
      const filterState = url.searchParams.get("state") ?? "open";
      return jsonRes(
        filterState === "all" ? state.prs : state.prs.filter((p) => p.state === filterState),
      );
    }
    if (method === "POST" && path === "/repos/alice/widgets/pulls") {
      const num =
        Math.max(...state.issues.map((i) => i.number), ...state.prs.map((p) => p.number)) + 1;
      const pr = {
        number: num,
        title: rawBody.title as string,
        body: (rawBody.body as string) ?? "",
        state: "open" as const,
        html_url: `http://localhost:3000/alice/widgets/pulls/${num}`,
        draft: /^wip:/i.test(rawBody.title as string),
        merged: false,
        merged_at: null,
        merge_commit_sha: null,
        closed_at: null,
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T00:00:00Z",
        mergeable: true,
        user: { login: "alice" },
        head: {
          ref: rawBody.head as string,
          sha: "newhead222",
          repo: { full_name: "alice/widgets" },
        },
        base: { ref: rawBody.base as string, sha: "base000" },
        additions: 1,
        deletions: 0,
        changed_files: 1,
        requested_reviewers: [],
      };
      state.prs.push(pr);
      return jsonRes(pr, 201);
    }

    const prDiff = /^\/repos\/alice\/widgets\/pulls\/(\d+)\.diff$/.exec(path);
    if (method === "GET" && prDiff?.[1]) {
      return new Response(
        "diff --git a/src/btn.tsx b/src/btn.tsx\n--- a/src/btn.tsx\n+++ b/src/btn.tsx\n@@ -1 +1 @@\n-old\n+new\n",
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    }

    const prFiles = /^\/repos\/alice\/widgets\/pulls\/(\d+)\/files$/.exec(path);
    if (method === "GET" && prFiles?.[1]) {
      return jsonRes([{ filename: "src/btn.tsx", status: "changed", additions: 5, deletions: 2 }]);
    }

    const prReviews = /^\/repos\/alice\/widgets\/pulls\/(\d+)\/reviews$/.exec(path);
    if (method === "GET" && prReviews?.[1]) {
      return jsonRes(state.reviews.get(Number(prReviews[1])) ?? []);
    }

    const prCommits = /^\/repos\/alice\/widgets\/pulls\/(\d+)\/commits$/.exec(path);
    if (method === "GET" && prCommits?.[1]) {
      return jsonRes([{ sha: "head111", commit: { message: "fix: button click\n\ndetails" } }]);
    }

    const prMerge = /^\/repos\/alice\/widgets\/pulls\/(\d+)\/merge$/.exec(path);
    if (method === "POST" && prMerge?.[1]) {
      const pr = state.prs.find((p) => p.number === Number(prMerge[1]));
      if (!pr) return jsonRes({ message: "not found" }, 404);
      state.mergedRequests.push(rawBody);
      pr.merged = true;
      pr.state = "closed";
      pr.merge_commit_sha = "merged777";
      pr.merged_at = "2026-12-06T00:10:00Z";
      return new Response(null, { status: 200 });
    }

    const prUpdate = /^\/repos\/alice\/widgets\/pulls\/(\d+)\/update$/.exec(path);
    if (method === "POST" && prUpdate?.[1]) {
      state.updatedBranches.push(Number(prUpdate[1]));
      return jsonRes({});
    }

    const prMatch = /^\/repos\/alice\/widgets\/pulls\/(\d+)$/.exec(path);
    if (prMatch?.[1]) {
      const pr = state.prs.find((p) => p.number === Number(prMatch[1]));
      if (!pr) return jsonRes({ message: "not found" }, 404);
      if (method === "GET") return jsonRes(pr);
      if (method === "PATCH") {
        if (rawBody.title !== undefined) pr.title = rawBody.title;
        if (rawBody.body !== undefined) pr.body = rawBody.body;
        if (rawBody.state !== undefined) pr.state = rawBody.state;
        return jsonRes(pr);
      }
    }

    // Commit statuses
    const statusMatch = /^\/repos\/alice\/widgets\/commits\/([^/]+)\/status$/.exec(path);
    if (method === "GET" && statusMatch?.[1]) {
      return jsonRes({
        state: "success",
        statuses: [
          { context: "ci/test", status: "success", target_url: "http://localhost:3000/runs/1" },
        ],
      });
    }

    // Branches
    if (method === "POST" && path === "/repos/alice/widgets/branches") {
      const name = rawBody.new_branch_name as string;
      const from = (rawBody.old_ref_name ?? rawBody.old_branch_name ?? "main") as string;
      state.branches.set(name, state.branches.get(from) ?? from);
      return jsonRes({ name, commit: { id: state.branches.get(name) } }, 201);
    }
    const branchMatch = /^\/repos\/alice\/widgets\/branches\/(.+)$/.exec(path);
    if (branchMatch?.[1]) {
      const name = decodeURIComponent(branchMatch[1]);
      if (method === "GET") {
        const sha = state.branches.get(name);
        if (!sha) return jsonRes({ message: "not found" }, 404);
        return jsonRes({ name, commit: { id: sha } });
      }
      if (method === "DELETE") {
        state.branches.delete(name);
        return new Response(null, { status: 204 });
      }
    }

    // Batch & single contents
    if (method === "POST" && path === "/repos/alice/widgets/contents") {
      state.batchCommits.push(rawBody);
      return jsonRes({ commit: { sha: "evidsha123" } }, 201);
    }
    const contentMatch = /^\/repos\/alice\/widgets\/contents\/(.+)$/.exec(path);
    if (contentMatch?.[1]) {
      const filePath = decodeURIComponent(contentMatch[1]);
      const ref = url.searchParams.get("ref") ?? "main";
      if (method === "GET") {
        const file = state.filesByRef.get(ref)?.get(filePath);
        if (!file) return jsonRes({ message: "not found" }, 404);
        return jsonRes(file);
      }
      if (method === "POST" || method === "PUT") {
        const branch = rawBody.branch as string;
        const map = state.filesByRef.get(branch) ?? new Map();
        map.set(filePath, { sha: "newblob", content: rawBody.content as string });
        state.filesByRef.set(branch, map);
        return jsonRes({ commit: { sha: "visioncommit1" } }, 201);
      }
    }

    // Compare commits (real Gitea schema: `{ total_commits, commits: [{ sha, files }] }`, no top-level `files`)
    const compareMatch = /^\/repos\/alice\/widgets\/compare\/(.+)$/.exec(path);
    if (method === "GET" && compareMatch?.[1]) {
      const spec = decodeURIComponent(compareMatch[1]);
      if (spec === "parent888...merge999") {
        return jsonRes({
          total_commits: 1,
          commits: [
            {
              sha: "merge999",
              files: [
                { filename: "src/app.ts", status: "modified" },
                { filename: "src/bad.ts", status: "added" },
              ],
            },
          ],
        });
      }
      return jsonRes({
        total_commits: 2,
        commits: [
          { sha: "c1", files: [{ filename: "README.md", status: "modified" }] },
          { sha: "c2", files: [{ filename: "src/app.ts", status: "modified" }] },
        ],
      });
    }

    // Recursive git trees & blobs (for giteaRevertMerge)
    const gitTree = /^\/repos\/alice\/widgets\/git\/trees\/([^/]+)$/.exec(path);
    if (method === "GET" && gitTree?.[1]) {
      const sha = decodeURIComponent(gitTree[1]);
      if (sha === "parent888") {
        return jsonRes({
          sha: "tree-good",
          truncated: false,
          tree: [{ path: "src/app.ts", mode: "100644", type: "blob", sha: "blob-old" }],
        });
      }
      if (sha === "merge999") {
        return jsonRes({
          sha: "tree-bad",
          truncated: false,
          tree: [
            { path: "src/app.ts", mode: "100644", type: "blob", sha: "blob-new" },
            { path: "src/bad.ts", mode: "100644", type: "blob", sha: "blob-bad" },
          ],
        });
      }
    }

    const gitBlob = /^\/repos\/alice\/widgets\/git\/blobs\/([^/]+)$/.exec(path);
    if (method === "GET" && gitBlob?.[1]) {
      const sha = decodeURIComponent(gitBlob[1]);
      if (sha === "blob-old") {
        return jsonRes({
          sha: "blob-old",
          content: Buffer.from("export const ok = true;\n").toString("base64"),
        });
      }
    }

    // Git commit objects (for revertMatches & revertMerge)
    const gitCommit = /^\/repos\/alice\/widgets\/git\/commits\/([^/]+)$/.exec(path);
    if (method === "GET" && gitCommit?.[1]) {
      const sha = decodeURIComponent(gitCommit[1]);
      if (sha === "merge999") {
        return jsonRes({
          sha: "merge999",
          parents: [{ sha: "parent888" }],
          commit: { tree: { sha: "tree-bad" } },
        });
      }
      if (sha === "parent888") {
        return jsonRes({
          sha: "parent888",
          parents: [{ sha: "root000" }],
          commit: { tree: { sha: "tree-good" } },
        });
      }
      if (sha === "revert111") {
        return jsonRes({
          sha: "revert111",
          parents: [{ sha: "merge999" }],
          commit: { tree: { sha: "tree-good" } },
        });
      }
    }

    // Commit list (mainShaAt)
    if (method === "GET" && path === "/repos/alice/widgets/commits") {
      return jsonRes([
        { sha: "newer", commit: { committer: { date: "2026-12-06T12:00:00Z" } } },
        { sha: "older", commit: { committer: { date: "2026-12-05T12:00:00Z" } } },
      ]);
    }

    return jsonRes({ message: `unhandled ${method} ${path}` }, 404);
  };

  return { state, fakeFetch };
}

describe("Gitea auth & tea config parsing", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("parses tea CLI config.yml logins and inherits matching token", async () => {
    const entries = parseTeaConfig(`
logins:
  - name: work
    url: https://git.corp.local
    token: work-tok
  - name: local
    url: http://localhost:3000/
    token: local-tea-tok
    default: true
`);
    expect(entries).toHaveLength(2);
    expect(entries[1]?.token).toBe("local-tea-tok");

    const home = mkdtempSync(join(tmpdir(), "codeden-tea-"));
    temps.push(home);
    mkdirSync(join(home, ".config", "tea"), { recursive: true });
    writeFileSync(
      join(home, ".config", "tea", "config.yml"),
      `logins:\n  - name: local\n    url: http://localhost:3000/\n    token: from-tea-file\n`,
    );

    const secrets = new MemorySecretStore();
    const auth = new GiteaAuth({ config: PROVIDER, secrets, userHome: home, env: {} });
    expect(await auth.token()).toEqual({ value: "from-tea-file", source: "tea" });

    // Keychain token takes precedence over tea config.
    await secrets.set("forge.local-gitea.token", "from-keychain");
    auth.invalidate();
    expect(await auth.token()).toEqual({ value: "from-keychain", source: "keychain" });
  });

  it("refuses named teaLogin whose URL does not match provider baseUrl", async () => {
    const home = mkdtempSync(join(tmpdir(), "codeden-tea-url-"));
    temps.push(home);
    mkdirSync(join(home, ".config", "tea"), { recursive: true });
    writeFileSync(
      join(home, ".config", "tea", "config.yml"),
      [
        "logins:",
        "  - name: prod",
        "    url: https://git.prod.internal",
        '    token: "prod#secret"',
        "    ssh_key_paths:",
        "      - ~/.ssh/id_ed25519",
        "  - name: local-a",
        "    url: http://localhost:3000",
        "    token: tok-a",
        "  - name: local-default",
        "    url: http://localhost:3000",
        "    token: tok-default",
        "    default: true",
      ].join("\n"),
    );

    const secrets = new MemorySecretStore();
    // Named teaLogin pointing at a different server URL must never be reused here.
    const mismatched = new GiteaAuth({
      config: { ...PROVIDER, teaLogin: "prod" },
      secrets,
      userHome: home,
      env: {},
    });
    expect(await mismatched.token()).toBeNull();

    // Without teaLogin, prefers the `default: true` entry matching baseUrl.
    const def = new GiteaAuth({ config: PROVIDER, secrets, userHome: home, env: {} });
    expect(await def.token()).toEqual({ value: "tok-default", source: "tea" });

    // Preserves `#` inside quoted tokens and ignores nested YAML lists.
    const prod = new GiteaAuth({
      config: { ...PROVIDER, baseUrl: "https://git.prod.internal", teaLogin: "prod" },
      secrets,
      userHome: home,
      env: {},
    });
    expect(await prod.token()).toEqual({ value: "prod#secret", source: "tea" });
  });
});

describe("Gitea diff & status helpers", () => {
  it("splits unified diffs and combines with /files metadata", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "diff --git a/dir/my file.ts b/dir/my file.ts",
      "--- a/dir/my file.ts",
      "+++ b/dir/my file.ts",
      "@@ -0,0 +1 @@",
      "+hello",
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      "@@ -0,0 +1 @@",
      "+espresso",
      "diff --git a/a/old.ts b/b/new.ts",
      "similarity index 100%",
      "rename from a/old.ts",
      "rename to b/new.ts",
    ].join("\n");
    const map = splitUnifiedDiff(diff);
    expect(map.get("a.ts")).toContain("+y");
    expect(map.get("dir/my file.ts")).toContain("+hello");
    expect(map.get("café.ts")).toContain("+espresso");
    expect(map.get("b/new.ts")).toContain("rename to b/new.ts");
    expect(map.get("a/old.ts")).toContain("rename from a/old.ts");

    const files = combineGiteaPrFiles(
      [
        { filename: "a.ts", status: "changed", additions: 1, deletions: 1 },
        { filename: "dir/my file.ts", status: "added", additions: 1, deletions: 0 },
        { filename: "café.ts", status: "added", additions: 1, deletions: 0 },
      ],
      diff,
    );
    expect(files[0]?.status).toBe("modified");
    expect(files[0]?.patch).toContain("diff --git a/a.ts b/a.ts");
    expect(files[1]?.patch).toContain("+hello");
    expect(files[2]?.patch).toContain("+espresso");
  });

  it("summarizes commit statuses and computes review decisions", () => {
    const checks = summarizeGiteaStatus({
      state: "failure",
      statuses: [
        { context: "ci/build", status: "success", target_url: "http://localhost:3000/1" },
        { context: "ci/build", status: "failure", target_url: "http://localhost:3000/0" },
        { context: "ci/lint", status: "failure", target_url: "http://localhost:3000/2" },
      ],
    });
    expect(checks.state).toBe("failure");
    expect(checks.total).toBe(2);
    expect(checks.passed).toBe(1);
    expect(checks.failed).toBe(1);

    // Gitea returns `{ state: "pending", statuses: [] }` when zero CI statuses exist.
    expect(summarizeGiteaStatus({ state: "pending", statuses: [] })).toEqual({
      state: "none",
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      checks: [],
    });
    expect(summarizeGiteaStatus({ state: "pending", statuses: null }).state).toBe("none");
    expect(summarizeGiteaStatus(null).state).toBe("none");

    expect(
      computeReviewDecision([
        {
          id: "1",
          author: "bob",
          state: "changes_requested",
          body: "",
          submittedAt: null,
          url: null,
        },
        { id: "2", author: "bob", state: "approved", body: "", submittedAt: null, url: null },
      ]),
    ).toBe("approved");
  });

  it("normalizes timezone-offset and Go zero timestamps to UTC ISO strings", () => {
    expect(normalizeGiteaTimestamp("2026-12-07T22:30:00-08:00")).toBe("2026-12-08T06:30:00.000Z");
    expect(normalizeGiteaTimestamp("2026-12-08T01:15:30+02:00")).toBe("2026-12-07T23:15:30.000Z");
    expect(normalizeGiteaTimestamp("0001-01-01T00:00:00Z")).toBeNull();
    expect(normalizeGiteaTimestamp(null)).toBeNull();

    const rest = giteaToRestIssue(
      {
        number: 1,
        title: "Offset timestamp issue",
        state: "open",
        html_url: "http://localhost:3000/alice/widgets/issues/1",
        created_at: "2026-12-07T22:30:00-08:00",
        updated_at: "2026-12-07T22:31:00-08:00",
        closed_at: "0001-01-01T00:00:00Z",
      },
      "http://localhost:3000",
      "alice",
      "widgets",
    );
    const parsedIssue = GithubIssue.parse(toGithubIssue("p1", rest));
    expect(parsedIssue.createdAt).toBe("2026-12-08T06:30:00.000Z");
    expect(parsedIssue.updatedAt).toBe("2026-12-08T06:31:00.000Z");
    expect(parsedIssue.closedAt).toBeNull();

    const parsedPr = GithubPr.parse(
      toGiteaPr({
        projectId: "p1",
        pr: {
          number: 2,
          title: "Offset PR",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/2",
          created_at: "2026-12-07T22:30:00-08:00",
          updated_at: "2026-12-07T22:35:00-08:00",
          merged_at: "0001-01-01T00:00:00Z",
          closed_at: null,
          head: { ref: "feat/x", sha: "abc1234" },
          base: { ref: "main", sha: "def5678" },
        },
        reviews: [
          {
            id: 9,
            user: { login: "bob" },
            state: "APPROVED",
            body: "lgtm",
            submitted_at: "2026-12-07T22:34:00-08:00",
            html_url: "http://localhost:3000/alice/widgets/pulls/2#issuecomment-9",
          },
        ],
        associations: new Map([["bob", "collaborator"]]),
        commits: [],
        status: null,
        sessionId: null,
      }),
    );
    expect(parsedPr.createdAt).toBe("2026-12-08T06:30:00.000Z");
    expect(parsedPr.updatedAt).toBe("2026-12-08T06:35:00.000Z");
    expect(parsedPr.mergedAt).toBeNull();
    expect(parsedPr.reviews[0]?.submittedAt).toBe("2026-12-08T06:34:00.000Z");
  });
});

describe("GiteaForgeAdapter full parity", () => {
  it("supports connection, issues, labels, PRs, diffs, merge, evidence, vision, and factory reverts", async () => {
    const { state, fakeFetch } = createFakeGitea();
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", state.validToken);

    const adapter = new GiteaForgeAdapter({
      config: PROVIDER,
      secrets,
      fetch: fakeFetch,
      env: {},
    });

    // Connection
    const conn = await adapter.connection();
    expect(conn.connected).toBe(true);
    expect(conn.login).toBe("alice");
    expect(conn.source).toBe("keychain");

    // Issues + auto-created labels (names -> numeric IDs)
    const createdIssue = await adapter.createIssue(REPO, {
      title: "Add Gitea support",
      body: "Full parity",
      labels: ["bug", "enhancement"],
    });
    expect(createdIssue.number).toBe(3);
    expect(createdIssue.labels.map((l) => (typeof l === "string" ? l : l.name))).toEqual([
      "bug",
      "enhancement",
    ]);

    const labeled = await adapter.labelIssue(REPO, 3, { add: ["priority"], remove: ["bug"] });
    expect(labeled.labels.map((l) => (typeof l === "string" ? l : l.name))).toEqual([
      "enhancement",
      "priority",
    ]);

    // Comments with marker + collaborator association
    const comment = await adapter.commentOnIssue(REPO, 1, "Investigating");
    expect(comment.url).toContain("/issues/1#issuecomment-");
    const comments = await adapter.listIssueComments(REPO, 1);
    expect(comments[0]?.authorAssociation).toBe("collaborator"); // bob has write
    expect(comments[1]?.body).toContain("<!-- codeden -->");

    // Pull request fetch (checks, reviews, collaborator association, linked issues)
    const [fetched] = await adapter.fetchPullRequests("proj-1", REPO, [2], () => "sess-1");
    expect(fetched?.viewer).toBe("alice");
    expect(fetched?.pr.checks.state).toBe("success");
    expect(fetched?.pr.reviewDecision).toBe("approved");
    expect(fetched?.pr.reviews[0]?.authorAssociation).toBe("collaborator");
    expect(fetched?.pr.linkedIssues).toEqual([1]);
    expect(fetched?.pr.requestedReviewers).toEqual(["carol"]);

    // PR files + unified diff
    const files = await adapter.listPrFiles(REPO, 2);
    expect(files).toHaveLength(1);
    expect(files[0]?.patch).toContain("diff --git a/src/btn.tsx b/src/btn.tsx");

    // Draft PR creation adds WIP prefix
    const draft = await adapter.createPr(REPO, {
      title: "Refactor parser",
      body: "Draft work",
      head: "codeden/refactor",
      base: "main",
      draft: true,
    });
    expect(draft.title).toBe("WIP: Refactor parser");

    // Update branch guards expectedHeadSha
    await expect(adapter.updatePrBranch(REPO, 2, "wrongsha")).rejects.toThrow(/head moved/);
    await adapter.updatePrBranch(REPO, 2, "head111");
    expect(state.updatedBranches).toEqual([2]);

    // Merge PR
    const merged = await adapter.mergePr(REPO, 2, {
      method: "squash",
      sha: "head111",
      commitTitle: "Fix submit button (#2)",
    });
    expect(merged).toEqual({ merged: true, sha: "merged777" });
    expect(state.mergedRequests[0]).toMatchObject({ Do: "squash", head_commit_id: "head111" });

    // Evidence attachment via batch Contents API -> raw commit URL
    const evidence = await adapter.commitEvidence(
      REPO,
      "pr-2/sess-1",
      [{ name: "shot.png", bytes: Buffer.from("pngbytes") }],
      "Evidence for PR #2",
    );
    expect(evidence.commitSha).toBe("evidsha123");
    expect(evidence.files[0]?.url).toBe(
      "http://localhost:3000/alice/widgets/raw/commit/evidsha123/pr-2/sess-1/shot.png",
    );
    expect(state.batchCommits[0]?.message).toContain("[skip ci]");

    // Factory operations: actionsAvailable, mainShaAt, compareCommits, shareVision, revertMerge, revertMatches
    expect(await adapter.actionsAvailable(REPO)).toBe(true);
    expect(await adapter.mainShaAt(REPO, "main", "2026-12-06T00:00:00Z")).toBe("older");
    const cmp = await adapter.compareCommits(REPO, "head111", "main");
    expect(cmp.aheadBy).toBe(2);
    expect(cmp.files.map((f) => f.path)).toEqual(["README.md", "src/app.ts"]);
    // Per-commit Gitea compare files never carry patches/SHAs so prDiffKey stays null (fail-closed).
    expect(cmp.files.every((f) => f.patch === null && f.sha === null)).toBe(true);

    const visionPr = await adapter.shareVision(REPO, ".codeden/VISION.md", "# Vision\n");
    expect(visionPr?.title).toBe("Update the project vision");

    const revertPr = await adapter.revertMerge(REPO, {
      sha: "merge999",
      prNumber: 2,
      title: "Fix submit button",
    });
    expect(revertPr?.title).toBe('Revert "Fix submit button"');
    expect(state.batchCommits.at(-1)?.files).toEqual([
      {
        operation: "update",
        path: "src/app.ts",
        content: Buffer.from("export const ok = true;\n").toString("base64"),
        sha: "blob-new",
      },
      { operation: "delete", path: "src/bad.ts", sha: "blob-bad" },
    ]);
    expect(await adapter.revertMatches(REPO, { headSha: "revert111", mergeSha: "merge999" })).toBe(
      true,
    );
  });

  it("fails closed on review/status API errors, ignores fork PR branch collisions, and bails revert on non-100644 modes", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", "tok-1");

    // 1. giteaCommenters and fetchPullRequests propagate 500s instead of swallowing them.
    const failingFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return jsonRes({ login: "alice" });
      if (path === "/repos/alice/widgets/issues/2/comments") return jsonRes([]);
      if (path === "/repos/alice/widgets/pulls/2/reviews") {
        return jsonRes({ message: "boom" }, 500);
      }
      if (path === "/repos/alice/widgets/pulls/2/commits") return jsonRes([]);
      if (path === "/repos/alice/widgets/pulls/2") {
        return jsonRes({
          number: 2,
          title: "PR #2",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/2",
          updated_at: "2026-12-06T00:00:00Z",
          head: { ref: "feat/a", sha: "head1" },
          base: { ref: "main", sha: "base1" },
        });
      }
      if (path === "/repos/alice/widgets/commits/head1/status") {
        return jsonRes({ message: "unavailable" }, 500);
      }
      if (path === "/repos/alice/widgets/pulls") {
        return jsonRes([
          {
            number: 99,
            title: "Fork PR colliding branch",
            state: "open",
            html_url: "http://localhost:3000/alice/widgets/pulls/99",
            updated_at: "2026-12-06T00:00:00Z",
            head: { ref: "feat/a", sha: "fork1", repo: { full_name: "stranger/widgets" } },
            base: { ref: "main", sha: "base1" },
          },
          {
            number: 100,
            title: "Same-repo PR",
            state: "open",
            html_url: "http://localhost:3000/alice/widgets/pulls/100",
            updated_at: "2026-12-06T00:00:00Z",
            head: { ref: "feat/a", sha: "same1", repo: { full_name: "alice/widgets" } },
            base: { ref: "main", sha: "base1" },
          },
        ]);
      }
      if (path === "/repos/alice/widgets/branches/main") {
        return jsonRes({ name: "main", commit: { id: "execmerge" } });
      }
      if (path === "/repos/alice/widgets/git/commits/execmerge") {
        return jsonRes({ sha: "execmerge", parents: [{ sha: "execparent" }] });
      }
      if (path === "/repos/alice/widgets/git/trees/execparent") {
        return jsonRes({ truncated: false, tree: [] });
      }
      if (path === "/repos/alice/widgets/git/trees/execmerge") {
        return jsonRes({
          truncated: false,
          tree: [{ path: "bin/run.sh", mode: "100755", type: "blob", sha: "execblob" }],
        });
      }
      return jsonRes({ message: "not found" }, 404);
    };

    const adapter = new GiteaForgeAdapter({
      config: PROVIDER,
      secrets,
      fetch: failingFetch,
      env: {},
    });

    await expect(adapter.commenters(REPO, 2, { pr: true })).rejects.toThrow(/boom/);
    await expect(adapter.fetchPullRequests("p1", REPO, [2], () => null)).rejects.toThrow();

    // 2. listOpenPrsForBranch skips fork PRs with colliding branch name.
    const sameRepoPrs = await adapter.listOpenPrsForBranch(REPO, "feat/a");
    expect(sameRepoPrs.map((p) => p.number)).toEqual([100]);

    // 3. giteaRevertMerge returns null when a changed file has executable mode 100755.
    const revertExec = await adapter.revertMerge(REPO, {
      sha: "execmerge",
      prNumber: 10,
      title: "Add script",
    });
    expect(revertExec).toBeNull();
  });

  it("marks fork & deleted-fork PRs cross-repository and tolerates 404 on GC'd commit status", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", "tok-1");
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return jsonRes({ login: "alice" });
      if (path === "/repos/alice/widgets/pulls/7") {
        return jsonRes({
          number: 7,
          title: "Fork PR with deleted fork",
          state: "closed",
          html_url: "http://localhost:3000/alice/widgets/pulls/7",
          updated_at: "2026-12-06T00:00:00Z",
          head: { ref: "feat/local", sha: "dead999", repo: null },
          base: { ref: "main", sha: "base1" },
        });
      }
      if (path === "/repos/alice/widgets/pulls/7/reviews") return jsonRes([]);
      if (path === "/repos/alice/widgets/pulls/7/commits") return jsonRes([]);
      if (path === "/repos/alice/widgets/commits/dead999/status") {
        return jsonRes({ message: "commit not found" }, 404);
      }
      return jsonRes({ message: "not found" }, 404);
    };
    const adapter = new GiteaForgeAdapter({ config: PROVIDER, secrets, fetch: fakeFetch, env: {} });
    const seenArgs: Array<[string, number]> = [];
    const [fetched] = await adapter.fetchPullRequests("p1", REPO, [7], (branch, num) => {
      seenArgs.push([branch, num]);
      return branch === "feat/local" ? "wrong-local-session" : null;
    });
    expect(seenArgs).toEqual([["", 7]]);
    expect(fetched?.pr.headCrossRepository).toBe(true);
    expect(fetched?.pr.sessionId).toBeNull();
    expect(fetched?.pr.checks.state).toBe("none");
  });

  it("supports Gitea Actions runs, job step details, job logs, artifact downloads (stripping auth on redirect), and reruns", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", "tok-ci-secret");
    const rerunCalls: string[] = [];
    const artifactRedirectHeaders: Array<{ url: string; auth: string | null }> = [];
    const fakeZip = Buffer.from("PK\x03\x04fake-zip-bytes");

    const ciFetch: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");

      // External blob storage redirect target (must NOT receive Gitea Authorization header).
      if (url.origin === "https://blobs.example.test") {
        artifactRedirectHeaders.push({ url: url.href, auth });
        return new Response(fakeZip, {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }

      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (method === "GET" && path === "/repos/alice/widgets/actions/runs") {
        expect(url.searchParams.get("head_sha")).toBe("head111");
        return jsonRes({
          total_count: 1,
          workflow_runs: [
            {
              id: 55,
              run_number: 12,
              run_attempt: 1,
              display_title: "CI",
              path: ".gitea/workflows/ci.yml",
              event: "pull_request",
              head_branch: "feat/x",
              head_sha: "head111",
              status: "completed",
              conclusion: "failure",
              html_url: "http://localhost:3000/alice/widgets/actions/runs/55",
              created_at: "2026-12-20T01:00:00-08:00",
              started_at: "2026-12-20T01:00:05-08:00",
              completed_at: "2026-12-20T01:02:00-08:00",
              updated_at: "2026-12-20T01:02:00-08:00",
            },
          ],
        });
      }
      if (method === "GET" && path === "/repos/alice/widgets/actions/runs/55/jobs") {
        return jsonRes({
          total_count: 1,
          jobs: [
            {
              id: 901,
              run_id: 55,
              name: "test",
              status: "completed",
              conclusion: "failure",
              runner_name: "remote-coding",
              html_url: "http://localhost:3000/alice/widgets/actions/runs/55/jobs/901",
              started_at: "2026-12-20T01:00:05-08:00",
              completed_at: "2026-12-20T01:02:00-08:00",
              steps: [
                {
                  number: 1,
                  name: "Checkout",
                  status: "completed",
                  conclusion: "success",
                  started_at: "2026-12-20T01:00:05-08:00",
                  completed_at: "2026-12-20T01:00:10-08:00",
                },
                {
                  number: 2,
                  name: "Run tests",
                  status: "completed",
                  conclusion: "failure",
                  started_at: "2026-12-20T01:00:10-08:00",
                  completed_at: "2026-12-20T01:02:00-08:00",
                },
              ],
            },
          ],
        });
      }
      if (method === "GET" && path === "/repos/alice/widgets/actions/jobs/901/logs") {
        expect(auth).toBe("token tok-ci-secret");
        return new Response("step 1 ok\nFAIL: expected 1 to be 2\n", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (method === "GET" && path === "/repos/alice/widgets/actions/runs/55/artifacts") {
        return jsonRes({
          total_count: 1,
          artifacts: [
            {
              id: 77,
              name: "coverage-report",
              size_in_bytes: fakeZip.byteLength,
              expired: false,
              created_at: "2026-12-20T01:02:00-08:00",
              expires_at: "2027-01-20T01:02:00-08:00",
            },
          ],
        });
      }
      if (method === "GET" && path === "/repos/alice/widgets/actions/artifacts/77/zip") {
        expect(auth).toBe("token tok-ci-secret");
        return new Response(null, {
          status: 302,
          headers: { location: "https://blobs.example.test/signed/77.zip" },
        });
      }
      if (method === "POST" && path.startsWith("/repos/alice/widgets/actions/runs/55/")) {
        rerunCalls.push(path);
        return jsonRes({}, 201);
      }
      return jsonRes({ message: `unhandled ${method} ${path}` }, 404);
    };

    const adapter = new GiteaForgeAdapter({ config: PROVIDER, secrets, fetch: ciFetch, env: {} });

    const runs = await adapter.listCiRuns(REPO, { headSha: "head111" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe(55);
    expect(runs[0]?.createdAt).toBe("2026-12-20T09:00:00.000Z");

    const jobs = await adapter.listCiJobs(REPO, 55);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.runnerName).toBe("remote-coding");
    expect(jobs[0]?.steps.map((s) => `${s.number}:${s.name}:${s.conclusion}`)).toEqual([
      "1:Checkout:success",
      "2:Run tests:failure",
    ]);

    const logs = await adapter.getCiJobLogs(REPO, 901);
    expect(logs).toContain("FAIL: expected 1 to be 2");

    const artifacts = await adapter.listCiArtifacts(REPO, 55);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.name).toBe("coverage-report");

    const downloaded = await adapter.downloadCiArtifact(REPO, 77);
    expect(downloaded.equals(fakeZip)).toBe(true);
    // Cross-origin blob redirect must NOT receive the Gitea PAT.
    expect(artifactRedirectHeaders).toEqual([
      { url: "https://blobs.example.test/signed/77.zip", auth: null },
    ]);

    await adapter.rerunCi(REPO, 55, { jobId: 901 });
    await adapter.rerunCi(REPO, 55, { failedOnly: true });
    await adapter.rerunCi(REPO, 55, { failedOnly: false });
    expect(rerunCalls).toEqual([
      "/repos/alice/widgets/actions/runs/55/jobs/901/rerun",
      "/repos/alice/widgets/actions/runs/55/rerun-failed-jobs",
      "/repos/alice/widgets/actions/runs/55/rerun",
    ]);
  });

  it("evaluates Gitea branch protection required checks and workflow YAML triggers in branchCiPolicy", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", "tok-policy");

    let branchState: {
      protected?: boolean;
      enable_status_check?: boolean;
      status_check_contexts?: string[];
    } = { protected: true, enable_status_check: true, status_check_contexts: ["ci / test"] };
    let hasActions = true;
    let workflowsMode: "active" | "disabled" | "truncated" | "fallback-dir" = "active";
    const wfYaml = "on:\n  pull_request:\n    branches: [main]\njobs:\n  test: {}\n";

    const policyFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/repos/alice/widgets/branches/main") {
        return jsonRes({ ...branchState, commit: { id: "base-sha-1" } });
      }
      if (path === "/repos/alice/widgets") {
        return jsonRes({ has_actions: hasActions });
      }
      if (path === "/repos/alice/widgets/actions/workflows") {
        if (workflowsMode === "fallback-dir") return jsonRes({ message: "Not Found" }, 404);
        if (workflowsMode === "truncated") {
          return jsonRes({
            total_count: 2,
            workflows: [{ path: ".gitea/workflows/ci.yml", state: "active" }],
          });
        }
        if (workflowsMode === "disabled") {
          return jsonRes({
            total_count: 1,
            workflows: [{ path: ".gitea/workflows/ci.yml", state: "disabled" }],
          });
        }
        return jsonRes({
          total_count: 1,
          workflows: [{ path: ".gitea/workflows/ci.yml", state: "active" }],
        });
      }
      if (path === "/repos/alice/widgets/contents/.gitea/workflows") {
        return jsonRes([{ name: "ci.yml", path: ".gitea/workflows/ci.yml", type: "file" }]);
      }
      if (path === "/repos/alice/widgets/contents/.github/workflows") {
        return jsonRes({ message: "Not Found" }, 404);
      }
      if (path === "/repos/alice/widgets/contents/.gitea/workflows/ci.yml") {
        return jsonRes({
          encoding: "base64",
          content: Buffer.from(wfYaml, "utf8").toString("base64"),
        });
      }
      return jsonRes({ message: `unhandled ${path}` }, 404);
    };

    const adapter = new GiteaForgeAdapter({
      config: PROVIDER,
      secrets,
      fetch: policyFetch,
      env: {},
    });

    // 1. Branch protection with required status checks -> "required".
    expect(await adapter.branchCiPolicy(REPO, "main")).toBe("required");

    // 2. No required checks, active workflow -> YAML sources evaluated by triggersCi().
    branchState = { protected: false, enable_status_check: false, status_check_contexts: [] };
    const sources = await adapter.branchCiPolicy(REPO, "main");
    expect(Array.isArray(sources)).toBe(true);
    const list = sources as string[];
    expect(list.some((s) => triggersCi(s, "main", "feat/x"))).toBe(true);
    expect(list.some((s) => triggersCi(s, "release", "feat/x"))).toBe(false);

    // 3. Disabled workflow -> "absent".
    workflowsMode = "disabled";
    expect(await adapter.branchCiPolicy(REPO, "main")).toBe("absent");

    // 4. Truncated workflow listing -> fail closed "unknown".
    workflowsMode = "truncated";
    expect(await adapter.branchCiPolicy(REPO, "main")).toBe("unknown");

    // 5. Older Gitea without `/actions/workflows` falls back to `.gitea/workflows` contents.
    workflowsMode = "fallback-dir";
    const fallback = await adapter.branchCiPolicy(REPO, "main");
    expect(Array.isArray(fallback)).toBe(true);
    expect((fallback as string[]).some((s) => triggersCi(s, "main", "feat/x"))).toBe(true);

    // 6. Repo with Actions disabled -> "absent".
    hasActions = false;
    expect(await adapter.branchCiPolicy(REPO, "main")).toBe("absent");
  });

  it("computes race-safe prDiffFilesAt fingerprints on Gitea that survive update-branch and catch edits, modes, binaries, and head races", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("forge.local-gitea.token", "tok-diffkey");

    let prHead = "head-v1";
    let prBase = "base-v1";
    let prMergeBase = "mb-v1";
    let moveHeadMidRead = false;
    let prReads = 0;
    let currentFiles: Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
    }> = [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 0 }];
    let currentDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,2 +10,3 @@ export function run() {",
      "   const a = 1;",
      "+  const b = 2;",
      "   return a;",
      "",
    ].join("\n");
    let binarySha = "bin-sha-1";

    const diffFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/repos/alice/widgets/pulls/42") {
        prReads++;
        const sha = moveHeadMidRead && prReads >= 2 ? "head-raced" : prHead;
        return jsonRes({
          number: 42,
          title: "PR",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/42",
          updated_at: "2026-12-20T00:00:00Z",
          head: { ref: "feat/x", sha },
          base: { ref: "main", sha: prBase },
          merge_base: prMergeBase,
          changed_files: currentFiles.length,
        });
      }
      if (path === "/repos/alice/widgets/pulls/42/files") {
        return jsonRes(currentFiles);
      }
      if (path === "/repos/alice/widgets/pulls/42.diff") {
        return new Response(currentDiff, { status: 200 });
      }
      if (path === "/repos/alice/widgets/contents/assets/logo.png") {
        return jsonRes({ sha: binarySha });
      }
      return jsonRes({ message: `unhandled ${path}` }, 404);
    };

    const adapter = new GiteaForgeAdapter({ config: PROVIDER, secrets, fetch: diffFetch, env: {} });

    const cmp1 = await adapter.prDiffFilesAt(REPO, 42, "main", "head-v1");
    expect(cmp1.complete).toBe(true);
    const key1 = prDiffKey(cmp1.files, cmp1.files.length);
    expect(key1).toBeTruthy();

    // Update-branch / rebase: head, base, index hashes, and hunk line numbers all move,
    // while the PR's actual hunk content stays identical -> exact same diffKey.
    prHead = "head-rebased";
    prBase = "base-v2";
    prMergeBase = "mb-v2";
    currentDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 9999999..aaaaaaa 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -25,2 +25,3 @@ export function run() {",
      "   const a = 1;",
      "+  const b = 2;",
      "   return a;",
      "",
    ].join("\n");
    const cmpRebased = await adapter.prDiffFilesAt(REPO, 42, "main", "head-rebased");
    expect(cmpRebased.complete).toBe(true);
    expect(prDiffKey(cmpRebased.files, cmpRebased.files.length)).toBe(key1);

    // Real code change -> different diffKey (invalidates prior approval).
    prHead = "head-edited";
    currentDiff = currentDiff.replace("+  const b = 2;", "+  const b = 3;");
    const cmpEdited = await adapter.prDiffFilesAt(REPO, 42, "main", "head-edited");
    expect(prDiffKey(cmpEdited.files, cmpEdited.files.length)).not.toBe(key1);

    // Executable mode change (chmod +x) -> different diffKey.
    prHead = "head-chmod";
    currentDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "old mode 100644",
      "new mode 100755",
      "index 9999999..aaaaaaa",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -25,2 +25,3 @@ export function run() {",
      "   const a = 1;",
      "+  const b = 2;",
      "   return a;",
      "",
    ].join("\n");
    const cmpChmod = await adapter.prDiffFilesAt(REPO, 42, "main", "head-chmod");
    expect(prDiffKey(cmpChmod.files, cmpChmod.files.length)).not.toBe(key1);

    // Binary file resolves blob SHA at headSha so changed bytes produce a different key.
    prHead = "head-bin-1";
    currentFiles = [{ filename: "assets/logo.png", status: "added", additions: 0, deletions: 0 }];
    currentDiff = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "new file mode 100644",
      "index 0000000..1111111",
      "Binary files /dev/null and b/assets/logo.png differ",
      "",
    ].join("\n");
    const cmpBin1 = await adapter.prDiffFilesAt(REPO, 42, "main", "head-bin-1");
    const keyBin1 = prDiffKey(cmpBin1.files, cmpBin1.files.length);
    expect(keyBin1).toBeTruthy();

    prHead = "head-bin-2";
    binarySha = "bin-sha-2";
    const cmpBin2 = await adapter.prDiffFilesAt(REPO, 42, "main", "head-bin-2");
    expect(prDiffKey(cmpBin2.files, cmpBin2.files.length)).not.toBe(keyBin1);

    // Mid-read head race -> fails closed (`complete: false`).
    prHead = "head-bin-2";
    prReads = 0;
    moveHeadMidRead = true;
    const cmpRaced = await adapter.prDiffFilesAt(REPO, 42, "main", "head-bin-2");
    expect(cmpRaced.complete).toBe(false);
  });
});
