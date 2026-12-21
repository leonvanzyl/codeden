import type {
  ChecksState,
  CreateGithubIssueRequest,
  ForgeCiArtifact,
  ForgeCiJob,
  ForgeCiRun,
  ForgeConnection,
  ForgeProviderConfig,
  ForgeRepo,
  ForgeTokenSource,
  GitHubPrRef,
  GithubLabelRequest,
  GithubPr,
  GithubPrDiffFile,
  MergePrRequest,
  MergePrResponse,
} from "@codeden/contracts";
import { errorMessage, ServiceError } from "../errors";
import type { ConditionalResult } from "../github/client";
import type { RestIssue } from "../github/diff";
import type { EvidenceFile, PublishedEvidence } from "../github/evidence";
import { CODEDEN_COMMENT_MARKER, isCodedenComment } from "../github/issues";
import type { PrInfo } from "../github/pr-files";
import type { SecretStore } from "../secrets";
import {
  giteaBranchCiPolicy,
  giteaDownloadCiArtifact,
  giteaGetCiJobLogs,
  giteaListCiArtifacts,
  giteaListCiJobs,
  giteaListCiRuns,
  giteaRerunCi,
} from "./gitea-actions";
import { GiteaAuth } from "./gitea-auth";
import { GITEA_PAGE_LIMIT, GiteaClient } from "./gitea-client";
import {
  type GiteaIssue,
  type GiteaUser,
  giteaLogin,
  giteaToRestIssue,
  normalizeGiteaTimestamp,
} from "./gitea-diff";
import {
  ensureGiteaLabelIds,
  GiteaAssociationCache,
  giteaChecksForCommit,
  giteaCommenters,
  giteaGetBranchHead,
  giteaIssueAuthor,
  giteaLabelIssue,
  giteaMainShaAt,
  giteaRepoBase,
} from "./gitea-meta";
import {
  giteaActionsAvailable,
  giteaCommitEvidence,
  giteaCompareCommits,
  giteaRevertMatches,
  giteaRevertMerge,
  giteaShareVision,
} from "./gitea-ops";
import {
  giteaCreatePr,
  giteaFetchPullRequests,
  giteaGetPrInfo,
  giteaListOpenPrsForBranch,
  giteaListPrFiles,
  giteaMergePr,
  giteaPrDiffFilesAt,
  giteaUpdatePr,
  giteaUpdatePrBranch,
} from "./gitea-prs";
import type {
  ForgeActor,
  ForgeAdapter,
  ForgeBranchCiPolicy,
  ForgeCompareResult,
  ForgeRawComment,
} from "./types";

export interface GiteaAdapterDeps {
  config: ForgeProviderConfig;
  secrets: SecretStore;
  fetch?: typeof fetch;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

const MARKER_SUFFIX = `\n\n${CODEDEN_COMMENT_MARKER}`;

/**
 * Full-parity Gitea REST API v1 adapter (§9).
 * Implements every issue, PR, diff, review, check, evidence, and factory operation.
 */
export class GiteaForgeAdapter implements ForgeAdapter {
  readonly config: ForgeProviderConfig;
  readonly auth: GiteaAuth;
  readonly client: GiteaClient;
  private readonly associations: GiteaAssociationCache;
  private cachedLogin: { value: string; token: string } | null = null;

  constructor(private readonly deps: GiteaAdapterDeps) {
    this.config = deps.config;
    this.auth = new GiteaAuth({
      config: deps.config,
      secrets: deps.secrets,
      userHome: deps.userHome,
      env: deps.env,
    });
    this.client = new GiteaClient({
      config: deps.config,
      auth: this.auth,
      fetch: deps.fetch,
    });
    this.associations = new GiteaAssociationCache(this.client);
  }

  invalidate(): void {
    this.auth.invalidate();
    this.cachedLogin = null;
  }

  async token(): Promise<{ value: string; source: ForgeTokenSource } | null> {
    return this.auth.token();
  }

  async connection(): Promise<ForgeConnection> {
    const hasStoredToken = await this.auth.hasStoredToken();
    const token = await this.auth.token();
    if (!token) {
      return {
        providerId: this.config.id,
        providerType: "gitea",
        providerName: this.config.name,
        baseUrl: this.config.baseUrl,
        connected: false,
        source: null,
        hasStoredToken,
        login: null,
        message: this.auth.lastReason() ?? `${this.config.name} is not connected`,
      };
    }
    if (this.cachedLogin?.token !== token.value) {
      try {
        const user = await this.client.json<GiteaUser>("/user");
        const login = giteaLogin(user);
        if (!login) throw new Error("Gitea did not return a username");
        this.cachedLogin = { value: login, token: token.value };
      } catch (error) {
        const message = error instanceof ServiceError ? error.message : errorMessage(error);
        return {
          providerId: this.config.id,
          providerType: "gitea",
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
      providerType: "gitea",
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

  async listIssuesPage(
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
    const res = await this.client.request<GiteaIssue[]>(`${giteaRepoBase(repo)}/issues`, {
      query: {
        state: opts.state,
        page: opts.page ?? 1,
        limit: Math.min(opts.perPage ?? GITEA_PAGE_LIMIT, GITEA_PAGE_LIMIT),
        ...(opts.since ? { since: opts.since } : {}),
      },
      headers: opts.etag ? { "if-none-match": opts.etag } : undefined,
    });
    if (res.status === 304) return { status: 304 };
    const etag = res.headers.get("etag");
    const items = (Array.isArray(res.data) ? res.data : []).map((raw) =>
      giteaToRestIssue(raw, repo.baseUrl, repo.owner, repo.repo),
    );
    return { status: 200, data: items, etag };
  }

  async getIssue(repo: ForgeRepo, number: number): Promise<RestIssue> {
    const raw = await this.client.json<GiteaIssue>(`${giteaRepoBase(repo)}/issues/${number}`);
    return giteaToRestIssue(raw, repo.baseUrl, repo.owner, repo.repo);
  }

  async listIssueComments(
    repo: ForgeRepo,
    number: number,
    opts: { since?: string; all?: boolean } = {},
  ): Promise<ForgeRawComment[]> {
    interface RawComment {
      id: number;
      user?: GiteaUser | null;
      body?: string | null;
      created_at: string;
      html_url?: string;
    }
    const query = opts.since ? { since: opts.since } : {};
    const list = opts.all
      ? await this.client.paginate<RawComment>(
          `${giteaRepoBase(repo)}/issues/${number}/comments`,
          query,
        )
      : await this.client.json<RawComment[]>(`${giteaRepoBase(repo)}/issues/${number}/comments`, {
          query: { ...query, limit: GITEA_PAGE_LIMIT },
        });
    const authors = [...new Set(list.map((c) => giteaLogin(c.user)).filter(Boolean) as string[])];
    const assoc = await this.associations.resolveMany(repo, authors);
    return list.map((c) => {
      const author = giteaLogin(c.user);
      return {
        id: c.id,
        author,
        authorAssociation: author ? (assoc.get(author.toLowerCase()) ?? "none") : "none",
        body: c.body ?? "",
        createdAt: normalizeGiteaTimestamp(c.created_at) ?? new Date().toISOString(),
        url:
          c.html_url ||
          `${repo.baseUrl}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${number}#issuecomment-${c.id}`,
      };
    });
  }

  async createIssue(repo: ForgeRepo, req: CreateGithubIssueRequest): Promise<RestIssue> {
    const labelIds =
      req.labels.length > 0 ? await ensureGiteaLabelIds(this.client, repo, req.labels) : [];
    const raw = await this.client.json<GiteaIssue>(`${giteaRepoBase(repo)}/issues`, {
      method: "POST",
      body: {
        title: req.title,
        body: req.body,
        ...(labelIds.length > 0 ? { labels: labelIds } : {}),
      },
    });
    return giteaToRestIssue(raw, repo.baseUrl, repo.owner, repo.repo);
  }

  async commentOnIssue(
    repo: ForgeRepo,
    number: number,
    body: string,
  ): Promise<{ id: number; url: string }> {
    const res = await this.client.json<{ id: number; html_url?: string }>(
      `${giteaRepoBase(repo)}/issues/${number}/comments`,
      {
        method: "POST",
        body: { body: isCodedenComment(body) ? body : `${body}${MARKER_SUFFIX}` },
      },
    );
    return {
      id: res.id,
      url:
        res.html_url ||
        `${repo.baseUrl}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${number}#issuecomment-${res.id}`,
    };
  }

  labelIssue(repo: ForgeRepo, number: number, req: GithubLabelRequest): Promise<RestIssue> {
    return giteaLabelIssue(this.client, repo, number, req);
  }

  async closeIssue(
    repo: ForgeRepo,
    number: number,
    _reason: "completed" | "not_planned",
  ): Promise<RestIssue> {
    await this.client.json(`${giteaRepoBase(repo)}/issues/${number}`, {
      method: "PATCH",
      body: { state: "closed" },
    });
    return this.getIssue(repo, number);
  }

  // ---------------------------------------------------------------- Pull Requests

  async fetchPullRequests(
    projectId: string,
    repo: ForgeRepo,
    numbers: number[],
    sessionFor: (headBranch: string, number: number) => string | null,
  ): Promise<Array<{ pr: GithubPr; viewer: string | null }>> {
    const viewer = await this.viewerLogin();
    return giteaFetchPullRequests(
      this.client,
      this.associations,
      projectId,
      repo,
      numbers,
      viewer,
      sessionFor,
    );
  }

  listOpenPrsForBranch(
    repo: ForgeRepo,
    branch: string,
  ): Promise<Array<{ number: number; title: string; url: string }>> {
    return giteaListOpenPrsForBranch(this.client, repo, branch);
  }

  createPr(
    repo: ForgeRepo,
    input: { title: string; body: string; head: string; base: string; draft: boolean },
  ): Promise<{ number: number; url: string; title: string }> {
    return giteaCreatePr(this.client, repo, input);
  }

  updatePr(
    repo: ForgeRepo,
    number: number,
    input: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<void> {
    return giteaUpdatePr(this.client, repo, number, input);
  }

  getPrInfo(repo: ForgeRepo, number: number): Promise<PrInfo> {
    return giteaGetPrInfo(this.client, repo, number);
  }

  listPrFiles(repo: ForgeRepo, number: number): Promise<GithubPrDiffFile[]> {
    return giteaListPrFiles(this.client, repo, number);
  }

  mergePr(repo: ForgeRepo, number: number, req: MergePrRequest): Promise<MergePrResponse> {
    return giteaMergePr(this.client, repo, number, req);
  }

  updatePrBranch(repo: ForgeRepo, number: number, expectedHeadSha: string): Promise<void> {
    return giteaUpdatePrBranch(this.client, this.config.name, repo, number, expectedHeadSha);
  }

  // ---------------------------------------------------------------- Evidence & Factory

  commitEvidence(
    repo: ForgeRepo,
    folder: string,
    files: EvidenceFile[],
    message: string,
  ): Promise<{ commitSha: string; files: PublishedEvidence[] }> {
    return giteaCommitEvidence(this.client, repo, folder, files, message);
  }

  issueAuthor(repo: ForgeRepo, number: number): Promise<ForgeActor> {
    return giteaIssueAuthor(this.client, this.associations, repo, number);
  }

  async commenters(repo: ForgeRepo, number: number, opts: { pr: boolean }): Promise<ForgeActor[]> {
    const conversation = await this.listIssueComments(repo, number, { all: true });
    return giteaCommenters(this.client, this.associations, conversation, repo, number, opts);
  }

  checksForCommit(repo: ForgeRepo, sha: string): Promise<{ state: ChecksState; failed: string[] }> {
    return giteaChecksForCommit(this.client, repo, sha);
  }

  getBranchHead(repo: ForgeRepo, branch: string): Promise<string> {
    return giteaGetBranchHead(this.client, this.config.name, repo, branch);
  }

  mainShaAt(repo: ForgeRepo, branch: string, at: string): Promise<string | null> {
    return giteaMainShaAt(this.client, repo, branch, at);
  }

  compareCommits(repo: ForgeRepo, base: string, head: string): Promise<ForgeCompareResult> {
    return giteaCompareCommits(this.client, repo, base, head);
  }

  prDiffFilesAt(
    repo: ForgeRepo,
    number: number,
    _baseBranch: string,
    headSha: string,
  ): Promise<ForgeCompareResult> {
    return giteaPrDiffFilesAt(this.client, repo, number, headSha);
  }

  actionsAvailable(repo: ForgeRepo): Promise<boolean | null> {
    return giteaActionsAvailable(this.client, repo, this.deps.log);
  }

  branchCiPolicy(repo: ForgeRepo, branch: string): Promise<ForgeBranchCiPolicy> {
    return giteaBranchCiPolicy(this.client, repo, branch);
  }

  shareVision(repo: ForgeRepo, path: string, contents: string): Promise<GitHubPrRef | null> {
    return giteaShareVision(this.client, repo, path, contents);
  }

  revertMerge(
    repo: ForgeRepo,
    merge: { sha: string; prNumber: number; title: string },
  ): Promise<GitHubPrRef | null> {
    return giteaRevertMerge(this.client, repo, merge);
  }

  revertMatches(repo: ForgeRepo, revert: { headSha: string; mergeSha: string }): Promise<boolean> {
    return giteaRevertMatches(this.client, repo, revert);
  }

  listCiRuns(
    repo: ForgeRepo,
    opts?: { branch?: string; headSha?: string; status?: string; limit?: number },
  ): Promise<ForgeCiRun[]> {
    return giteaListCiRuns(this.client, repo, opts);
  }

  listCiJobs(repo: ForgeRepo, runId: number): Promise<ForgeCiJob[]> {
    return giteaListCiJobs(this.client, repo, runId);
  }

  getCiJobLogs(repo: ForgeRepo, jobId: number, opts?: { maxBytes?: number }): Promise<string> {
    return giteaGetCiJobLogs(this.client, repo, jobId, opts);
  }

  listCiArtifacts(repo: ForgeRepo, runId: number): Promise<ForgeCiArtifact[]> {
    return giteaListCiArtifacts(this.client, repo, runId);
  }

  downloadCiArtifact(
    repo: ForgeRepo,
    artifactId: number,
    opts?: { maxBytes?: number },
  ): Promise<Buffer> {
    return giteaDownloadCiArtifact(this.client, repo, artifactId, opts);
  }

  rerunCi(
    repo: ForgeRepo,
    runId: number,
    opts?: { jobId?: number; failedOnly?: boolean },
  ): Promise<void> {
    return giteaRerunCi(this.client, repo, runId, opts);
  }
}
