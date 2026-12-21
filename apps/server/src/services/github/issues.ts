import {
  type CreateGithubIssueRequest,
  type ForgeRepo,
  type GitHubRepo,
  GithubIssue,
  type GithubIssueComment,
  type GithubIssueDetails,
  type GithubLabelRequest,
  type GithubNewComment,
  type NewEvent,
  type TriageIssueRequest,
  type TriageIssueResult,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { ForgeAdapter } from "../forge/types";
import type { GithubClient } from "./client";
import { diffIssue, isPullRequestIssue, type RestIssue, toGithubIssue } from "./diff";
import type { GithubStore } from "./store";

export interface IssueDeps {
  adapter: ForgeAdapter;
  store: GithubStore;
  events: EventStore;
  log?: (message: string) => void;
}

/** Longest issue or comment body kept (characters). */
export const BODY_LIMIT = 20_000;
const MAX_NEW_COMMENTS = 10;

/** Project a REST issue we just read or changed (appends `issue.*` when it differs). */
async function project(
  deps: IssueDeps,
  projectId: string,
  repo: ForgeRepo,
  raw: RestIssue,
): Promise<GithubIssue> {
  const next = GithubIssue.parse(toGithubIssue(projectId, raw));
  // PRs share the issue number space and `/issues/{n}` endpoint on GitHub and Gitea:
  // reading or labeling a PR must never project it into `github_issues` or emit `issue.*`.
  if (isPullRequestIssue(raw)) return next;
  const events = diffIssue(deps.store.issue(projectId, raw.number), next);
  // The stored row moves forward here, so its new comments are read now or never.
  await fillNewComments(deps, repo, events);
  const fresh = unapplied(deps.store, events);
  if (fresh.length > 0) deps.events.append(fresh);
  return deps.store.issue(projectId, raw.number) ?? next;
}

/**
 * The issue events not yet applied: the sync and a read or write of the same issue can both
 * diff it against the same stored row while they await the forge, and only the first to append
 * may report the change. Call right before appending, with no await in between.
 */
export function unapplied(store: Pick<GithubStore, "issue">, events: NewEvent[]): NewEvent[] {
  return events.filter((e) => {
    const issue = (e.payload as { issue?: GithubIssue }).issue;
    if (!e.type.startsWith("issue.") || !issue) return true;
    const stored = store.issue(issue.projectId, issue.number);
    if (!stored || stored.updatedAt < issue.updatedAt) return true;
    // Forge `updated_at` is in whole seconds: a change in the same second as the stored row
    // keeps its time, so an equal time with different content is still new.
    return stored.updatedAt === issue.updatedAt && diffIssue(stored, issue).length > 0;
  });
}

/**
 * Read the new comments of each `issue.commented`: those since the stored row, which every
 * path that stores an issue reports this way. Call before appending `events`. When none can
 * be read (an error, or the forge not listing them yet) the event becomes an `issue.updated` of
 * the comment count, so no `issue.commented` is ever empty.
 */
export async function fillNewComments(
  deps: Pick<IssueDeps, "adapter" | "store"> & { log?: (message: string) => void },
  repo: ForgeRepo,
  events: NewEvent[],
): Promise<void> {
  for (const [index, e] of events.entries()) {
    if (e.type !== "issue.commented") continue;
    const payload = e.payload as { issue: GithubIssue; comments: GithubNewComment[] };
    const prev = deps.store.issue(payload.issue.projectId, payload.issue.number);
    const added = Math.max(1, payload.issue.comments - (prev?.comments ?? 0));
    try {
      const listed = await deps.adapter.listIssueComments(repo, payload.issue.number, {
        ...(prev ? { since: prev.updatedAt } : {}),
      });
      payload.comments = listed.slice(-Math.min(added, MAX_NEW_COMMENTS)).map((c) => {
        const raw = c.body ?? "";
        const body = withoutMarker(raw);
        return {
          id: c.id,
          author: c.author,
          body: body.length > BODY_LIMIT ? body.slice(0, BODY_LIMIT) : body,
          createdAt: c.createdAt,
          url: c.url,
          fromCodeden: isCodedenComment(raw),
        };
      });
    } catch (error) {
      deps.log?.(`forge sync: comments of #${payload.issue.number}: ${errorMessage(error)}`);
    }
    if (payload.comments.length === 0) {
      events[index] = {
        type: "issue.updated",
        sessionId: e.sessionId,
        payload: { issue: payload.issue, changes: ["comments"] },
      };
    }
  }
}

/** An issue fresh from the forge with its latest comments. */
export async function getIssueDetails(
  deps: IssueDeps,
  projectId: string,
  repo: ForgeRepo,
  number: number,
): Promise<GithubIssueDetails> {
  const raw = await deps.adapter.getIssue(repo, number);
  const issue = await project(deps, projectId, repo, raw);
  const comments = (await deps.adapter.listIssueComments(repo, number)).slice(-20);
  const recentComments: GithubIssueComment[] = comments.map((c) => ({
    id: c.id,
    author: c.author,
    body: withoutMarker(c.body),
    createdAt: c.createdAt,
    url: c.url,
  }));
  return { ...issue, recentComments };
}

export async function createIssue(
  deps: IssueDeps,
  projectId: string,
  repo: ForgeRepo,
  req: CreateGithubIssueRequest,
): Promise<GithubIssue> {
  const raw = await deps.adapter.createIssue(repo, req);
  return project(deps, projectId, repo, raw);
}

/** Comment on an issue or a PR conversation (PRs are issues for comments). */
/**
 * Hidden marker on every comment CodeDen posts, so the sync can tell them apart from people's
 * comments (they are written with the user's own token) and never triggers on its own words.
 */
export const CODEDEN_COMMENT_MARKER = "<!-- codeden -->";
const MARKER_SUFFIX = `\n\n${CODEDEN_COMMENT_MARKER}`;

/**
 * Hidden marker appended to issues filed via MCP by an `agent` session (as opposed to `pm` or a
 * human). Because MCP writes with the user's own token, factory intake checks this marker so
 * agent-filed issues always enter as untrusted and never auto-queue work without human/PM review.
 */
export const CODEDEN_AGENT_ISSUE_MARKER = "<!-- codeden:agent-issue -->";

/** True when an issue body carries the agent-filed marker. */
export function isAgentCreatedIssue(body: string | null | undefined): boolean {
  return Boolean(body?.includes(CODEDEN_AGENT_ISSUE_MARKER));
}

/** Append the agent-filed marker to an issue body unless already present. */
export function markAgentCreatedIssueBody(body: string): string {
  if (isAgentCreatedIssue(body)) return body;
  return body.trim().length > 0
    ? `${body}\n\n${CODEDEN_AGENT_ISSUE_MARKER}`
    : CODEDEN_AGENT_ISSUE_MARKER;
}

/** True when a comment body was posted by CodeDen. */
export function isCodedenComment(body: string): boolean {
  return body.includes(CODEDEN_COMMENT_MARKER) || body.includes("<!-- codeden:");
}

/** A comment body without CodeDen's hidden marker (for briefs and the UI). */
export function withoutMarker(body: string): string {
  return body.replace(MARKER_SUFFIX, "").replace(CODEDEN_COMMENT_MARKER, "");
}

export async function commentOnIssue(
  deps: { client: GithubClient },
  repo: GitHubRepo,
  number: number,
  body: string,
): Promise<{ id: number; url: string }> {
  return deps.client.run(async (octokit) => {
    const res = await octokit.rest.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: number,
      body: isCodedenComment(body) ? body : `${body}${MARKER_SUFFIX}`,
    });
    return { id: res.data.id, url: res.data.html_url };
  });
}

export async function labelIssue(
  deps: IssueDeps,
  projectId: string,
  repo: ForgeRepo,
  number: number,
  req: GithubLabelRequest,
): Promise<GithubIssue> {
  const raw = await deps.adapter.labelIssue(repo, number, req);
  return project(deps, projectId, repo, raw);
}

/** Apply a triage decision (§10): labels, comment, and optionally close. */
export async function triageIssue(
  deps: IssueDeps,
  projectId: string,
  repo: ForgeRepo,
  number: number,
  req: TriageIssueRequest,
): Promise<TriageIssueResult> {
  if (req.labels.length > 0 || req.removeLabels.length > 0) {
    await labelIssue(deps, projectId, repo, number, { add: req.labels, remove: req.removeLabels });
  }
  const comment = req.comment ? await deps.adapter.commentOnIssue(repo, number, req.comment) : null;
  if (req.close) {
    await deps.adapter.closeIssue(
      repo,
      number,
      req.decision === "ready" ? "completed" : "not_planned",
    );
  }
  const issue = await project(deps, projectId, repo, await deps.adapter.getIssue(repo, number));
  return {
    issue,
    decision: req.decision,
    commentUrl: comment?.url ?? null,
    closed: issue.state === "closed",
  };
}
