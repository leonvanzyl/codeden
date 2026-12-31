import {
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITHUB_PROVIDER_ID,
  type EventOf,
  type ForgeRepo,
  type GitHubRepo,
  type GithubEventType,
  type GithubIssue,
  type GithubPr,
  type Project,
  projectForge,
  sameForgeBaseUrl,
} from "@codeden/contracts";
import { eq } from "drizzle-orm";
import {
  factoryRequests,
  githubIssues,
  githubPrs,
  githubSyncState,
  localChanges,
  localCheckRuns,
  localComments,
} from "../../db/schema";
import type { Tx } from "../../events/projection-db";
import { isPullRequestUrl } from "./diff";
import { issueToRow, prToRow } from "./rows";

/** A persisted GitHub domain event. */
export type GithubEvent = EventOf<GithubEventType>;

/** True for the GitHub domain events (`github.synced`, `issue.*`, `pr.*`, `review.*`). */
export function isGithubEvent(e: { type: string }): e is GithubEvent {
  return (
    e.type === "github.synced" ||
    e.type.startsWith("issue.") ||
    e.type.startsWith("pr.") ||
    e.type === "review.submitted"
  );
}

function upsertIssue(tx: Tx, issue: GithubIssue, ts: string): void {
  if (isPullRequestUrl(issue.url)) return;
  const row = issueToRow(issue, ts);
  tx.insert(githubIssues)
    .values(row)
    .onConflictDoUpdate({ target: [githubIssues.projectId, githubIssues.number], set: row })
    .run();
}

function upsertPr(tx: Tx, pr: GithubPr, ts: string): void {
  const row = prToRow(pr, ts);
  tx.insert(githubPrs)
    .values(row)
    .onConflictDoUpdate({ target: [githubPrs.projectId, githubPrs.number], set: row })
    .run();
}

/**
 * True when a `project.updated` points an existing project at another repository or forge
 * provider, or makes a local project a forge-backed one.
 */
export function githubRepoChanged(
  before: { github: GitHubRepo | null; forge?: ForgeRepo | null } | undefined,
  next: Project,
): boolean {
  const nextForge = projectForge(next);
  if (!before || !nextForge) return false;
  const prevForge: ForgeRepo | null =
    before.forge ??
    (before.github
      ? {
          providerId: DEFAULT_GITHUB_PROVIDER_ID,
          providerType: "github",
          baseUrl: DEFAULT_GITHUB_BASE_URL,
          owner: before.github.owner,
          repo: before.github.repo,
          remoteUrl: before.github.remoteUrl,
          defaultBranch: before.github.defaultBranch,
          manual: false,
        }
      : null);
  if (!prevForge) return true;
  return (
    prevForge.providerId !== nextForge.providerId ||
    !sameForgeBaseUrl(prevForge.baseUrl, nextForge.baseUrl) ||
    prevForge.owner.toLowerCase() !== nextForge.owner.toLowerCase() ||
    prevForge.repo.toLowerCase() !== nextForge.repo.toLowerCase()
  );
}

/**
 * Forget a project's synced issues and PRs, what its issues were filed for and its sync cursors, so
 * the next sync imports its (new) repository from scratch, silently. Called inside the
 * `project.updated` append when `githubRepoChanged`, so a replay of the log does the same.
 */
export function resetGithubProjection(tx: Tx, projectId: string): void {
  tx.delete(githubIssues).where(eq(githubIssues.projectId, projectId)).run();
  tx.delete(githubPrs).where(eq(githubPrs.projectId, projectId)).run();
  tx.delete(factoryRequests).where(eq(factoryRequests.projectId, projectId)).run();
  tx.delete(githubSyncState).where(eq(githubSyncState.projectId, projectId)).run();
  // Local work moved to the repository before the project became its (`local-work/move.ts`).
  tx.delete(localChanges).where(eq(localChanges.projectId, projectId)).run();
  tx.delete(localComments).where(eq(localComments.projectId, projectId)).run();
  tx.delete(localCheckRuns).where(eq(localCheckRuns.projectId, projectId)).run();
}

/**
 * Project a GitHub domain event into `github_issues` / `github_prs`, inside the append
 * transaction. Every event carries the full row, so replaying the log rebuilds both tables.
 */
export function applyGithubProjection(tx: Tx, e: GithubEvent): void {
  switch (e.type) {
    case "github.synced":
      for (const issue of e.payload.issues) upsertIssue(tx, issue, e.ts);
      for (const pr of e.payload.prs) upsertPr(tx, pr, e.ts);
      return;
    case "issue.opened":
    case "issue.labeled":
    case "issue.updated":
    case "issue.commented":
      upsertIssue(tx, e.payload.issue, e.ts);
      return;
    default:
      upsertPr(tx, e.payload.pr, e.ts);
  }
}
