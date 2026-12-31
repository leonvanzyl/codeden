import {
  type CreateGithubIssueRequest,
  DEFAULT_GITHUB_PROVIDER_ID,
  defaultSettings,
  type ForgeCiArtifact,
  type ForgeCiJob,
  type ForgeCiRun,
  type ForgeConnection,
  type ForgeProviderConfig,
  type ForgeRepo,
  type GithubConnection,
  type GithubIssue,
  type GithubIssueDetails,
  type GithubIssuesResponse,
  type GithubLabelRequest,
  type GithubPr,
  type GithubPrDetails,
  type GithubPrDiff,
  type GithubPrsResponse,
  isLocalWorkUrl,
  type MergePrRequest,
  type MergePrResponse,
  PrMergeState,
  type Project,
  parseGithubPrId,
  projectForge,
  type RawEventEnvelope,
  type Session,
  type SessionGithubResponse,
  type SetIssueStateRequest,
  type Settings,
  type TriageIssueRequest,
  type TriageIssueResult,
} from "@codeden/contracts";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { ArtifactService } from "../artifacts";
import { badRequest, conflict, errorMessage } from "../errors";
import type { Exec } from "../exec";
import { GithubForgeAdapter } from "../forge/github-adapter";
import { ForgeRegistry } from "../forge/registry";
import type { ForgeAdapter } from "../forge/types";
import type { GitBroker } from "../git-broker";
import type { InboxService } from "../inbox-service";
import type { CommentBy } from "../local-work/items";
import type { LocalWork } from "../local-work/service";
import type { ProjectService } from "../projects/project-service";
import type { RunnerDeps } from "../runner-port";
import type { SecretStore } from "../secrets";
import type { SessionRepo } from "../sessions/repo";
import { remoteWorkspaceFs } from "../workspace-fs/workspace-fs";
import { type AttachEvidenceInput, type AttachEvidenceResult, attachEvidence } from "./attach";
import { GithubAuth } from "./auth";
import { GithubClient } from "./client";
import { PrFollowUp } from "./follow-up";
import { fetchPullRequests } from "./graphql";
import * as issues from "./issues";
import { forgePrFilesCache, type PrFilesCache, withoutPatch } from "./pr-files";
import {
  type CreatePullRequestInput,
  type CreatePullRequestResult,
  createPullRequest,
  recordFetchedPr,
  recordPr,
  refreshPr,
} from "./pull-requests";
import { PrReviewInbox } from "./review-inbox";
import { GithubStore, type IssueStateFilter } from "./store";
import { GithubSync } from "./sync";
import { resolveClosedTriage, syncedIssues, triagedIssues } from "./triage-inbox";

export interface GithubServiceDeps extends RunnerDeps {
  db: Db;
  store: EventStore;
  projects: ProjectService;
  repo: SessionRepo;
  artifacts: ArtifactService;
  inbox: InboxService;
  exec: Exec;
  secrets: SecretStore;
  /** Settings reader/writer for user-configured repo providers (`Settings.repoProviders`). */
  getSettings?: () => Settings;
  patchSettings?: (patch: { repoProviders: ForgeProviderConfig[] }) => Settings;
  /** User home directory (used for locating `tea` CLI config on Gitea). */
  userHome?: string;
  /** Answers for projects whose work is kept on this computer (§9, Local projects). */
  local?: LocalWork;
  /** CodeDen's data directory: its credential files are never attached as evidence (§15). */
  home?: string;
  /** Brokers push credentials for runners that don't share this disk (§9.2). */
  git?: GitBroker;
  /** `fetch` for GitHub Octokit and Gitea REST (tests point them at a fake forge). */
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Poll intervals (ms): idle (default 60 s) and while a session PR is open (default 15 s). */
  idleIntervalMs?: number;
  activeIntervalMs?: number;
  log?: (message: string) => void;
}

/**
 * Issues and pull requests for CodeDen (§9): connection state, forge sync (built-in GitHub and
 * user-configured Gitea providers), and the operations agents, PMs and the UI share. A project
 * whose work is kept on this computer gets the same answers from `LocalWork`. Every method that
 * needs one or the other takes a project id and fails with `409 not_a_github_project` for a
 * folder without a forge or local work, and with `409 github_not_connected` for a forge project
 * without a token; list reads never fail for those reasons (they return the projection and state).
 */
export class GithubService {
  readonly auth: GithubAuth;
  readonly client: GithubClient;
  readonly forges: ForgeRegistry;
  readonly data: GithubStore;
  readonly sync: GithubSync;
  private readonly githubAdapter: GithubForgeAdapter;
  private readonly followUp: PrFollowUp;
  private readonly reviewInbox: PrReviewInbox;
  private readonly prFiles: PrFilesCache;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly deps: GithubServiceDeps) {
    this.auth = new GithubAuth({ exec: deps.exec, secrets: deps.secrets });
    this.client = new GithubClient({ auth: this.auth, fetch: deps.fetch, baseUrl: deps.baseUrl });
    this.githubAdapter = new GithubForgeAdapter({
      auth: this.auth,
      client: this.client,
      secrets: deps.secrets,
      log: deps.log,
    });
    let fallbackSettings = defaultSettings();
    this.forges = new ForgeRegistry({
      github: this.githubAdapter,
      secrets: deps.secrets,
      getSettings: deps.getSettings ?? (() => fallbackSettings),
      patchSettings:
        deps.patchSettings ??
        ((patch) => {
          fallbackSettings = { ...fallbackSettings, ...patch };
          return fallbackSettings;
        }),
      projects: () => deps.projects.list({ includeArchived: true }),
      fetch: deps.fetch,
      userHome: deps.userHome,
      log: deps.log,
    });
    this.data = new GithubStore(deps.db);
    this.sync = new GithubSync({
      adapterFor: (repo) => this.forges.adapterForRepo(repo),
      store: this.data,
      events: deps.store,
      projects: () => deps.projects.list(),
      idleIntervalMs: deps.idleIntervalMs,
      activeIntervalMs: deps.activeIntervalMs,
      log: deps.log,
    });
    this.followUp = new PrFollowUp({
      adapterFor: (repo) => this.forges.adapterForRepo(repo),
      repo: deps.repo,
      runner: deps.runner,
      runners: deps.runners,
      inbox: deps.inbox,
      repoOf: (projectId) => this.repoOrNull(projectId),
      log: deps.log,
    });
    this.reviewInbox = new PrReviewInbox({ inbox: deps.inbox, repo: deps.repo });
    this.prFiles = forgePrFilesCache((repo) => this.forges.adapterForRepo(repo));
  }

  /**
   * Follow PR and issue events (merge follow-up, the `pr_review` inbox item, triage decisions of
   * closed issues) and, unless `sync: false`, poll forge projects. Triage decisions whose issue
   * was already closed when it starts resolve now.
   */
  start(opts: { sync?: boolean } = {}): void {
    this.unsubscribe ??= this.deps.store.subscribe((events) => {
      this.followUp.onEvents(events);
      this.linkSoon(events);
      const prs = events.some((e) => e.type.startsWith("pr."));
      const closed = syncedIssues(events).filter((i) => i.state === "closed");
      if (!prs && closed.length === 0) return;
      // After commit, never inside the store's notification.
      setImmediate(() => {
        if (prs) this.inboxSafely("review inbox", () => this.reviewInbox.onEvents(events));
        this.inboxSafely("triage inbox", () => resolveClosedTriage(this.deps.inbox, closed));
      });
    });
    this.inboxSafely("triage inbox", () =>
      resolveClosedTriage(this.deps.inbox, triagedIssues(this.deps.inbox, this.data)),
    );
    if (opts.sync !== false) this.sync.start();
  }

  private inboxSafely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.deps.log?.(`github: ${what}: ${errorMessage(error)}`);
    }
  }

  /**
   * A session that starts on (or moves to) the head branch of an open PR nobody owns yet gets
   * that PR at the next scheduler tick instead of waiting for the next poll.
   */
  private linkSoon(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (e.type !== "session.created" && e.type !== "session.updated") continue;
      const { session } = e.payload as { session?: Session };
      if (!session?.projectId || !session.branch || session.pr) continue;
      if (this.sync.hasUnlinkedPr(session.projectId, session.branch)) {
        this.sync.soon(session.projectId);
      }
    }
  }

  stop(): void {
    this.sync.stop();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Whether built-in GitHub (or a specific provider id) is reachable. */
  async connection(providerId = DEFAULT_GITHUB_PROVIDER_ID): Promise<GithubConnection> {
    const conn = await this.forges.adapter(providerId).connection();
    return toGithubConnection(conn);
  }

  /** Connection status for the forge backing a specific project. */
  async connectionForProject(projectId: string): Promise<GithubConnection> {
    const repo = this.repoOrNull(projectId);
    if (!repo) return localConnection();
    return toGithubConnection(await this.forges.adapterForRepo(repo).connection());
  }

  /** Resolve the `ForgeAdapter` for a project's configured repo provider. */
  adapterForProject(projectId: string): { repo: ForgeRepo; adapter: ForgeAdapter } {
    const repo = this.githubRepo(projectId);
    return { repo, adapter: this.forges.adapterForRepo(repo) };
  }

  /** Trigger an immediate sync for every active project backed by `providerId` (e.g. after saving a token). */
  syncSoonForProvider(providerId: string): void {
    for (const project of this.deps.projects.list()) {
      const repo = projectForge(project);
      if (repo?.providerId === providerId) this.sync.soon(project.id, { now: true });
    }
  }

  // ------------------------------------------------------------ issues (PM tools, UI)

  /** Issues from the projection (synced in the background); `labels` must all match. */
  async listIssues(
    projectId: string,
    opts: { state?: IssueStateFilter; labels?: string[]; limit?: number } = {},
  ): Promise<GithubIssue[]> {
    this.assertTracked(projectId);
    const all = this.data.issues(
      projectId,
      opts.state ?? "open",
      opts.labels?.length ? 500 : (opts.limit ?? 100),
    );
    const wanted = opts.labels ?? [];
    return all.filter((i) => wanted.every((l) => i.labels.includes(l))).slice(0, opts.limit ?? 100);
  }

  /** One issue, fresh from the forge (or local work), with its latest comments. */
  async getIssue(projectId: string, number: number): Promise<GithubIssueDetails> {
    if (this.local(projectId)) return this.requireLocal().items.details(projectId, number);
    const { repo, adapter } = this.adapterForProject(projectId);
    return issues.getIssueDetails(this.issueDeps(adapter), projectId, repo, number);
  }

  async triageIssue(
    projectId: string,
    number: number,
    req: TriageIssueRequest,
  ): Promise<TriageIssueResult> {
    if (this.local(projectId)) return this.requireLocal().items.triage(projectId, number, req);
    const { repo, adapter } = this.adapterForProject(projectId);
    return issues.triageIssue(this.issueDeps(adapter), projectId, repo, number, req);
  }

  async createIssue(projectId: string, req: CreateGithubIssueRequest): Promise<GithubIssue> {
    if (this.local(projectId)) return this.requireLocal().items.create(projectId, req);
    const { repo, adapter } = this.adapterForProject(projectId);
    return issues.createIssue(this.issueDeps(adapter), projectId, repo, req);
  }

  async commentOnIssue(
    projectId: string,
    number: number,
    body: string,
    by: CommentBy = "codeden",
  ): Promise<{ id: number; url: string }> {
    if (this.local(projectId))
      return this.requireLocal().items.comment(projectId, number, body, by);
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.commentOnIssue(repo, number, body);
  }

  async labelIssue(
    projectId: string,
    number: number,
    req: GithubLabelRequest,
  ): Promise<GithubIssue> {
    if (this.local(projectId)) return this.requireLocal().items.label(projectId, number, req);
    const { repo, adapter } = this.adapterForProject(projectId);
    return issues.labelIssue(this.issueDeps(adapter), projectId, repo, number, req);
  }

  /** Close or reopen a work item kept here; on a forge that is done on the forge. */
  setIssueState(projectId: string, number: number, req: SetIssueStateRequest): GithubIssue {
    if (this.local(projectId)) return this.requireLocal().items.setState(projectId, number, req);
    throw conflict("Close or reopen this issue on the repository provider", "on_github");
  }

  // ------------------------------------------------------------ pull requests

  listPrs(projectId: string, state: IssueStateFilter = "open", limit = 100): GithubPr[] {
    this.assertTracked(projectId);
    return this.data.prs(projectId, state, limit);
  }

  /** A PR's state, checks, reviews and mergeability; re-read from the forge unless `cached`. */
  async getPrStatus(
    projectId: string,
    number: number,
    opts: { cached?: boolean } = {},
  ): Promise<GithubPr> {
    const local = this.local(projectId);
    if (local) {
      const { changes } = this.requireLocal();
      return (await changes.look(local, changes.get(projectId, number), { check: true })).pr;
    }
    const { repo, adapter } = this.adapterForProject(projectId);
    const cached = this.data.pr(projectId, number);
    if (opts.cached && cached) return cached;
    return refreshPr(this.prDeps(adapter), projectId, repo, number);
  }

  /** `/api/prs/:id`: status plus body, size and every changed file (without patches). */
  async getPrDetails(prId: string, opts: { factory?: boolean } = {}): Promise<GithubPrDetails> {
    const { projectId, number } = this.parsePrId(prId);
    const local = this.local(projectId);
    if (local) return this.requireLocal().changes.details(local, number);
    const { repo, adapter } = this.adapterForProject(projectId);
    if (opts.factory && repo.providerType === "github") {
      // One fresh GraphQL snapshot for the final decision, including the head,
      // checks and merge state. No second lookup against a different head.
      const read = (await this.factoryPrReads(projectId, [number])).get(number);
      if (read) return read();
    }
    const pr = await refreshPr(this.prDeps(adapter), projectId, repo, number);
    const [info, files] = await Promise.all([
      adapter.getPrInfo(repo, number),
      this.prFiles.get(repo, number, pr),
    ]);
    return {
      ...pr,
      body: info.body,
      additions: info.additions,
      deletions: info.deletions,
      changedFiles: info.changedFiles || files.length,
      mergeState: PrMergeState.parse(info.mergeableState),
      files: files.map(withoutPatch),
    };
  }

  /** One GraphQL snapshot per 20 factory PRs on GitHub (or per-PR REST reads on Gitea).
   * Record it on arrival so a slow file read never overwrites a later push. Fetch file lists on demand. */
  async factoryPrReads(projectId: string, numbers: number[]) {
    const { repo, adapter } = this.adapterForProject(projectId);
    const reads = new Map<number, () => Promise<GithubPrDetails>>();
    if (repo.providerType !== "github") {
      const fetched = await adapter.fetchPullRequests(
        projectId,
        repo,
        numbers,
        (_head, num) => this.data.pr(projectId, num)?.sessionId ?? null,
      );
      for (const item of fetched) {
        const pr = recordPr(this.prDeps(adapter), projectId, item.pr, item.viewer);
        reads.set(pr.number, async () => {
          const [info, files] = await Promise.all([
            adapter.getPrInfo(repo, pr.number),
            this.prFiles.metadata(repo, pr.number, pr),
          ]);
          return {
            ...pr,
            body: info.body,
            additions: info.additions,
            deletions: info.deletions,
            changedFiles: info.changedFiles || files.length,
            mergeState: PrMergeState.parse(info.mergeableState),
            files,
          };
        });
      }
      return reads;
    }
    const rows = await fetchPullRequests(this.client, repo.owner, repo.repo, numbers, true);
    for (const row of rows) {
      const { number, body, additions, deletions, changedFiles, mergeStateStatus } = row.node;
      if (additions == null || deletions == null || changedFiles == null || !mergeStateStatus)
        continue;
      const pr = recordFetchedPr(this.prDeps(adapter), projectId, row);
      reads.set(number, async () => ({
        ...pr,
        body,
        additions,
        deletions,
        changedFiles,
        mergeState: PrMergeState.parse(mergeStateStatus.toLowerCase()),
        files: await this.prFiles.metadata(repo, number, pr),
      }));
    }
    return reads;
  }

  /** `/api/prs/:id/diff`: every changed file with its patch, at the PR's current head. */
  async getPrDiff(prId: string): Promise<GithubPrDiff> {
    const { projectId, number } = this.parsePrId(prId);
    const local = this.local(projectId);
    if (local) return this.requireLocal().changes.diff(local, number);
    const { repo, adapter } = this.adapterForProject(projectId);
    const info = await adapter.getPrInfo(repo, number);
    const files = await this.prFiles.get(repo, number, info);
    return { headSha: info.headSha, changedFiles: info.changedFiles || files.length, files };
  }

  /** Merge a PR (squash by default); the merge follow-up runs from the `pr.merged` event. */
  async mergePr(prId: string, req: MergePrRequest): Promise<MergePrResponse> {
    const { projectId, number } = this.parsePrId(prId);
    const local = this.local(projectId);
    if (local) {
      const { sha = null, commitTitle: title } = req;
      const merged = await this.requireLocal().merges.merge(local, number, {
        sha,
        title,
        by: "user",
      });
      return { merged: true, sha: merged.sha };
    }
    const { repo, adapter } = this.adapterForProject(projectId);
    const res = await adapter.mergePr(repo, number, req);
    await refreshPr(this.prDeps(adapter), projectId, repo, number).catch((error: unknown) =>
      this.deps.log?.(`forge: refresh after merge: ${errorMessage(error)}`),
    );
    return res;
  }

  /** Close a pull request of a project whose work is kept here, without merging it. */
  closePr(prId: string): GithubPr {
    const { projectId, number } = this.parsePrId(prId);
    const local = this.local(projectId);
    if (!local) throw conflict("Close this pull request on the repository provider", "on_github");
    return this.requireLocal().changes.close(local, number);
  }

  /** Undo a merged change of a project whose work is kept here, with a commit of its own. */
  async undoPr(prId: string): Promise<{ sha: string }> {
    const { projectId, number } = this.parsePrId(prId);
    const local = this.local(projectId);
    if (!local) throw conflict("Revert this pull request on the repository provider", "on_github");
    return this.requireLocal().merges.undo(local, number);
  }

  // ------------------------------------------------------------ agent tools

  /** `create_pull_request`: push the session's branch and open or update its PR. */
  async createPullRequest(
    sessionId: string,
    input: CreatePullRequestInput,
  ): Promise<CreatePullRequestResult> {
    const session = this.deps.repo.get(sessionId);
    if (session.role === "agent" && session.autonomy === "read_only") {
      throw conflict(
        "This session has read-only permissions: it cannot commit, push or open a pull request",
        "read_only",
      );
    }
    const local = this.local(session.projectId);
    if (local) return this.requireLocal().changes.submit(local, session, input);
    const { repo, adapter } = this.adapterForProject(session.projectId ?? "");
    const result = await createPullRequest(this.prDeps(adapter), session, repo, input);
    if (session.projectId) this.sync.soon(session.projectId);
    return result;
  }

  /** `attach_evidence`: files to the evidence branch plus a comment on the PR or issue. */
  async attachEvidence(
    sessionId: string,
    input: AttachEvidenceInput,
  ): Promise<AttachEvidenceResult> {
    const session = this.deps.repo.get(sessionId);
    const local = this.local(session.projectId);
    if (local) return this.requireLocal().attachEvidence(local, session, input);
    const { repo, adapter } = this.adapterForProject(session.projectId ?? "");
    return attachEvidence(
      adapter,
      this.deps.artifacts,
      session,
      repo,
      input,
      this.deps.home,
      remoteWorkspaceFs(this.deps, session),
    );
  }

  /** `/api/sessions/:id/github`: the session's issue and PR (projection, no network). */
  async sessionGithub(sessionId: string): Promise<SessionGithubResponse> {
    const session = this.deps.repo.get(sessionId);
    const pr =
      session.projectId && session.pr
        ? (this.data.pr(session.projectId, session.pr.number) ?? null)
        : null;
    const connection = session.projectId
      ? await this.connectionForProject(session.projectId)
      : localConnection();
    return { connection, issue: session.issue, pr };
  }

  // ------------------------------------------------------------ list responses for routes

  async issuesResponse(
    projectId: string,
    state: IssueStateFilter,
    limit: number,
  ): Promise<GithubIssuesResponse> {
    const project = this.deps.projects.get(projectId);
    const repo = projectForge(project);
    if (!repo) {
      const kept = this.data.issues(projectId, state, limit).filter((i) => isLocalWorkUrl(i.url));
      return { connection: localConnection(), sync: null, issues: kept };
    }
    return {
      connection: toGithubConnection(await this.forges.adapterForRepo(repo).connection()),
      sync: this.sync.status(projectId),
      issues: this.data.issues(projectId, state, limit),
    };
  }

  async prsResponse(
    projectId: string,
    state: IssueStateFilter,
    limit: number,
  ): Promise<GithubPrsResponse> {
    const project = this.deps.projects.get(projectId);
    const repo = projectForge(project);
    if (!repo) {
      const kept = this.data.prs(projectId, state, limit).filter((p) => isLocalWorkUrl(p.url));
      return { connection: localConnection(), sync: null, prs: kept };
    }
    return {
      connection: toGithubConnection(await this.forges.adapterForRepo(repo).connection()),
      sync: this.sync.status(projectId),
      prs: this.data.prs(projectId, state, limit),
    };
  }

  /** Sync a project now; errors surface (not connected, rate limited). */
  async syncNow(projectId: string): Promise<void> {
    this.githubRepo(projectId);
    await this.sync.syncProject(projectId);
  }

  // ------------------------------------------------------------ helpers

  /** The project, when its work is kept on this computer; null for one on a forge. */
  private local(projectId: string | null): Project | null {
    return this.deps.local?.projectOf(projectId) ?? null;
  }

  private requireLocal(): LocalWork {
    if (!this.deps.local) {
      throw conflict("Local work tracking is not available", "not_a_github_project");
    }
    return this.deps.local;
  }

  /** 409 for a project with neither a forge repository nor local work. */
  private assertTracked(projectId: string): void {
    if (!this.local(projectId)) this.githubRepo(projectId);
  }

  /** The forge coordinates of a project (GitHub or Gitea), or a 409 for local-only projects. */
  githubRepo(projectId: string | null): ForgeRepo {
    if (!projectId) throw conflict("This session has no project", "no_project");
    const project: Project = this.deps.projects.get(projectId);
    const repo = projectForge(project);
    if (!repo) {
      throw conflict(
        `${project.name} is a local-only project; repository provider features are off`,
        "not_a_github_project",
      );
    }
    return repo;
  }

  private repoOrNull(projectId: string): ForgeRepo | null {
    try {
      return this.githubRepo(projectId);
    } catch {
      return null;
    }
  }

  /** List CI workflow runs for a project's repository (GitHub Actions or Gitea Actions). */
  listCiRuns(
    projectId: string,
    opts?: { branch?: string; headSha?: string; status?: string; limit?: number },
  ): Promise<ForgeCiRun[]> {
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.listCiRuns(repo, opts);
  }

  /** List jobs (with individual step details) for one CI workflow run. */
  listCiJobs(projectId: string, runId: number): Promise<ForgeCiJob[]> {
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.listCiJobs(repo, runId);
  }

  /** Fetch plain-text execution logs for one CI job. */
  getCiJobLogs(projectId: string, jobId: number, opts?: { maxBytes?: number }): Promise<string> {
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.getCiJobLogs(repo, jobId, opts);
  }

  /** List workflow artifacts produced by a CI run. */
  listCiArtifacts(projectId: string, runId: number): Promise<ForgeCiArtifact[]> {
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.listCiArtifacts(repo, runId);
  }

  /** Download one CI artifact zip (bounded by `maxBytes`). */
  downloadCiArtifact(
    projectId: string,
    artifactId: number,
    opts?: { maxBytes?: number },
  ): Promise<Buffer> {
    const { repo, adapter } = this.adapterForProject(projectId);
    return adapter.downloadCiArtifact(repo, artifactId, opts);
  }

  /** Rerun failed jobs, a specific job, or the entire CI workflow run. */
  async rerunCi(
    projectId: string,
    runId: number,
    opts?: { jobId?: number; failedOnly?: boolean },
  ): Promise<void> {
    const { repo, adapter } = this.adapterForProject(projectId);
    await adapter.rerunCi(repo, runId, opts);
    this.sync.soon(projectId);
  }

  private parsePrId(prId: string): { projectId: string; number: number } {
    const parsed = parseGithubPrId(prId);
    if (!parsed) throw badRequest("PR ids look like <projectId>:<number>", "invalid_pr_id");
    if (!this.data.pr(parsed.projectId, parsed.number)) {
      // Not synced yet: still allowed, the project must exist.
      this.deps.projects.get(parsed.projectId);
    }
    return parsed;
  }

  private issueDeps(adapter: ForgeAdapter) {
    return { adapter, store: this.data, events: this.deps.store, log: this.deps.log };
  }

  private prDeps(adapter: ForgeAdapter) {
    const { runner, runners, repo, git } = this.deps;
    return { ...this.issueDeps(adapter), runner, runners, repo, git };
  }
}

function toGithubConnection(conn: ForgeConnection): GithubConnection {
  return {
    connected: conn.connected,
    source: conn.source,
    login: conn.login,
    message: conn.message,
    providerId: conn.providerId,
    providerType: conn.providerType,
    providerName: conn.providerName,
    baseUrl: conn.baseUrl,
  };
}

function localConnection(): GithubConnection {
  return {
    connected: false,
    source: null,
    login: null,
    message: "Local-only project: repository provider features are off",
  };
}
