import {
  type ChecksState,
  type GithubAuthorAssociation,
  type GithubCheck,
  type GithubChecksSummary,
  type GithubPr,
  type GithubReview,
  githubPrId,
  type Mergeable,
  type ReviewDecision,
} from "@codeden/contracts";
import { isPullRequestUrl, type RestIssue } from "../github/diff";
import { closingIssueNumbers } from "../github/graphql";

export {
  combineGiteaPrFiles,
  type GiteaChangedFile,
  splitUnifiedDiff,
} from "./gitea-unified-diff";

/** Minimal Gitea user shape. */
export interface GiteaUser {
  login?: string;
  username?: string;
}

/** Minimal Gitea label shape. */
export interface GiteaLabel {
  id: number;
  name: string;
}

/** Minimal Gitea issue shape from `GET /repos/{owner}/{repo}/issues`. */
export interface GiteaIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  html_url?: string;
  url?: string;
  labels?: GiteaLabel[] | null;
  user?: GiteaUser | null;
  body?: string | null;
  comments?: number;
  created_at?: string | null;
  updated_at: string;
  closed_at?: string | null;
  pull_request?: { merged?: boolean; merged_at?: string | null } | null;
}

/** Minimal Gitea PR shape from `GET /repos/{owner}/{repo}/pulls/{index}`. */
export interface GiteaPullRequest {
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  closed_at?: string | null;
  created_at?: string | null;
  updated_at: string;
  mergeable?: boolean | null;
  user?: GiteaUser | null;
  head?: {
    ref?: string;
    sha?: string;
    label?: string;
    repo?: { full_name?: string; name?: string; owner?: GiteaUser | null } | null;
  } | null;
  base?: { ref?: string; sha?: string } | null;
  merge_base?: string | null;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  requested_reviewers?: GiteaUser[] | null;
  requested_reviewers_teams?: Array<{ name?: string }> | null;
}

/** Minimal Gitea review shape from `GET /repos/{owner}/{repo}/pulls/{index}/reviews`. */
export interface GiteaReview {
  id: number;
  user?: GiteaUser | null;
  state: string;
  body?: string | null;
  submitted_at?: string | null;
  html_url?: string | null;
  dismissed?: boolean;
}

/** Minimal Gitea commit status shape from `GET /repos/{owner}/{repo}/commits/{ref}/status`. */
export interface GiteaCombinedStatus {
  state?: string;
  statuses?: Array<{
    context?: string;
    status?: string;
    state?: string;
    target_url?: string | null;
    description?: string | null;
  }> | null;
}

/** Minimal Gitea PR commit shape from `GET /repos/{owner}/{repo}/pulls/{index}/commits`. */
export interface GiteaCommitItem {
  sha: string;
  commit?: { message?: string } | null;
}

export function giteaLogin(user: GiteaUser | null | undefined): string | null {
  return user?.login || user?.username || null;
}

/**
 * True when a Gitea PR's head branch belongs to `repo` itself (not a fork with a colliding
 * branch name).
 */
export function isSameRepoPrHead(
  head: GiteaPullRequest["head"],
  repo: { owner: string; repo: string },
): boolean {
  if (!head) return false;
  // Gitea sets `head.repo = null` when the source fork repository was deleted.
  if (head.repo === null) return false;
  const expectedFull = `${repo.owner}/${repo.repo}`.toLowerCase();
  if (head.repo?.full_name) {
    return head.repo.full_name.toLowerCase() === expectedFull;
  }
  if (head.repo?.owner && head.repo?.name) {
    const owner = giteaLogin(head.repo.owner);
    return (
      owner?.toLowerCase() === repo.owner.toLowerCase() &&
      head.repo.name.toLowerCase() === repo.repo.toLowerCase()
    );
  }
  if (head.label?.includes(":")) {
    const labelOwner = head.label.slice(0, head.label.indexOf(":"));
    return labelOwner.toLowerCase() === repo.owner.toLowerCase();
  }
  return true;
}

/**
 * Normalize a Gitea RFC3339 timestamp (which may carry a non-UTC offset like `-08:00` or
 * Go's zero time `0001-01-01T00:00:00Z`) into a canonical UTC ISO-8601 string (`...Z`),
 * or `null` when absent, zero, or unparseable.
 */
export function normalizeGiteaTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

/** Convert a Gitea issue into the `RestIssue` shape `diffIssue`/`toGithubIssue` expects. */
export function giteaToRestIssue(
  raw: GiteaIssue,
  baseUrl: string,
  owner: string,
  repo: string,
): RestIssue {
  const login = giteaLogin(raw.user);
  const htmlUrl =
    raw.html_url ||
    `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${raw.number}`;
  const updatedAt =
    normalizeGiteaTimestamp(raw.updated_at) ??
    normalizeGiteaTimestamp(raw.created_at) ??
    new Date().toISOString();
  return {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    html_url: htmlUrl,
    labels: (raw.labels ?? []).map((l) => ({ name: l.name })),
    user: login ? { login } : null,
    body: raw.body ?? null,
    comments: Math.max(0, raw.comments ?? 0),
    created_at: normalizeGiteaTimestamp(raw.created_at) ?? updatedAt,
    updated_at: updatedAt,
    closed_at: normalizeGiteaTimestamp(raw.closed_at),
    state_reason: null,
    ...(raw.pull_request || isPullRequestUrl(raw.html_url)
      ? { pull_request: raw.pull_request ?? {} }
      : {}),
  };
}

/** Map Gitea's collaborator permission (`admin`, `write`, `read`, `none`) to `GithubAuthorAssociation`. */
export function permissionToAssociation(
  permission: string | null | undefined,
): GithubAuthorAssociation {
  const p = permission?.toLowerCase();
  if (p === "admin" || p === "owner") return "owner";
  if (p === "write") return "collaborator";
  return "none";
}

/** Summarize Gitea's combined commit status into `GithubChecksSummary`. */
export function summarizeGiteaStatus(combined: GiteaCombinedStatus | null): GithubChecksSummary {
  const rawStatuses = combined?.statuses ?? [];
  // Keep the latest status per context name (Gitea lists newest first).
  const byContext = new Map<string, { state: string; url: string | null }>();
  for (const s of rawStatuses) {
    const name = s.context?.trim() || "status";
    if (byContext.has(name)) continue;
    const rawState = (s.status ?? s.state ?? "pending").toLowerCase();
    byContext.set(name, { state: rawState, url: s.target_url || null });
  }

  const checks: GithubCheck[] = [];
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const [name, info] of byContext) {
    if (info.state === "pending" || info.state === "") {
      pending++;
      checks.push({ name, status: "pending", conclusion: null, url: info.url });
    } else if (info.state === "success") {
      passed++;
      checks.push({ name, status: "completed", conclusion: "success", url: info.url });
    } else {
      failed++;
      checks.push({ name, status: "completed", conclusion: info.state, url: info.url });
    }
  }

  // Gitea (like GitHub's REST combined-status endpoint) returns `{ state: "pending", statuses: [] }`
  // when no CI has reported on a commit; with zero statuses the combined state must be `"none"`.
  let state: ChecksState = "none";
  if (checks.length > 0) {
    if (failed > 0) state = "failure";
    else if (pending > 0) state = "pending";
    else state = "success";
  }

  return { state, total: checks.length, passed, failed, pending, checks };
}

/** Map a Gitea review state string to CodeDen's `GithubReview["state"]`. */
export function mapGiteaReviewState(
  rawState: string,
  dismissed?: boolean,
): GithubReview["state"] | "request_review" {
  if (dismissed) return "dismissed";
  switch (rawState.toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "REQUEST_CHANGES":
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "COMMENT":
    case "COMMENTED":
      return "commented";
    case "PENDING":
      return "pending";
    case "REQUEST_REVIEW":
      return "request_review";
    default:
      return "commented";
  }
}

/** Derive an aggregate `ReviewDecision` from ordered reviews (oldest first). */
export function computeReviewDecision(reviews: readonly GithubReview[]): ReviewDecision {
  const latestByAuthor = new Map<string, GithubReview["state"]>();
  for (const r of reviews) {
    if (!r.author) continue;
    if (r.state === "approved" || r.state === "changes_requested" || r.state === "dismissed") {
      latestByAuthor.set(r.author.toLowerCase(), r.state);
    }
  }
  let approved = false;
  for (const state of latestByAuthor.values()) {
    if (state === "changes_requested") return "changes_requested";
    if (state === "approved") approved = true;
  }
  return approved ? "approved" : "none";
}

/** Assemble a `GithubPr` projection entity from Gitea REST responses. */
export function toGiteaPr(opts: {
  projectId: string;
  pr: GiteaPullRequest;
  reviews: GiteaReview[];
  associations: Map<string, GithubAuthorAssociation>;
  commits: GiteaCommitItem[];
  status: GiteaCombinedStatus | null;
  sessionId: string | null;
  headCrossRepository?: boolean;
}): GithubPr {
  const { projectId, pr, commits, status, sessionId, associations } = opts;
  const isDraft = Boolean(pr.draft || /^wip[:\s]/i.test(pr.title));
  const state: GithubPr["state"] = pr.merged
    ? "merged"
    : pr.state === "closed"
      ? "closed"
      : isDraft
        ? "draft"
        : "open";

  const requested = new Map<string, string>();
  for (const u of pr.requested_reviewers ?? []) {
    const login = giteaLogin(u);
    if (login) requested.set(login.toLowerCase(), login);
  }
  for (const t of pr.requested_reviewers_teams ?? []) {
    if (t.name) requested.set(`team:${t.name.toLowerCase()}`, t.name);
  }

  const hasExplicitRequested =
    Array.isArray(pr.requested_reviewers) || Array.isArray(pr.requested_reviewers_teams);
  const mappedReviews: GithubReview[] = [];
  for (const r of opts.reviews) {
    const author = giteaLogin(r.user);
    const mapped = mapGiteaReviewState(r.state, r.dismissed);
    if (mapped === "request_review") {
      if (!hasExplicitRequested && author) requested.set(author.toLowerCase(), author);
      continue;
    }
    if (!hasExplicitRequested && author && mapped !== "pending") {
      requested.delete(author.toLowerCase());
    }
    mappedReviews.push({
      id: String(r.id),
      author,
      authorAssociation: author ? (associations.get(author.toLowerCase()) ?? "none") : "none",
      state: mapped,
      body: r.body ?? "",
      submittedAt: normalizeGiteaTimestamp(r.submitted_at),
      url: r.html_url ?? null,
    });
  }

  const mergeable: Mergeable =
    pr.mergeable === true ? "mergeable" : pr.mergeable === false ? "conflicting" : "unknown";

  return {
    id: githubPrId(projectId, pr.number),
    projectId,
    number: pr.number,
    title: pr.title,
    state,
    url: pr.html_url,
    author: giteaLogin(pr.user),
    headBranch: pr.head?.ref ?? "",
    ...(opts.headCrossRepository ? { headCrossRepository: true } : {}),
    baseBranch: pr.base?.ref ?? "",
    headSha: pr.head?.sha ?? null,
    checks: summarizeGiteaStatus(status),
    reviewDecision: computeReviewDecision(mappedReviews),
    reviews: mappedReviews.slice(-20),
    mergeable,
    linkedIssues: closingIssueNumbers(pr.body ?? "").sort((a, b) => a - b),
    requestedReviewers: [...requested.values()].sort(),
    commits: commits.slice(-50).map((c) => ({
      sha: c.sha,
      message: (c.commit?.message ?? "").split(/\r?\n/)[0] ?? "",
    })),
    sessionId,
    createdAt: normalizeGiteaTimestamp(pr.created_at),
    updatedAt:
      normalizeGiteaTimestamp(pr.updated_at) ??
      normalizeGiteaTimestamp(pr.created_at) ??
      new Date().toISOString(),
    mergedAt: normalizeGiteaTimestamp(pr.merged_at),
    closedAt: normalizeGiteaTimestamp(pr.closed_at),
  };
}
