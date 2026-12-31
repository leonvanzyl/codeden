import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FactoryLimits,
  ForgeProviderConfig,
  type GitHubRepo,
  isForgeProject,
  projectForge,
} from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import {
  downloadCiArtifactTool,
  getCiLogsTool,
  getCiRunTool,
  listCiRunsTool,
  rerunCiRunTool,
} from "../src/mcp/tools/github/ci-tools";
import { ArtifactService } from "../src/services/artifacts";
import type { AppServices } from "../src/services/container";
import { runTool } from "../src/services/exec";
import { GithubFactoryPort } from "../src/services/factory/github-port";
import { GithubForgeAdapter } from "../src/services/forge/github-adapter";
import { ForgeRegistry } from "../src/services/forge/registry";
import { createGitBroker } from "../src/services/git-broker";
import { GithubAuth } from "../src/services/github/auth";
import { GithubClient } from "../src/services/github/client";
import { GithubService } from "../src/services/github/github-service";
import { PrFilesCache } from "../src/services/github/pr-files";
import { githubRepoChanged } from "../src/services/github/projection";
import { InboxService } from "../src/services/inbox-service";
import {
  normalizeCloneUrl,
  parseForgeRemote,
  parseGenericGitRemote,
} from "../src/services/projects/detect";
import { ProjectService } from "../src/services/projects/project-service";
import { sameForgeRepo } from "../src/services/projects/reconcile";
import { fetchRemoteImage } from "../src/services/remote-image";
import type { RunnerPort } from "../src/services/runner-port";
import { createSecretStore, FileSecretStore, MemorySecretStore } from "../src/services/secrets";
import { SessionRepo } from "../src/services/sessions/repo";
import { SettingsStore } from "../src/settings-store";

const GITEA_LOCAL = ForgeProviderConfig.parse({
  id: "local-gitea",
  name: "Local Gitea",
  type: "gitea",
  baseUrl: "http://localhost:3000",
  sshHost: "gitea-ssh",
});

const GITEA_SUBPATH = ForgeProviderConfig.parse({
  id: "corp-gitea",
  name: "Corp Gitea",
  type: "gitea",
  baseUrl: "https://git.corp.local/gitea",
});

describe("forge remote detection & clone URL normalization", () => {
  it("matches GitHub and configured Gitea remotes (HTTP, HTTPS, subpath, SSH, sshHost alias)", () => {
    const providers = [GITEA_LOCAL, GITEA_SUBPATH];
    expect(parseForgeRemote("https://github.com/acme/app.git", providers)?.provider.id).toBe(
      "github",
    );
    expect(parseForgeRemote("http://localhost:3000/alice/widgets.git", providers)).toMatchObject({
      provider: { id: "local-gitea" },
      owner: "alice",
      repo: "widgets",
    });
    expect(
      parseForgeRemote("https://git.corp.local/gitea/team/service.git", providers),
    ).toMatchObject({
      provider: { id: "corp-gitea" },
      owner: "team",
      repo: "service",
    });
    expect(parseForgeRemote("git@gitea-ssh:alice/widgets.git", providers)).toMatchObject({
      provider: { id: "local-gitea" },
      owner: "alice",
      repo: "widgets",
    });
    expect(parseForgeRemote("ssh://git@localhost:2222/alice/widgets.git", providers)).toMatchObject(
      {
        provider: { id: "local-gitea" },
        owner: "alice",
        repo: "widgets",
      },
    );
    expect(parseForgeRemote("https://gitlab.example.com/alice/widgets.git", providers)).toBeNull();
    expect(parseGenericGitRemote("git@custom-alias:bob/demo.git")).toEqual({
      owner: "bob",
      repo: "demo",
    });
  });

  it("expands owner/repo clone shorthand against the selected provider", () => {
    expect(normalizeCloneUrl("alice/widgets", GITEA_LOCAL)).toEqual({
      url: "http://localhost:3000/alice/widgets.git",
      name: "widgets",
    });
    expect(normalizeCloneUrl("team/api", GITEA_SUBPATH)).toEqual({
      url: "https://git.corp.local/gitea/team/api.git",
      name: "api",
    });
  });
});

describe("repo providers, project selection, git broker, and local Gitea image proxy", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function mkTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function initGitRepo(remoteUrl?: string): string {
    const dir = mkTemp("codeden-git-");
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    if (remoteUrl) {
      execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir, stdio: "ignore" });
    }
    return dir;
  }

  it("creates Gitea providers, auto-detects and switches project providers, and syncs Gitea", async () => {
    const home = mkTemp("codeden-home-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const repo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return Response.json({ login: "alice" });
      if (path === "/repos/alice/widgets/issues") {
        const state = url.searchParams.get("state");
        if (state === "closed") return Response.json([]);
        return Response.json([
          {
            number: 7,
            title: "Gitea synced issue",
            state: "open",
            html_url: "http://localhost:3000/alice/widgets/issues/7",
            labels: [{ id: 1, name: "bug" }],
            user: { login: "alice" },
            body: "Hello from Gitea",
            comments: 0,
            created_at: "2026-12-06T00:00:00Z",
            updated_at: "2026-12-06T00:00:00Z",
            closed_at: null,
          },
        ]);
      }
      return Response.json({ message: "not found" }, { status: 404 });
    };

    const dummyRunner = {
      status: () => ({ connected: true, backend: "local" }),
      providers: () => [],
      request: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    // 1. Add a Gitea provider; token goes to keychain and never settings.json.
    const summary = await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000/",
      token: "super-secret-gitea-pat",
    });
    expect(summary.connection?.connected).toBe(true);
    expect(summary.connection?.login).toBe("alice");
    expect(await secrets.get("forge.local-gitea.token")).toBe("super-secret-gitea-pat");
    expect(JSON.stringify(settings.get())).not.toContain("super-secret-gitea-pat");

    // 2. Auto-detect a local git repo pointing at http://localhost:3000/alice/widgets.git
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const created = await projects.create({ source: { type: "local", path: repoDir } });
    expect(created.project.kind).toBe("gitea");
    expect(isForgeProject(created.project)).toBe(true);
    expect(projectForge(created.project)).toMatchObject({
      providerId: "local-gitea",
      providerType: "gitea",
      baseUrl: "http://localhost:3000",
      owner: "alice",
      repo: "widgets",
    });

    // 3. Cannot delete the provider while an active project uses it.
    await expect(github.forges.remove("local-gitea")).rejects.toThrow(/while projects use it/);

    // 4. Sync issues from Gitea and read through issuesResponse.
    await github.syncNow(created.project.id);
    const issuesRes = await github.issuesResponse(created.project.id, "open", 50);
    expect(issuesRes.connection.connected).toBe(true);
    expect(issuesRes.connection.providerType).toBe("gitea");
    expect(issuesRes.issues).toHaveLength(1);
    expect(issuesRes.issues[0]?.title).toBe("Gitea synced issue");

    // 5. Switch project explicitly to local-only -> refresh does NOT auto-upgrade it back.
    const asLocal = projects.update(created.project.id, { repoProvider: { mode: "local" } });
    expect(asLocal.kind).toBe("local");
    expect(asLocal.forgeMode).toBe("local");
    const refreshed = await projects.refresh(created.project.id);
    expect(refreshed.project.kind).toBe("local");

    // 6. Explicitly pin the project to Gitea with custom coordinates -> works even without matching origin.
    const pinned = projects.update(created.project.id, {
      repoProvider: { mode: "pinned", providerId: "local-gitea", owner: "alice", repo: "widgets" },
    });
    expect(pinned.kind).toBe("gitea");
    expect(projectForge(pinned)?.manual).toBe(true);

    // 7. GitBroker scopes Gitea credentials strictly to http://localhost:3000.
    const remoteRunner = {
      remote: () => ({ backend: "docker" }),
    } as unknown as RunnerPort;
    const broker = createGitBroker({
      exec: runTool,
      token: async () => null,
      providers: () => settings.get().repoProviders,
      tokenForProvider: async (id) => (await github.forges.adapter(id).token())?.value ?? null,
      usernameForProvider: async (id) => await github.forges.adapter(id).viewerLogin(),
    });
    const cloneUrl = await broker.cloneUrl(pinned);
    expect(cloneUrl).toBe("http://localhost:3000/alice/widgets.git");
    const cred = await broker.credentialFor(remoteRunner, cloneUrl);
    expect(cred).toEqual({
      scope: "http://localhost:3000",
      username: "alice",
      password: "super-secret-gitea-pat",
    });
    // Never leaks token to another host.
    expect(
      await broker.credentialFor(remoteRunner, "http://evil.local/alice/widgets.git"),
    ).toBeUndefined();

    // 8. Local Gitea evidence images load with auth and block off-origin redirects.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const img = await fetchRemoteImage(
      "http://localhost:3000/alice/widgets/raw/commit/abc/shot.png",
      {
        fetch: async (_url, init) => {
          expect(new Headers(init?.headers).get("authorization")).toBe(
            "token super-secret-gitea-pat",
          );
          return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
        },
        forgeAuth: async () => ({
          baseUrl: "http://localhost:3000",
          token: "super-secret-gitea-pat",
        }),
      },
    );
    expect(img.contentType).toBe("image/png");
    expect(img.body).toEqual(png);

    // Off-origin redirect from configured Gitea is blocked.
    await expect(
      fetchRemoteImage("http://localhost:3000/alice/widgets/raw/commit/abc/shot.png", {
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/secret" },
          }),
        forgeAuth: async () => ({
          baseUrl: "http://localhost:3000",
          token: "super-secret-gitea-pat",
        }),
      }),
    ).rejects.toThrow(/Redirect outside configured provider blocked/);
  });

  it("keeps legacy GitHub projects backwards-compatible through DB projection", () => {
    const legacy: GitHubRepo = {
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
    };
    const home = mkTemp("codeden-legacy-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const now = "2026-12-06T00:00:00.000Z";
    store.append([
      {
        type: "project.created",
        sessionId: null,
        payload: {
          project: {
            id: "p-legacy",
            kind: "github",
            name: "Legacy",
            slug: "legacy",
            path: home,
            isGitRepo: true,
            defaultBranch: "main",
            defaultProvider: null,
            defaultModel: null,
            defaultEffort: null,
            autonomy: null,
            autonomyMode: "assisted",
            visionPath: ".codeden/VISION.md",
            factoryLimits: FactoryLimits.parse({}),
            killSwitch: false,
            timezone: null,
            agentCiEnv: true,
            execution: { backend: "local" },
            pinned: false,
            sortOrder: 0,
            github: legacy,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
          },
        },
      },
    ]);
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
    });
    const loaded = projects.get("p-legacy");
    expect(loaded.kind).toBe("github");
    expect(projectForge(loaded)).toMatchObject({
      providerId: "github",
      providerType: "github",
      baseUrl: "https://github.com",
      owner: "acme",
      repo: "app",
    });
  });

  it("never projects a PR read via getIssue as an issue and closes vanished PRs on sync", async () => {
    const home = mkTemp("codeden-pr-sync-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const repo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    let pr2Exists = true;
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return Response.json({ login: "alice" });
      if (path === "/repos/alice/widgets/issues") {
        if (url.searchParams.get("state") === "closed") return Response.json([]);
        return Response.json(
          pr2Exists
            ? [
                {
                  number: 2,
                  title: "Open PR #2",
                  state: "open",
                  html_url: "http://localhost:3000/alice/widgets/pulls/2",
                  labels: [],
                  user: { login: "alice" },
                  body: "",
                  comments: 0,
                  created_at: "2026-12-06T00:00:00Z",
                  updated_at: "2026-12-06T00:00:00Z",
                  closed_at: null,
                  pull_request: { merged: false, merged_at: null },
                },
              ]
            : [],
        );
      }
      if (path === "/repos/alice/widgets/issues/22") {
        // Gitea returns PRs on /issues/{n} too (with /pulls/22 URL and pull_request metadata).
        return Response.json({
          number: 22,
          title: "PR #22 inspected via get_issue",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/22",
          labels: [],
          user: { login: "alice" },
          body: "PR body",
          comments: 0,
          created_at: "2026-12-10T00:00:00Z",
          updated_at: "2026-12-10T00:00:00Z",
          closed_at: null,
          pull_request: { merged: false, merged_at: null },
        });
      }
      if (path === "/repos/alice/widgets/issues/22/comments") return Response.json([]);
      if (path === "/repos/alice/widgets/pulls/2") {
        if (!pr2Exists) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({
          number: 2,
          title: "Open PR #2",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/2",
          user: { login: "alice" },
          body: "",
          head: { ref: "feat/pr-2", sha: "aaa1111" },
          base: { ref: "main", sha: "bbb2222" },
          mergeable: true,
          created_at: "2026-12-06T00:00:00Z",
          updated_at: "2026-12-06T00:00:00Z",
          merged: false,
          merged_at: null,
          closed_at: null,
        });
      }
      if (path === "/repos/alice/widgets/pulls/2/reviews") return Response.json([]);
      if (path === "/repos/alice/widgets/pulls/2/commits") return Response.json([]);
      if (path === "/repos/alice/widgets/commits/aaa1111/status") {
        return Response.json({ state: "pending", statuses: [] });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    };

    const dummyRunner = {
      status: () => ({ connected: true, backend: "local" }),
      providers: () => [],
      request: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000",
      token: "tok-test",
    });
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const { project } = await projects.create({ source: { type: "local", path: repoDir } });

    // Baseline sync imports PR #2 as open and 0 issues.
    await github.syncNow(project.id);
    expect(github.listPrs(project.id, "open").map((p) => p.number)).toEqual([2]);
    expect(await github.listIssues(project.id, { state: "all" })).toEqual([]);

    // Reading PR #22 via getIssue must return details without projecting it into github_issues.
    const prAsIssue = await github.getIssue(project.id, 22);
    expect(prAsIssue.number).toBe(22);
    expect(await github.listIssues(project.id, { state: "all" })).toEqual([]);

    // When PR #2 is deleted on Gitea (404), subsequent incremental sync closes it.
    pr2Exists = false;
    await github.syncNow(project.id); // tick 1 (baseline was tick 0)
    await github.syncNow(project.id); // tick 2
    await github.syncNow(project.id); // tick 3
    await github.syncNow(project.id); // tick 4 (tick % 4 === 0 refreshes open PRs)
    expect(github.listPrs(project.id, "open")).toEqual([]);
    expect(github.listPrs(project.id, "closed").map((p) => p.number)).toEqual([2]);
  });

  it("persists secrets in FileSecretStore (0600) across restarts when OS Secret Service is unavailable", async () => {
    const dir = mkTemp("codeden-secrets-");
    const file = join(dir, "secrets.json");
    const first = new FileSecretStore(file);
    expect(first.backend).toBe("file");
    expect(await first.get("forge.local-gitea.token")).toBeNull();

    await first.set("forge.local-gitea.token", "pat-across-restarts");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    // Fresh instance simulates a restarted server in a new shell/container.
    const second = new FileSecretStore(file);
    expect(await second.get("forge.local-gitea.token")).toBe("pat-across-restarts");
    await second.delete("forge.local-gitea.token");
    expect(await second.get("forge.local-gitea.token")).toBeNull();

    // Malformed secrets.json must fail closed and preserve the file rather than wiping secrets.
    writeFileSync(file, "{not valid json", { mode: 0o600 });
    await expect(second.get("forge.local-gitea.token")).rejects.toThrow(/invalid JSON/i);
    await expect(second.set("forge.other.token", "x")).rejects.toThrow(/invalid JSON/i);
    expect(readFileSync(file, "utf8")).toBe("{not valid json");

    // On headless Linux (no D-Bus Secret Service), createSecretStore chooses persistent file storage.
    const freshDir = mkTemp("codeden-secrets-auto-");
    if (process.platform === "linux" && !process.env.DBUS_SESSION_BUS_ADDRESS) {
      const auto = await createSecretStore(undefined, { dataDir: freshDir });
      expect(auto.backend).toBe("file");
      await auto.set("forge.local-gitea.token", "headless-pat");
      const reloaded = await createSecretStore(undefined, { dataDir: freshDir });
      expect(await reloaded.get("forge.local-gitea.token")).toBe("headless-pat");
    }
  });

  it("clears stored token when provider baseUrl changes and blocks subpath redirects in image proxy", async () => {
    const home = mkTemp("codeden-url-iso-");
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const sentAuthTo: Array<{ url: string; auth: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      sentAuthTo.push({ url, auth: headers.get("authorization") });
      return Response.json({ login: "alice" });
    };
    const ghAuth = new GithubAuth({ secrets, exec: runTool });
    const registry = new ForgeRegistry({
      github: new GithubForgeAdapter({
        auth: ghAuth,
        client: new GithubClient({ auth: ghAuth }),
        secrets,
      }),
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      projects: () => [],
      fetch: fakeFetch,
    });

    await registry.create({
      id: "corp-gitea",
      name: "Corp Gitea",
      type: "gitea",
      baseUrl: "https://git-a.internal",
      token: "secret-a",
    });
    expect(await secrets.get("forge.corp-gitea.token")).toBe("secret-a");
    sentAuthTo.length = 0;

    // Changing baseUrl (including case-sensitive mount path) without a replacement token clears secret-a.
    const updated = await registry.update("corp-gitea", { baseUrl: "https://git-b.internal" });
    expect(updated.hasStoredToken).toBe(false);
    expect(await secrets.get("forge.corp-gitea.token")).toBeNull();
    expect(
      sentAuthTo.some((r) => r.url.includes("git-b.internal") && r.auth === "token secret-a"),
    ).toBe(false);

    await registry.update("corp-gitea", {
      baseUrl: "https://corp.internal/TeamA",
      token: "secret-team-a",
    });
    const pathCaseChanged = await registry.update("corp-gitea", {
      baseUrl: "https://corp.internal/teama",
    });
    expect(pathCaseChanged.hasStoredToken).toBe(false);
    expect(await secrets.get("forge.corp-gitea.token")).toBeNull();

    // fetchRemoteImage must block redirects leaving the provider's subpath prefix and reject userinfo.
    await expect(
      fetchRemoteImage("https://user:pass@corp.internal/gitea/raw/img.png", {
        forgeAuth: async () => ({ baseUrl: "https://corp.internal/gitea", token: "tok" }),
        fetch: async () => new Response("nope", { status: 200 }),
      }),
    ).rejects.toThrow(/credentials/i);

    await expect(
      fetchRemoteImage("https://corp.internal/gitea/raw/img.png", {
        forgeAuth: async () => ({ baseUrl: "https://corp.internal/gitea", token: "tok" }),
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://corp.internal/other-app/steal.png" },
          }),
      }),
    ).rejects.toThrow(/Redirect outside configured provider blocked/);
  });

  it("exhausts multi-page Gitea incremental sync without skipping older-created updated issues", async () => {
    const home = mkTemp("codeden-gitea-pages-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const repo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    // 55 issues updated in the incremental window, ordered newest-created first (real Gitea order).
    // Issue #1 (on page 2) was updated AFTER baseline while issue #55 (page 1) has an even newer updated_at.
    let phase: "baseline" | "incremental" = "baseline";
    const makeIssue = (n: number, updatedAt: string) => ({
      number: n,
      title: `Issue #${n}`,
      state: "open",
      html_url: `http://localhost:3000/alice/widgets/issues/${n}`,
      labels: [],
      user: { login: "alice" },
      body: "",
      comments: 0,
      created_at: `2026-12-01T00:00:${String(n % 60).padStart(2, "0")}Z`,
      updated_at: updatedAt,
      closed_at: null,
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return Response.json({ login: "alice" });
      if (path === "/repos/alice/widgets/issues") {
        if (url.searchParams.get("state") === "closed") return Response.json([]);
        const page = Number(url.searchParams.get("page") ?? "1");
        if (phase === "baseline") {
          return Response.json(page === 1 ? [makeIssue(1, "2026-12-06T00:00:00Z")] : []);
        }
        // Incremental: 55 items sorted by number descending (newest-created first, all updated_at > cursor).
        const all = Array.from({ length: 55 }, (_, i) => {
          const n = 55 - i;
          const item = makeIssue(n, n === 1 ? "2026-12-06T01:05:00Z" : "2026-12-06T02:00:00Z");
          return n === 1 ? { ...item, title: "Issue #1 (updated)" } : item;
        });
        const start = (page - 1) * 50;
        return Response.json(all.slice(start, start + 50));
      }
      return Response.json({ message: "not found" }, { status: 404 });
    };

    const dummyRunner = {
      status: () => ({ connected: true, backend: "local" }),
      providers: () => [],
      request: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000",
      token: "tok-pages",
    });
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const { project } = await projects.create({ source: { type: "local", path: repoDir } });

    await github.syncNow(project.id);
    phase = "incremental";
    await github.syncNow(project.id);

    const synced = await github.listIssues(project.id, { state: "open" });
    expect(synced).toHaveLength(55);
    expect(synced.find((i) => i.number === 1)?.title).toBe("Issue #1 (updated)");
  });

  it("continues across polls without stalling when >2,000 Gitea issues update in one window", async () => {
    const home = mkTemp("codeden-gitea-2001-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const repo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    let phase: "baseline" | "incremental" = "baseline";
    const pagesSeen: number[] = [];
    const totalBurst = 2001;
    const makeIssue = (n: number, updatedAt: string) => ({
      number: n,
      title: `Issue #${n}`,
      state: "open",
      html_url: `http://localhost:3000/alice/widgets/issues/${n}`,
      labels: [],
      user: { login: "alice" },
      body: "",
      comments: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: updatedAt,
      closed_at: null,
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return Response.json({ login: "alice" });
      if (path === "/repos/alice/widgets/issues") {
        if (url.searchParams.get("state") === "closed") return Response.json([]);
        const page = Number(url.searchParams.get("page") ?? "1");
        if (phase === "baseline") {
          return Response.json(page === 1 ? [makeIssue(1, "2026-12-06T00:00:00Z")] : []);
        }
        pagesSeen.push(page);
        const startIdx = (page - 1) * 50;
        if (startIdx >= totalBurst) return Response.json([]);
        const count = Math.min(50, totalBurst - startIdx);
        const slice = Array.from({ length: count }, (_, j) => {
          const n = totalBurst - (startIdx + j);
          return makeIssue(n, n === 1 ? "2026-12-06T01:05:00Z" : "2026-12-06T02:00:00Z");
        });
        return Response.json(slice);
      }
      return Response.json({ message: "not found" }, { status: 404 });
    };

    const dummyRunner = {
      status: () => ({ connected: true, backend: "local" }),
      providers: () => [],
      request: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000",
      token: "tok-burst",
    });
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const { project } = await projects.create({ source: { type: "local", path: repoDir } });

    await github.syncNow(project.id);
    phase = "incremental";
    // Poll 1 processes pages 1..40 (2,000 items) and persists continuation at page 41.
    await github.syncNow(project.id);
    expect(pagesSeen[0]).toBe(1);
    expect(pagesSeen.at(-1)).toBe(40);
    expect(github.data.syncState(project.id).since).toBe("2026-12-06T00:00:00.000Z");

    // Poll 2 resumes at page 41 (item #1), completes the window, and advances `since`.
    await github.syncNow(project.id);
    expect(pagesSeen.at(-1)).toBe(41);
    expect(github.data.syncState(project.id).since).toBe("2026-12-06T02:00:00.000Z");
    expect(github.data.issue(project.id, 2001)?.number).toBe(2001);
  });

  it("persists headCrossRepository through SQLite + factory lookup, preserves cursor on failed sync, and respects case-sensitive mount paths", async () => {
    const home = mkTemp("codeden-persist-guard-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const repo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    let failStatusOnce = false;
    let phase: "baseline" | "burst" = "baseline";
    const burstPagesSeen: number[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const path = url.pathname.replace(/^\/api\/v1/, "");
      if (path === "/user") return Response.json({ login: "alice" });
      if (path === "/repos/alice/widgets/issues") {
        if (url.searchParams.get("state") === "closed") return Response.json([]);
        const page = Number(url.searchParams.get("page") ?? "1");
        if (phase === "baseline") {
          return Response.json(
            page === 1
              ? [
                  {
                    number: 7,
                    title: "Fork PR colliding with local branch",
                    state: "open",
                    html_url: "http://localhost:3000/alice/widgets/pulls/7",
                    labels: [],
                    user: { login: "stranger" },
                    body: "",
                    comments: 0,
                    created_at: "2026-12-06T00:00:00Z",
                    updated_at: "2026-12-06T00:00:00Z",
                    closed_at: null,
                    pull_request: { merged: false, merged_at: null },
                  },
                ]
              : [],
          );
        }
        burstPagesSeen.push(page);
        const startIdx = (page - 1) * 50;
        const total = 2001;
        if (startIdx >= total) return Response.json([]);
        const count = Math.min(50, total - startIdx);
        return Response.json(
          Array.from({ length: count }, (_, j) => {
            if (page === 1 && j === 0) {
              return {
                number: 7,
                title: "Fork PR colliding with local branch",
                state: "open",
                html_url: "http://localhost:3000/alice/widgets/pulls/7",
                labels: [],
                user: { login: "stranger" },
                body: "",
                comments: 0,
                created_at: "2026-12-06T00:00:00Z",
                updated_at: "2026-12-06T02:00:00Z",
                closed_at: null,
                pull_request: { merged: false, merged_at: null },
              };
            }
            const n = 100 + total - (startIdx + j);
            return {
              number: n,
              title: `Burst #${n}`,
              state: "open",
              html_url: `http://localhost:3000/alice/widgets/issues/${n}`,
              labels: [],
              user: { login: "alice" },
              body: "",
              comments: 0,
              created_at: "2026-12-06T00:00:00Z",
              updated_at: "2026-12-06T02:00:00Z",
              closed_at: null,
            };
          }),
        );
      }
      if (path === "/repos/alice/widgets/pulls/7") {
        return Response.json({
          number: 7,
          title: "Fork PR colliding with local branch",
          state: "open",
          html_url: "http://localhost:3000/alice/widgets/pulls/7",
          user: { login: "stranger" },
          body: "",
          head: {
            ref: "feat/local",
            sha: "forksha1",
            repo: { full_name: "stranger/widgets" },
          },
          base: { ref: "main", sha: "base1" },
          mergeable: true,
          created_at: "2026-12-06T00:00:00Z",
          updated_at: "2026-12-06T00:00:00Z",
          merged: false,
          merged_at: null,
          closed_at: null,
        });
      }
      if (path === "/repos/alice/widgets/pulls/7/reviews") return Response.json([]);
      if (path === "/repos/alice/widgets/pulls/7/commits") return Response.json([]);
      if (path === "/repos/alice/widgets/commits/forksha1/status") {
        if (failStatusOnce) {
          failStatusOnce = false;
          return Response.json({ message: "temporary 500" }, { status: 500 });
        }
        return Response.json({ state: "pending", statuses: [] });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    };

    const dummyRunner = {
      status: () => ({ connected: true, backend: "local" }),
      providers: () => [],
      request: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000",
      token: "tok-guard",
    });
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const { project } = await projects.create({ source: { type: "local", path: repoDir } });

    // 1. Baseline sync persists fork PR #7 with headCrossRepository = true in SQLite.
    await github.syncNow(project.id);
    const persistedPr = github.data.pr(project.id, 7);
    expect(persistedPr?.headCrossRepository).toBe(true);
    expect(persistedPr?.sessionId).toBeNull();

    // Factory prForSession must NOT match the persisted fork PR by colliding local branch name.
    const factoryPort = new GithubFactoryPort(github);
    expect(factoryPort.prForSession(project.id, "sess-local", "feat/local")).toBeNull();

    // A second poll on the unchanged fork PR must emit zero spurious pr.updated events.
    const seqBefore = store.headSeq();
    await github.syncNow(project.id);
    expect(store.headSeq()).toBe(seqBefore);

    // 2. Transient PR status 500 during a 2,001-item burst must NOT persist continuation page 41.
    phase = "burst";
    failStatusOnce = true;
    await expect(github.syncNow(project.id)).rejects.toThrow(/temporary 500/);
    expect(github.data.syncState(project.id).etags.__gitea_next_page).toBeUndefined();
    expect(github.data.issue(project.id, 2100)).toBeUndefined();

    // Retry starts cleanly from page 1, persists 1,999 issues + PR #7, then poll 2 finishes item #2,001.
    burstPagesSeen.length = 0;
    await github.syncNow(project.id);
    expect(burstPagesSeen[0]).toBe(1);
    expect(burstPagesSeen.at(-1)).toBe(40);
    await github.syncNow(project.id);
    expect(burstPagesSeen.at(-1)).toBe(41);
    expect(github.data.issue(project.id, 2100)?.number).toBe(2100);
    expect(github.data.issue(project.id, 101)?.number).toBe(101);

    // 3. Case-sensitive mount paths (/Dev vs /dev) are treated as distinct repositories.
    const forgeDevUpper = {
      providerId: "local-gitea",
      providerType: "gitea" as const,
      baseUrl: "https://corp.internal/Dev",
      owner: "alice",
      repo: "widgets",
      remoteUrl: "https://corp.internal/Dev/alice/widgets.git",
      defaultBranch: "main",
      manual: false,
    };
    const forgeDevLower = { ...forgeDevUpper, baseUrl: "https://corp.internal/dev" };
    expect(sameForgeRepo(forgeDevUpper, forgeDevLower)).toBe(false);
    expect(
      githubRepoChanged(
        { github: null, forge: forgeDevUpper },
        { ...project, kind: "gitea", forge: forgeDevLower },
      ),
    ).toBe(true);

    // PrFilesCache must also isolate entries by canonicalForgeBaseUrl (/Dev vs /dev).
    let fileReads = 0;
    const filesCache = new PrFilesCache(async (r) => {
      fileReads++;
      return [
        {
          path: `${r.baseUrl}/file.ts`,
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: null,
        },
      ];
    });
    const devFiles = await filesCache.get(forgeDevUpper, 1, {
      headSha: "same-sha",
      baseBranch: "main",
    });
    const lowerFiles = await filesCache.get(forgeDevLower, 1, {
      headSha: "same-sha",
      baseBranch: "main",
    });
    expect(fileReads).toBe(2);
    expect(devFiles[0]?.path).toBe("https://corp.internal/Dev/file.ts");
    expect(lowerFiles[0]?.path).toBe("https://corp.internal/dev/file.ts");
  });

  it("exposes CI runs, job steps, logs, artifact downloads, and reruns via MCP tools on Gitea", async () => {
    const home = mkTemp("codeden-gitea-ci-mcp-");
    const database = openDatabase(join(home, "codeden.db"));
    const db = database.db;
    cleanups.push(() => database.close());
    const store = new EventStore(db);
    const settings = new SettingsStore(join(home, "settings.json"));
    const secrets = new MemorySecretStore();
    const sessionRepo = new SessionRepo(db, store);
    const artifacts = new ArtifactService(db, store, join(home, "artifacts"));
    const inbox = new InboxService(db, store, () => async () => {});
    const projects = new ProjectService({
      db,
      store,
      exec: runTool,
      projectsDir: join(home, "projects"),
      providers: () => settings.get().repoProviders,
    });

    const rerunCalls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (u.pathname === "/api/v1/user") return Response.json({ login: "alice" });
      if (u.pathname === "/api/v1/repos/alice/widgets/actions/runs") {
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 77,
              run_number: 12,
              display_title: "CI",
              status: "completed",
              conclusion: "failure",
              head_branch: "main",
              head_sha: "abc1234",
              event: "push",
              html_url: "http://localhost:3000/alice/widgets/actions/runs/77",
              created_at: "2026-04-12T10:00:00Z",
              updated_at: "2026-04-12T10:01:00Z",
            },
          ],
        });
      }
      if (u.pathname === "/api/v1/repos/alice/widgets/actions/runs/77/jobs") {
        return Response.json({
          total_count: 2,
          jobs: [
            {
              id: 701,
              run_id: 77,
              name: "lint",
              status: "completed",
              conclusion: "success",
              steps: [{ number: 1, name: "Lint", status: "completed", conclusion: "success" }],
            },
            {
              id: 702,
              run_id: 77,
              name: "test",
              status: "completed",
              conclusion: "failure",
              runner_name: "local-lxc",
              steps: [
                { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
                { number: 2, name: "Unit tests", status: "completed", conclusion: "failure" },
              ],
            },
          ],
        });
      }
      if (u.pathname === "/api/v1/repos/alice/widgets/actions/runs/77/artifacts") {
        return Response.json({
          total_count: 1,
          artifacts: [
            {
              id: 901,
              name: "test-report",
              size_in_bytes: 4,
              expired: false,
            },
          ],
        });
      }
      if (u.pathname === "/api/v1/repos/alice/widgets/actions/jobs/702/logs") {
        return new Response("step 1 ok\nFAIL expected 1 to be 2\ndone\n", { status: 200 });
      }
      if (u.pathname === "/api/v1/repos/alice/widgets/actions/artifacts/901/zip") {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      if (
        method === "POST" &&
        u.pathname.startsWith("/api/v1/repos/alice/widgets/actions/runs/77/")
      ) {
        rerunCalls.push(u.pathname);
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    };

    const dummyRunner = {
      send: async () => {
        throw new Error("not used");
      },
    } as unknown as RunnerPort;

    const github = new GithubService({
      db,
      store,
      projects,
      repo: sessionRepo,
      artifacts,
      inbox,
      runner: dummyRunner,
      exec: runTool,
      secrets,
      getSettings: () => settings.get(),
      patchSettings: (patch) => settings.update(patch),
      fetch: fakeFetch,
    });

    await github.forges.create({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000",
      token: "tok-ci",
    });
    const repoDir = initGitRepo("http://localhost:3000/alice/widgets.git");
    const { project } = await projects.create({ source: { type: "local", path: repoDir } });

    const services = { github, projects, sessionRepo, artifacts } as unknown as AppServices;
    const ctx = {
      services,
      projectId: project.id,
      sessionId: null,
      role: "agent" as const,
      caller: "mcp" as const,
      signal: new AbortController().signal,
    };

    const listed = (await listCiRunsTool.handler({ limit: 5 }, ctx)) as {
      count: number;
      runs: Array<{ id: number; conclusion: string | null }>;
    };
    expect(listed.count).toBe(1);
    expect(listed.runs[0]?.id).toBe(77);

    const inspected = (await getCiRunTool.handler({ runId: 77 }, ctx)) as {
      jobs: Array<{ id: number; steps: Array<{ name: string; conclusion: string | null }> }>;
      artifacts: Array<{ id: number; name: string }>;
    };
    expect(inspected.jobs[1]?.steps[1]).toMatchObject({
      name: "Unit tests",
      conclusion: "failure",
    });
    expect(inspected.artifacts[0]).toMatchObject({ id: 901, name: "test-report" });

    // Omitting jobId auto-picks the failing job (#702) and supports query filtering.
    const logs = (await getCiLogsTool.handler({ runId: 77, query: "FAIL" }, ctx)) as {
      jobId: number;
      logs: string;
    };
    expect(logs.jobId).toBe(702);
    expect(logs.logs).toContain("FAIL expected 1 to be 2");

    // Downloading an artifact saves it inside CodeDen's managed artifacts directory.
    const downloaded = (await downloadCiArtifactTool.handler(
      { artifactId: 901, name: "test-report" },
      ctx,
    )) as { path: string; sizeBytes: number };
    expect(downloaded.sizeBytes).toBe(4);
    expect(downloaded.path.startsWith(artifacts.rootDir)).toBe(true);
    expect(readFileSync(downloaded.path)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    // Rerun individual job & rerun failed jobs both hit the expected Gitea endpoints.
    await rerunCiRunTool.handler({ runId: 77, jobId: 702 }, ctx);
    await rerunCiRunTool.handler({ runId: 77 }, ctx);
    expect(rerunCalls).toEqual([
      "/api/v1/repos/alice/widgets/actions/runs/77/jobs/702/rerun",
      "/api/v1/repos/alice/widgets/actions/runs/77/rerun-failed-jobs",
    ]);
  });
});
