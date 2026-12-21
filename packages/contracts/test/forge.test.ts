import { describe, expect, it } from "vitest";
import {
  CreateForgeProviderRequest,
  ForgeCiArtifact,
  ForgeCiJob,
  ForgeCiRun,
  ForgeProviderConfig,
  ForgeRepo,
  forgeCloneUrl,
  forgeCredentialScope,
  forgeDisplayName,
  forgeIssueUrl,
  forgePrUrl,
  forgeRawBlobUrl,
  forgeSecretKey,
  GitCredential,
  isForgeProject,
  isForgeSecretKey,
  normalizeForgeBaseUrl,
  Project,
  ProjectForgeSelection,
  projectForge,
  Settings,
  sameForgeBaseUrl,
} from "../src";

const baseProject = {
  id: "proj-1",
  name: "Demo",
  slug: "demo",
  path: "/tmp/demo",
  defaultBranch: "main",
  defaultProvider: null,
  autonomy: null,
  timezone: null,
  createdAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
  archivedAt: null,
};

describe("forge contracts", () => {
  it("normalizes and validates provider base URLs", () => {
    expect(normalizeForgeBaseUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(normalizeForgeBaseUrl("https://git.example.com/gitea///")).toBe(
      "https://git.example.com/gitea",
    );
    expect(() => normalizeForgeBaseUrl("ftp://git.example.com")).toThrow();
    expect(() => normalizeForgeBaseUrl("https://user:pass@git.example.com")).toThrow();
    expect(() => normalizeForgeBaseUrl("https://git.example.com?foo=bar")).toThrow();
  });

  it("round-trips ForgeProviderConfig and Settings.repoProviders", () => {
    const provider = ForgeProviderConfig.parse({
      id: "local-gitea",
      name: "Local Gitea",
      type: "gitea",
      baseUrl: "http://localhost:3000/",
      sshHost: "git.local",
    });
    expect(provider.baseUrl).toBe("http://localhost:3000");
    expect(provider.sshHost).toBe("git.local");
    expect(provider.teaLogin).toBeNull();

    const settings = Settings.parse({ repoProviders: [provider] });
    expect(settings.repoProviders).toHaveLength(1);
    expect(settings.repoProviders[0]?.id).toBe("local-gitea");

    expect(() =>
      Settings.parse({
        repoProviders: [
          { id: "github", name: "GitHub", type: "github", baseUrl: "https://github.com" },
        ],
      }),
    ).toThrow(/reserved/);

    expect(() =>
      Settings.parse({
        repoProviders: [provider, provider],
      }),
    ).toThrow(/unique/);
  });

  it("parses legacy github projects, gitea projects, and local projects", () => {
    const legacyGithub = Project.parse({
      ...baseProject,
      kind: "github",
      github: {
        owner: "acme",
        repo: "app",
        remoteUrl: "https://github.com/acme/app.git",
        defaultBranch: "main",
      },
    });
    expect(isForgeProject(legacyGithub)).toBe(true);
    expect(projectForge(legacyGithub)).toEqual({
      providerId: "github",
      providerType: "github",
      baseUrl: "https://github.com",
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
      manual: false,
    });

    const gitea = Project.parse({
      ...baseProject,
      kind: "gitea",
      forge: {
        providerId: "local-gitea",
        providerType: "gitea",
        baseUrl: "http://localhost:3000",
        owner: "alice",
        repo: "widgets",
        remoteUrl: "http://localhost:3000/alice/widgets.git",
        defaultBranch: "main",
        manual: true,
      },
    });
    expect(isForgeProject(gitea)).toBe(true);
    expect(projectForge(gitea)?.providerType).toBe("gitea");
    expect(projectForge(gitea)?.manual).toBe(true);

    const local = Project.parse({ ...baseProject, kind: "local" });
    expect(isForgeProject(local)).toBe(false);
    expect(projectForge(local)).toBeNull();
    expect(local.forgeMode).toBeUndefined();
  });

  it("formats forge URLs correctly for GitHub and Gitea", () => {
    const gh = ForgeRepo.parse({
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
    });
    const gt = ForgeRepo.parse({
      providerId: "local-gitea",
      providerType: "gitea",
      baseUrl: "http://localhost:3000/gitea",
      owner: "alice",
      repo: "widgets",
      remoteUrl: "http://localhost:3000/gitea/alice/widgets.git",
      defaultBranch: "main",
    });

    expect(forgeIssueUrl(gh, 12)).toBe("https://github.com/acme/app/issues/12");
    expect(forgePrUrl(gh, 12)).toBe("https://github.com/acme/app/pull/12");
    expect(forgeRawBlobUrl(gh, "abc123", "pr-1/s/shot 1.png")).toBe(
      "https://github.com/acme/app/blob/abc123/pr-1/s/shot%201.png?raw=true",
    );
    expect(forgeCloneUrl(gh)).toBe("https://github.com/acme/app.git");

    expect(forgeIssueUrl(gt, 5)).toBe("http://localhost:3000/gitea/alice/widgets/issues/5");
    expect(forgePrUrl(gt, 5)).toBe("http://localhost:3000/gitea/alice/widgets/pulls/5");
    expect(forgeRawBlobUrl(gt, "deadbeef", "pr-5/s/shot.png")).toBe(
      "http://localhost:3000/gitea/alice/widgets/raw/commit/deadbeef/pr-5/s/shot.png",
    );
    expect(forgeCloneUrl(gt)).toBe("http://localhost:3000/gitea/alice/widgets.git");
    expect(forgeCredentialScope(gt.baseUrl)).toBe("http://localhost:3000");
    expect(forgeDisplayName("gitea")).toBe("Gitea");
    expect(forgeDisplayName("gitea", "Office Gitea")).toBe("Office Gitea");

    // Reject path traversal / slashes in pinned ProjectForgeSelection coordinates.
    expect(() =>
      ProjectForgeSelection.parse({ mode: "pinned", providerId: "local-gitea", owner: "../evil" }),
    ).toThrow();
    expect(() =>
      ProjectForgeSelection.parse({ mode: "pinned", providerId: "local-gitea", repo: "a/b" }),
    ).toThrow();
    expect(
      GitCredential.parse({ scope: "http://[::1]:3000", username: "alice", password: "tok" }).scope,
    ).toBe("http://[::1]:3000");
    expect(
      GitCredential.parse({ scope: "http://[fd12::1]:3000", username: "alice", password: "tok" })
        .scope,
    ).toBe("http://[fd12::1]:3000");
    expect(() =>
      GitCredential.parse({ scope: "http://[fc::1]:3000", username: "alice", password: "tok" }),
    ).toThrow();

    // Origin comparison is case-insensitive, while mount pathnames are case-sensitive.
    expect(sameForgeBaseUrl("HTTPS://GIT.LOCAL/gitea/", "https://git.local/gitea")).toBe(true);
    expect(sameForgeBaseUrl("https://git.local/TeamA", "https://git.local/teama")).toBe(false);
  });

  it("round-trips CI run, job/step, and artifact schemas", () => {
    const run = ForgeCiRun.parse({
      id: 42,
      runNumber: 7,
      attempt: 1,
      name: "CI",
      path: ".gitea/workflows/ci.yml",
      event: "pull_request",
      headBranch: "feat/x",
      headSha: "abc1234",
      status: "completed",
      conclusion: "failure",
      url: "https://git.local/alice/widgets/actions/runs/42",
      createdAt: "2026-12-20T00:00:00.000Z",
      startedAt: "2026-12-20T00:00:05.000Z",
      completedAt: "2026-12-20T00:02:00.000Z",
      updatedAt: "2026-12-20T00:02:00.000Z",
    });
    expect(run.id).toBe(42);
    const job = ForgeCiJob.parse({
      id: 101,
      runId: 42,
      name: "test",
      status: "completed",
      conclusion: "failure",
      url: "https://git.local/alice/widgets/actions/runs/42/jobs/101",
      runnerName: "remote-coding",
      startedAt: "2026-12-20T00:00:05.000Z",
      completedAt: "2026-12-20T00:02:00.000Z",
      steps: [
        {
          number: 1,
          name: "Checkout",
          status: "completed",
          conclusion: "success",
          startedAt: "2026-12-20T00:00:05.000Z",
          completedAt: "2026-12-20T00:00:10.000Z",
        },
      ],
    });
    expect(job.steps[0]?.name).toBe("Checkout");
    const artifact = ForgeCiArtifact.parse({
      id: 9,
      name: "test-report",
      sizeBytes: 2048,
      expired: false,
      createdAt: "2026-12-20T00:02:00.000Z",
      expiresAt: null,
    });
    expect(artifact.name).toBe("test-report");
  });

  it("validates secret keys, provider requests, selections, and HTTP git credentials", () => {
    expect(forgeSecretKey("github")).toBe("github.token");
    expect(forgeSecretKey("local-gitea")).toBe("forge.local-gitea.token");
    expect(isForgeSecretKey("forge.local-gitea.token")).toBe(true);
    expect(isForgeSecretKey("github.token")).toBe(false);
    expect(isForgeSecretKey("forge.bad/key.token")).toBe(false);

    expect(
      CreateForgeProviderRequest.parse({
        name: "Local Gitea",
        type: "gitea",
        baseUrl: "http://127.0.0.1:3000/",
        token: "secret-pat",
      }).baseUrl,
    ).toBe("http://127.0.0.1:3000");

    expect(ProjectForgeSelection.parse({ mode: "auto" })).toEqual({ mode: "auto" });
    expect(ProjectForgeSelection.parse({ mode: "local" })).toEqual({ mode: "local" });
    expect(
      ProjectForgeSelection.parse({
        mode: "pinned",
        providerId: "local-gitea",
        owner: "alice",
        repo: "widgets",
      }),
    ).toMatchObject({ mode: "pinned", providerId: "local-gitea" });

    expect(
      GitCredential.parse({
        scope: "http://localhost:3000",
        username: "codeden",
        password: "tok",
      }).scope,
    ).toBe("http://localhost:3000");
  });
});
