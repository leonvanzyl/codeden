import type {
  GitHubPrRef,
  GitHubRepo,
  GithubPr,
  RawEventEnvelope,
  Session,
} from "@codeden/contracts";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { type RunnerDeps, runnerErrorCode, runnerForSession } from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import type { GithubClient } from "./client";
import { commentOnIssue } from "./issues";
import type { GithubStore } from "./store";

export interface FollowUpDeps extends RunnerDeps {
  client: GithubClient;
  data: GithubStore;
  repo: SessionRepo;
  inbox: InboxService;
  /** The GitHub coordinates of a project, or null for local projects. */
  repoOf: (projectId: string) => GitHubRepo | null;
  log?: (message: string) => void;
}

/** Statuses where no turn is in flight, so a merged session can be closed. */
const SETTLED = new Set(["idle", "interrupted", "created", "queued"]);

const refOf = (pr: GithubPr): GitHubPrRef => ({
  number: pr.number,
  url: pr.url,
  state: pr.state,
  title: pr.title,
});

/**
 * The PR a session shows (`session.pr`) after an event for `pr`, when it may have several. The one
 * it shows stays while it is open; then another open one takes over, and with none left, the
 * merged one it ended with. `others`: its other open PRs, newest first.
 */
function sessionPr(shown: GitHubPrRef | null, pr: GithubPr, others: GithubPr[]): GitHubPrRef {
  const kept = shown && shown.number !== pr.number ? shown : null;
  if (kept && others.some((o) => o.number === kept.number)) return kept;
  if (pr.state === "open" || pr.state === "draft") return refOf(pr);
  if (others[0]) return refOf(others[0]);
  return kept && pr.state === "closed" ? kept : refOf(pr);
}

/**
 * Keeps sessions in step with their PRs (§9): every `pr.*` event updates the session's PR link,
 * and `pr.merged` marks the session done once none of its PRs is open (stopping its idle provider
 * process) and comments on the linked issues. Runs after commit, never inside the store's
 * notification.
 */
export class PrFollowUp {
  constructor(private readonly deps: FollowUpDeps) {}

  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.type.startsWith("pr.")) continue;
      const { pr } = e.payload as { pr: GithubPr };
      if (!pr.sessionId) continue;
      setImmediate(() => {
        this.handle(e.type, pr).catch((error: unknown) =>
          this.deps.log?.(`github follow-up for PR #${pr.number}: ${errorMessage(error)}`),
        );
      });
    }
  }

  /** Exposed for tests: apply one PR event to its session. */
  async handle(type: string, pr: GithubPr): Promise<void> {
    const sessionId = pr.sessionId;
    const found = sessionId ? this.deps.repo.find(sessionId) : undefined;
    if (!found) return;
    const others = this.deps.data
      .openPrsOf(pr.projectId, found.session.id)
      .filter((p) => p.number !== pr.number);
    const relink = (s: Session): Session => {
      const ref = sessionPr(s.pr, pr, others);
      const same =
        s.pr?.number === ref.number && s.pr.state === ref.state && s.pr.title === ref.title;
      return same ? s : { ...s, pr: ref };
    };
    if (type !== "pr.merged") {
      this.deps.repo.update(found.session.id, relink);
      return;
    }
    const session = found.session;
    // The session's work isn't over while another of its PRs is open.
    const last = others.length === 0;
    const closeIt = last && SETTLED.has(session.status);
    if (closeIt) await this.stopProcess(session.id);
    const updated = this.deps.repo.update(session.id, (s) => {
      // The provider exit we just caused may already have marked it `stopped`; merged wins.
      if (closeIt && s.status !== "failed" && s.status !== "completed") {
        return { ...relink(s), status: "completed", endedAt: new Date().toISOString() };
      }
      return relink(s);
    });
    if (closeIt) this.deps.inbox.dismissRequestsForSession(session.id, "pull request merged");
    await this.linkBack(updated, pr, last);
  }

  private async stopProcess(sessionId: string): Promise<void> {
    try {
      await runnerForSession(this.deps, sessionId).request(
        { name: "session.stop", sessionId },
        15_000,
      );
    } catch (error) {
      const code = runnerErrorCode(error);
      if (code !== "unknown_session" && code !== "runner_unavailable") {
        this.deps.log?.(`github follow-up: stopping ${sessionId}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Comment on each linked issue that the merged PR resolved it. The session's own issue counts
   * once its `last` open PR merged; before that, only the issues the PR itself names.
   */
  private async linkBack(session: Session, pr: GithubPr, last: boolean): Promise<void> {
    const repo = this.deps.repoOf(pr.projectId);
    if (!repo) return;
    const issues = new Set(pr.linkedIssues);
    if (session.issue && last) issues.add(session.issue.number);
    const label = session.title ? `${session.title} (\`${session.id}\`)` : `\`${session.id}\``;
    for (const number of issues) {
      await commentOnIssue(
        { client: this.deps.client },
        repo,
        number,
        `Resolved by #${pr.number}, merged${pr.mergedAt ? ` at ${pr.mergedAt}` : ""}.\n\n<sub>CodeDen session ${label}</sub>`,
      );
    }
  }
}
