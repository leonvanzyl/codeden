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
  GithubAuthorAssociation,
  GithubLabelRequest,
  GithubPr,
  GithubPrDiffFile,
  MergePrRequest,
  MergePrResponse,
} from "@codeden/contracts";
import type { ConditionalResult } from "../github/client";
import type { RestIssue } from "../github/diff";
import type { EvidenceFile, PublishedEvidence } from "../github/evidence";
import type { PrInfo } from "../github/pr-files";

/** A normalized comment read from an issue or PR conversation. */
export interface ForgeRawComment {
  id: number;
  author: string | null;
  authorAssociation: GithubAuthorAssociation;
  body: string;
  createdAt: string;
  url: string;
}

/** A changed file in a commit comparison (`compareCommits`). */
export interface ForgeCompareFile {
  path: string;
  previousPath?: string;
  status: string;
  patch: string | null;
  sha: string | null;
}

/** Result of comparing `base...head` on a forge. */
export interface ForgeCompareResult {
  aheadBy: number;
  behindBy: number;
  files: ForgeCompareFile[];
  /** True when the forge returned the complete file list (not truncated at its API limit). */
  complete: boolean;
}

/** Branch CI policy: a conclusive verdict, or active workflow YAML sources to evaluate. */
export type ForgeBranchCiPolicy = "required" | "configured" | "unknown" | "absent" | string[];

/** Who opened an issue or wrote a comment/review. */
export interface ForgeActor {
  login: string | null;
  association: GithubAuthorAssociation;
}

/**
 * Unified adapter interface for a repository forge provider (GitHub or Gitea, §9).
 * All issues, PRs, reviews, checks, evidence, and factory operations go through this seam.
 */
export interface ForgeAdapter {
  readonly config: ForgeProviderConfig;

  /** Check connectivity and authenticated user login. */
  connection(): Promise<ForgeConnection>;
  /** Resolve an auth token for git credential brokering or authenticated requests. */
  token(): Promise<{ value: string; source: ForgeTokenSource } | null>;
  /** Invalidate any cached token or viewer login (e.g. after updating token in Settings). */
  invalidate(): void;
  /** Authenticated login for this provider, or null when disconnected. */
  viewerLogin(): Promise<string | null>;

  // ---- Issues ----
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
  ): Promise<ConditionalResult<RestIssue[]>>;
  getIssue(repo: ForgeRepo, number: number): Promise<RestIssue>;
  listIssueComments(
    repo: ForgeRepo,
    number: number,
    opts?: { since?: string; all?: boolean },
  ): Promise<ForgeRawComment[]>;
  createIssue(repo: ForgeRepo, req: CreateGithubIssueRequest): Promise<RestIssue>;
  commentOnIssue(
    repo: ForgeRepo,
    number: number,
    body: string,
  ): Promise<{ id: number; url: string }>;
  labelIssue(repo: ForgeRepo, number: number, req: GithubLabelRequest): Promise<RestIssue>;
  closeIssue(
    repo: ForgeRepo,
    number: number,
    reason: "completed" | "not_planned",
  ): Promise<RestIssue>;

  // ---- Pull Requests ----
  fetchPullRequests(
    projectId: string,
    repo: ForgeRepo,
    numbers: number[],
    sessionFor: (headBranch: string, number: number) => string | null,
  ): Promise<Array<{ pr: GithubPr; viewer: string | null }>>;
  listOpenPrsForBranch(
    repo: ForgeRepo,
    branch: string,
  ): Promise<Array<{ number: number; title: string; url: string }>>;
  createPr(
    repo: ForgeRepo,
    input: { title: string; body: string; head: string; base: string; draft: boolean },
  ): Promise<{ number: number; url: string; title: string }>;
  updatePr(
    repo: ForgeRepo,
    number: number,
    input: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<void>;
  getPrInfo(repo: ForgeRepo, number: number): Promise<PrInfo>;
  listPrFiles(repo: ForgeRepo, number: number): Promise<GithubPrDiffFile[]>;
  mergePr(repo: ForgeRepo, number: number, req: MergePrRequest): Promise<MergePrResponse>;
  updatePrBranch(repo: ForgeRepo, number: number, expectedHeadSha: string): Promise<void>;

  // ---- Evidence ----
  commitEvidence(
    repo: ForgeRepo,
    folder: string,
    files: EvidenceFile[],
    message: string,
  ): Promise<{ commitSha: string; files: PublishedEvidence[] }>;

  // ---- Factory ----
  issueAuthor(repo: ForgeRepo, number: number): Promise<ForgeActor>;
  commenters(repo: ForgeRepo, number: number, opts: { pr: boolean }): Promise<ForgeActor[]>;
  checksForCommit(repo: ForgeRepo, sha: string): Promise<{ state: ChecksState; failed: string[] }>;
  getBranchHead(repo: ForgeRepo, branch: string): Promise<string>;
  mainShaAt(repo: ForgeRepo, branch: string, at: string): Promise<string | null>;
  compareCommits(repo: ForgeRepo, base: string, head: string): Promise<ForgeCompareResult>;
  /** Diff files + patches pinned to a specific PR head commit (`headSha`), failing closed on races. */
  prDiffFilesAt(
    repo: ForgeRepo,
    number: number,
    baseBranch: string,
    headSha: string,
  ): Promise<ForgeCompareResult>;
  actionsAvailable(repo: ForgeRepo): Promise<boolean | null>;
  /** Read branch protection status-check rules and active CI workflow YAML sources for `branch`. */
  branchCiPolicy(repo: ForgeRepo, branch: string): Promise<ForgeBranchCiPolicy>;
  shareVision(repo: ForgeRepo, path: string, contents: string): Promise<GitHubPrRef | null>;
  revertMerge(
    repo: ForgeRepo,
    merge: { sha: string; prNumber: number; title: string },
  ): Promise<GitHubPrRef | null>;
  revertMatches(repo: ForgeRepo, revert: { headSha: string; mergeSha: string }): Promise<boolean>;

  // ---- CI Actions (runs, jobs/steps, logs, artifacts, reruns) ----
  listCiRuns(
    repo: ForgeRepo,
    opts?: { branch?: string; headSha?: string; status?: string; limit?: number },
  ): Promise<ForgeCiRun[]>;
  listCiJobs(repo: ForgeRepo, runId: number): Promise<ForgeCiJob[]>;
  getCiJobLogs(repo: ForgeRepo, jobId: number, opts?: { maxBytes?: number }): Promise<string>;
  listCiArtifacts(repo: ForgeRepo, runId: number): Promise<ForgeCiArtifact[]>;
  downloadCiArtifact(
    repo: ForgeRepo,
    artifactId: number,
    opts?: { maxBytes?: number },
  ): Promise<Buffer>;
  rerunCi(
    repo: ForgeRepo,
    runId: number,
    opts?: { jobId?: number; failedOnly?: boolean },
  ): Promise<void>;
}

/** The `## Test results` section of an automatic revert PR: its own CI run is the evidence. */
export function revertTestResults(branch: string, prNumber: number): string {
  return `## Test results\n\nCI on this pull request is the evidence: the revert restores \`${branch}\` to its state before #${prNumber}, which CI passed then. The factory merges it only once that CI run is green.`;
}
