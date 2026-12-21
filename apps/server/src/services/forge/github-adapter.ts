import {
  BUILTIN_GITHUB_PROVIDER,
  type ChecksState,
  type CreateGithubIssueRequest,
  type ForgeCiArtifact,
  type ForgeCiJob,
  type ForgeCiRun,
  type ForgeConnection,
  type ForgeProviderConfig,
  type ForgeRepo,
  type ForgeTokenSource,
  type GitHubPrRef,
  type GithubLabelRequest,
  GithubPr,
  type GithubPrDiffFile,
  type MergePrRequest,
  type MergePrResponse,
} from "@codeden/contracts";
import { errorMessage, ServiceError } from "../errors";
import type { GithubAuth } from "../github/auth";
import type { ConditionalResult, GithubClient } from "../github/client";
import type { RestIssue } from "../github/diff";
import { commitEvidence, type EvidenceFile, type PublishedEvidence } from "../github/evidence";
import { authorAssociation, fetchPullRequests, toGithubPr } from "../github/graphql";
import { commentOnIssue } from "../github/issues";
import { type PrInfo, readPrInfo, toUnifiedPatch } from "../github/pr-files";
import type { SecretStore } from "../secrets";
import {
  githubBranchCiPolicy,
  githubDownloadCiArtifact,
  githubGetCiJobLogs,
  githubListCiArtifacts,
  githubListCiJobs,
  githubListCiRuns,
  githubRerunCi,
} from "./github-actions";
import {
  githubActionsAvailable,
  githubChecksForCommit,
  githubCommenters,
  githubCompareCommits,
  githubGetBranchHead,
  githubIssueAuthor,
  githubLabelIssue,
  githubMainShaAt,
  githubRevertMatches,
  githubRevertMerge,
  githubShareVision,
} from "./github-ops";
import type {
  ForgeActor,
  ForgeAdapter,
  ForgeBranchCiPolicy,
  ForgeCompareResult,
  ForgeRawComment,
} from "./types";

export interface GithubAdapterDeps {
  auth: GithubAuth;
  client: GithubClient;
  secrets: SecretStore;
  log?: (message: string) => void;
}

/**
 * Built-in GitHub `ForgeAdapter` backed by Octokit (`GithubClient` + `GithubAuth`).
 * Preserves conditional ETags, batched GraphQL PR reads, and Git Data API evidence/vision/reverts.
 */
export class GithubForgeAdapter implements ForgeAdapter {
  readonly config: ForgeProviderConfig = BUILTIN_GITHUB_PROVIDER;
  private cachedLogin: { value: string; token: string } | null = null;

  constructor(private readonly deps: GithubAdapterDeps) {}

  invalidate(): void {
    this.deps.auth.invalidate();
    this.cachedLogin = null;
  }

  async token(): Promise<{ value: string; source: ForgeTokenSource } | null> {
    return this.deps.auth.token();
  }

  async connection(): Promise<ForgeConnection> {
    const hasStoredToken = Boolean(
      (await this.deps.secrets.get("github.token").catch(() => null))?.trim(),
    );
    const token = await this.deps.auth.token();
    if (!token) {
      return {
        providerId: this.config.id,
        providerType: "github",
        providerName: this.config.name,
        baseUrl: this.config.baseUrl,
        connected: false,
        source: null,
        hasStoredToken,
        login: null,
        message: this.deps.auth.lastReason() ?? "GitHub is not connected",
      };
    }
    if (this.cachedLogin?.token !== token.value) {
      try {
        const login = await this.deps.client.run(
          async (o) => (await o.rest.users.getAuthenticated()).data.login,
        );
        this.cachedLogin = { value: login, token: token.value };
      } catch (error) {
        const message = error instanceof ServiceError ? error.message : errorMessage(error);
        return {
          providerId: this.config.id,
          providerType: "github",
          providerName: this.config.name,
          baseUrl: this.config.baseUrl,
          connected: false,
          source: token.source,
          hasStoredToken,
          login: null,
          message,
        };
      }
    }
    return {
      providerId: this.config.id,
      providerType: "github",
      providerName: this.config.name,
      baseUrl: this.config.baseUrl,
      connected: true,
      source: token.source,
      hasStoredToken,
      login: this.cachedLogin?.value ?? null,
      message: null,
    };
  }

  async viewerLogin(): Promise<string | null> {
    const conn = await this.connection();
    return conn.connected ? conn.login : null;
  }

  // ---------------------------------------------------------------- Issues

  listIssuesPage(
    repo: ForgeRepo,
    opts: {
      state: "open" | "closed" | "all";
      since?: string;
      page?: number;
      perPage?: number;
      sort?: "updated";
      direction?: "asc" | "desc";
      etag?: string;
    },
  ): Promise<ConditionalResult<RestIssue[]>> {
    return this.deps.client.conditionalGet<RestIssue[]>(
      "GET /repos/{owner}/{repo}/issues",
      {
        owner: repo.owner,
        repo: repo.repo,
        state: opts.state,
        per_page: opts.perPage ?? 100,
        ...(opts.page ? { page: opts.page } : {}),
        ...(opts.sort ? { sort: opts.sort } : {}),
        ...(opts.direction ? { direction: opts.direction } : {}),
        ...(opts.since ? { since: opts.since } : {}),
      },
      opts.etag,
    );
  }

  getIssue(repo: ForgeRepo, number: number): Promise<RestIssue> {
    return this.deps.client.run(async (o) => {
      const res = await o.rest.issues.get({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: number,
      });
      return res.data as RestIssue;
    });
  }

  listIssueComments(
    repo: ForgeRepo,
    number: number,
    opts: { since?: string; all?: boolean } = {},
  ): Promise<ForgeRawComment[]> {
    return this.deps.client.run(async (o) => {
      const params = {
        owner: repo.owner,
        repo: repo.repo,
        issue_number: number,
        per_page: 100,
        ...(opts.since ? { since: opts.since } : {}),
      };
      const data = opts.all
        ? await o.paginate(o.rest.issues.listComments, params)
        : (await o.rest.issues.listComments(params)).data;
      return data.map((c) => ({
        id: c.id,
        author: c.user?.login ?? null,
        authorAssociation: authorAssociation(c.author_association),
        body: c.body ?? "",
        createdAt: c.created_at,
        url: c.html_url,
      }));
    });
  }

  createIssue(repo: ForgeRepo, req: CreateGithubIssueRequest): Promise<RestIssue> {
    return this.deps.client.run(async (o) => {
      const res = await o.rest.issues.create({
        owner: repo.owner,
        repo: repo.repo,
        title: req.title,
        body: req.body,
        labels: req.labels,
      });
      return res.data as RestIssue;
    });
  }

  commentOnIssue(
    repo: ForgeRepo,
    number: number,
    body: string,
  ): Promise<{ id: number; url: string }> {
    return commentOnIssue({ client: this.deps.client }, repo, number, body);
  }

  labelIssue(repo: ForgeRepo, number: number, req: GithubLabelRequest): Promise<RestIssue> {
    return githubLabelIssue(this.deps.client, repo, number, req);
  }

  async closeIssue(
    repo: ForgeRepo,
    number: number,
    reason: "completed" | "not_planned",
  ): Promise<RestIssue> {
    await this.deps.client.run((o) =>
      o.rest.issues.update({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: number,
        state: "closed",
        state_reason: reason,
      }),
    );
    return this.getIssue(repo, number);
  }

  // ---------------------------------------------------------------- Pull Requests

  async fetchPullRequests(
    projectId: string,
    repo: ForgeRepo,
    numbers: number[],
    sessionFor: (headBranch: string, number: number) => string | null,
  ): Promise<Array<{ pr: GithubPr; viewer: string | null }>> {
    const fetched = await fetchPullRequests(this.deps.client, repo.owner, repo.repo, numbers);
    return fetched.map(({ node, viewer }) => ({
      pr: GithubPr.parse(toGithubPr(projectId, node, sessionFor(node.headRefName, node.number))),
      viewer,
    }));
  }

  listOpenPrsForBranch(
    repo: ForgeRepo,
    branch: string,
  ): Promise<Array<{ number: number; title: string; url: string }>> {
    return this.deps.client.run(async (o) => {
      const res = await o.rest.pulls.list({
        owner: repo.owner,
        repo: repo.repo,
        head: `${repo.owner}:${branch}`,
        state: "open",
        per_page: 10,
      });
      return res.data.map((p) => ({ number: p.number, title: p.title, url: p.html_url }));
    });
  }

  createPr(
    repo: ForgeRepo,
    input: { title: string; body: string; head: string; base: string; draft: boolean },
  ): Promise<{ number: number; url: string; title: string }> {
    return this.deps.client.run(async (o) => {
      const created = await o.rest.pulls.create({
        owner: repo.owner,
        repo: repo.repo,
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft,
      });
      return {
        number: created.data.number,
        url: created.data.html_url,
        title: created.data.title,
      };
    });
  }

  async updatePr(
    repo: ForgeRepo,
    number: number,
    input: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<void> {
    await this.deps.client.run((o) =>
      o.rest.pulls.update({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: number,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.state !== undefined ? { state: input.state } : {}),
      }),
    );
  }

  getPrInfo(repo: ForgeRepo, number: number): Promise<PrInfo> {
    return readPrInfo(this.deps.client, repo, number);
  }

  listPrFiles(repo: ForgeRepo, number: number): Promise<GithubPrDiffFile[]> {
    return this.deps.client.run(async (o) => {
      const files = await o.paginate(o.rest.pulls.listFiles, {
        owner: repo.owner,
        repo: repo.repo,
        pull_number: number,
        per_page: 100,
      });
      return files.map((raw) => {
        const base = {
          path: raw.filename,
          ...(raw.previous_filename ? { previousPath: raw.previous_filename } : {}),
          status: raw.status,
          additions: raw.additions,
          deletions: raw.deletions,
        };
        return { ...base, patch: toUnifiedPatch(base, raw.patch) };
      });
    });
  }

  mergePr(repo: ForgeRepo, number: number, req: MergePrRequest): Promise<MergePrResponse> {
    return this.deps.client.run(async (o) => {
      const res = await o.rest.pulls.merge({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: number,
        merge_method: req.method,
        ...(req.sha ? { sha: req.sha } : {}),
        ...(req.commitTitle ? { commit_title: req.commitTitle } : {}),
        ...(req.commitMessage ? { commit_message: req.commitMessage } : {}),
      });
      return { merged: res.data.merged, sha: res.data.sha ?? null };
    });
  }

  async updatePrBranch(repo: ForgeRepo, number: number, expectedHeadSha: string): Promise<void> {
    await this.deps.client.run((o) =>
      o.rest.pulls.updateBranch({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: number,
        expected_head_sha: expectedHeadSha,
      }),
    );
  }

  // ---------------------------------------------------------------- Evidence & Factory

  commitEvidence(
    repo: ForgeRepo,
    folder: string,
    files: EvidenceFile[],
    message: string,
  ): Promise<{ commitSha: string; files: PublishedEvidence[] }> {
    return commitEvidence(this.deps.client, repo, folder, files, message);
  }

  issueAuthor(repo: ForgeRepo, number: number): Promise<ForgeActor> {
    return githubIssueAuthor(this.deps.client, repo, number);
  }

  commenters(repo: ForgeRepo, number: number, opts: { pr: boolean }): Promise<ForgeActor[]> {
    return githubCommenters(this.deps.client, repo, number, opts);
  }

  checksForCommit(repo: ForgeRepo, sha: string): Promise<{ state: ChecksState; failed: string[] }> {
    return githubChecksForCommit(this.deps.client, repo, sha);
  }

  getBranchHead(repo: ForgeRepo, branch: string): Promise<string> {
    return githubGetBranchHead(this.deps.client, repo, branch);
  }

  mainShaAt(repo: ForgeRepo, branch: string, at: string): Promise<string | null> {
    return githubMainShaAt(this.deps.client, repo, branch, at);
  }

  compareCommits(repo: ForgeRepo, base: string, head: string): Promise<ForgeCompareResult> {
    return githubCompareCommits(this.deps.client, repo, base, head);
  }

  prDiffFilesAt(
    repo: ForgeRepo,
    _number: number,
    baseBranch: string,
    headSha: string,
  ): Promise<ForgeCompareResult> {
    return githubCompareCommits(this.deps.client, repo, baseBranch, headSha);
  }

  actionsAvailable(repo: ForgeRepo): Promise<boolean | null> {
    return githubActionsAvailable(this.deps.client, repo, this.deps.log);
  }

  branchCiPolicy(repo: ForgeRepo, branch: string): Promise<ForgeBranchCiPolicy> {
    return githubBranchCiPolicy(this.deps.client, repo, branch);
  }

  shareVision(repo: ForgeRepo, path: string, contents: string): Promise<GitHubPrRef | null> {
    return githubShareVision(this.deps.client, repo, path, contents);
  }

  revertMerge(
    repo: ForgeRepo,
    merge: { sha: string; prNumber: number; title: string },
  ): Promise<GitHubPrRef | null> {
    return githubRevertMerge(this.deps.client, repo, merge);
  }

  revertMatches(repo: ForgeRepo, revert: { headSha: string; mergeSha: string }): Promise<boolean> {
    return githubRevertMatches(this.deps.client, repo, revert);
  }

  listCiRuns(
    repo: ForgeRepo,
    opts?: { branch?: string; headSha?: string; status?: string; limit?: number },
  ): Promise<ForgeCiRun[]> {
    return githubListCiRuns(this.deps.client, repo, opts);
  }

  listCiJobs(repo: ForgeRepo, runId: number): Promise<ForgeCiJob[]> {
    return githubListCiJobs(this.deps.client, repo, runId);
  }

  getCiJobLogs(repo: ForgeRepo, jobId: number, opts?: { maxBytes?: number }): Promise<string> {
    return githubGetCiJobLogs(this.deps.client, repo, jobId, opts);
  }

  listCiArtifacts(repo: ForgeRepo, runId: number): Promise<ForgeCiArtifact[]> {
    return githubListCiArtifacts(this.deps.client, repo, runId);
  }

  downloadCiArtifact(
    repo: ForgeRepo,
    artifactId: number,
    opts?: { maxBytes?: number },
  ): Promise<Buffer> {
    return githubDownloadCiArtifact(this.deps.client, repo, artifactId, opts);
  }

  rerunCi(
    repo: ForgeRepo,
    runId: number,
    opts?: { jobId?: number; failedOnly?: boolean },
  ): Promise<void> {
    return githubRerunCi(this.deps.client, repo, runId, opts);
  }
}
