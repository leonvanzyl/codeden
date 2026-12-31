import {
  canonicalForgeBaseUrl,
  type ForgeRepo,
  GithubIssue,
  type GithubPr,
  type GithubSyncStatus,
  isForgeProject,
  type NewEvent,
  type Project,
  projectForge,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { ForgeAdapter } from "../forge/types";
import { GithubNotConnectedError, GithubRateLimitError } from "./client";
import { diffIssue, diffPr, isPullRequestIssue, type RestIssue, toGithubIssue } from "./diff";
import { BODY_LIMIT, fillNewComments, unapplied } from "./issues";
import type { GithubStore, SyncState } from "./store";

export interface GithubSyncDeps {
  adapterFor: (repo: ForgeRepo) => ForgeAdapter;
  store: GithubStore;
  events: EventStore;
  /** Projects to sync (all active forge projects — GitHub and Gitea — are synced). */
  projects: () => Project[];
  /** Poll interval with no session PR open (default 60 s). */
  idleIntervalMs?: number;
  /** Poll interval while a session has an open PR (default 15 s). */
  activeIntervalMs?: number;
  /** How often the scheduler checks for due projects (default 5 s). */
  tickMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Schedule {
  nextAt: number;
  intervalMs: number;
  failures: number;
  ticks: number;
}

const ENDED = new Set(["completed", "failed", "stopped"]);
const MAX_BACKOFF_MS = 15 * 60_000;
const BASELINE_OPEN_PAGES = 5;
const BASELINE_CLOSED_DAYS = 30;
const PAGE_SIZE = 100;
/** How far behind the cursor the incremental listing starts (late-listed issues). */
const SINCE_OVERLAP_MS = 2 * 60_000;
const GITEA_CONT_SINCE = "__gitea_since";
const GITEA_CONT_PAGE = "__gitea_next_page";
const GITEA_CONT_MAX = "__gitea_max_seen";

/**
 * Polls each forge project (GitHub or Gitea, §9): issues listings (with conditional `If-None-Match`
 * where supported) and pull request details (batched GraphQL on GitHub, REST v1 on Gitea).
 * Differences become domain events, appended (with their projections) in one transaction.
 */
export class GithubSync {
  private timer: NodeJS.Timeout | undefined;
  private readonly schedules = new Map<string, Schedule>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly deps: GithubSyncDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 5_000);
    this.timer.unref();
    setImmediate(() => this.tick());
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Sync one project now (joins a sync already in flight). */
  syncProject(projectId: string): Promise<void> {
    const inFlight = this.running.get(projectId);
    if (inFlight) return inFlight;
    const project = this.forgeProjects().find((p) => p.id === projectId);
    const repo = project ? projectForge(project) : null;
    if (!project || !repo) return Promise.resolve();
    const run = this.runSync(project.id, repo).finally(() => this.running.delete(projectId));
    this.running.set(projectId, run);
    return run;
  }

  /**
   * Poll this project at the next scheduler tick (after creating a PR, merging, ...). A project
   * that just connected to a forge (or moved to another repository) is polled right away.
   */
  soon(projectId: string, opts: { now?: boolean } = {}): void {
    const schedule = this.schedules.get(projectId);
    if (schedule) schedule.nextAt = 0;
    if (opts.now && this.timer) setImmediate(() => this.tick());
  }

  status(projectId: string): GithubSyncStatus {
    const state = this.deps.store.syncState(projectId);
    const schedule = this.schedules.get(projectId);
    return {
      projectId,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      intervalMs: schedule?.intervalMs ?? this.idleMs(),
      nextSyncAt: schedule ? new Date(Math.max(schedule.nextAt, this.now())).toISOString() : null,
    };
  }

  private tick(): void {
    if (!this.timer) return; // stopped (the database may be closed)
    const now = this.now();
    for (const project of this.forgeProjects()) {
      const schedule = this.schedule(project.id);
      if (now >= schedule.nextAt && !this.running.has(project.id)) {
        void this.syncProject(project.id).catch(() => undefined);
      }
    }
  }

  private forgeProjects(): Project[] {
    return this.deps.projects().filter((p) => isForgeProject(p) && p.archivedAt === null);
  }

  private schedule(projectId: string): Schedule {
    let schedule = this.schedules.get(projectId);
    if (!schedule) {
      schedule = { nextAt: 0, intervalMs: this.idleMs(), failures: 0, ticks: 0 };
      this.schedules.set(projectId, schedule);
    }
    return schedule;
  }

  private async runSync(projectId: string, repo: ForgeRepo): Promise<void> {
    const schedule = this.schedule(projectId);
    const state = this.deps.store.syncState(projectId);
    // A reset (another repository) while this poll is in flight deletes the state it started
    // from: it then appends nothing and saves nothing, so the next poll starts from scratch
    // with a baseline.
    const resetKey = this.resetKey(projectId);
    const stale = () => this.resetKey(projectId) !== resetKey;
    const adapter = this.deps.adapterFor(repo);
    try {
      if (!state.baselineAt) await this.baseline(adapter, projectId, repo, state, stale);
      else await this.incremental(adapter, projectId, repo, state, schedule.ticks, stale);
      state.lastError = null;
      schedule.failures = 0;
      schedule.ticks++;
      schedule.intervalMs = this.hasActiveSessionPr(projectId)
        ? (this.deps.activeIntervalMs ?? 15_000)
        : this.idleMs();
      schedule.nextAt = this.now() + schedule.intervalMs;
    } catch (error) {
      schedule.failures++;
      state.lastError = errorMessage(error);
      if (error instanceof GithubRateLimitError) {
        schedule.nextAt = Math.max(error.resetAt, this.now() + 60_000);
      } else if (error instanceof GithubNotConnectedError) {
        schedule.nextAt = this.now() + 5 * 60_000;
      } else {
        const backoff = Math.min(this.idleMs() * 2 ** (schedule.failures - 1), MAX_BACKOFF_MS);
        schedule.nextAt = this.now() + backoff;
        this.deps.log?.(`forge sync ${repo.owner}/${repo.repo}: ${state.lastError}`);
      }
      throw error;
    } finally {
      state.lastSyncAt = new Date(this.now()).toISOString();
      if (!stale()) this.deps.store.saveSyncState(projectId, state);
    }
  }

  /**
   * What a `project.updated` resets the project's synced issues, PRs and cursors on (its forge
   * repository). A poll that read the project under another key is stale: it must neither
   * append nor save its cursor.
   */
  private resetKey(projectId: string): string | null {
    const project = this.deps.projects().find((p) => p.id === projectId);
    if (!project) return null;
    const forge = projectForge(project);
    return forge
      ? `${forge.providerId.toLowerCase()}:${canonicalForgeBaseUrl(forge.baseUrl)}:${forge.owner.toLowerCase()}/${forge.repo.toLowerCase()}`
      : "";
  }

  /** First import: open issues and PRs plus recently closed ones, as one silent event. */
  private async baseline(
    adapter: ForgeAdapter,
    projectId: string,
    repo: ForgeRepo,
    state: SyncState,
    stale: () => boolean,
  ): Promise<void> {
    const listed: RestIssue[] = [];
    const perPage = repo.providerType === "gitea" ? 50 : PAGE_SIZE;
    for (let page = 1; page <= BASELINE_OPEN_PAGES; page++) {
      const res = await adapter.listIssuesPage(repo, { state: "open", page, perPage });
      if (res.status === 200) {
        listed.push(...res.data);
        if (res.data.length < perPage) break;
      } else {
        break;
      }
    }
    const since = new Date(this.now() - BASELINE_CLOSED_DAYS * 86_400_000).toISOString();
    const closedPages = repo.providerType === "gitea" ? BASELINE_OPEN_PAGES : 1;
    for (let page = 1; page <= closedPages; page++) {
      const closed = await adapter.listIssuesPage(repo, {
        state: "closed",
        sort: "updated",
        since,
        page,
        perPage,
      });
      if (closed.status === 200) {
        listed.push(...closed.data);
        if (closed.data.length < perPage) break;
      } else {
        break;
      }
    }
    const deduped = new Map<number, RestIssue>();
    for (const item of listed) deduped.set(item.number, item);
    const uniqueListed = [...deduped.values()];

    const issues = uniqueListed
      .filter((i) => !isPullRequestIssue(i))
      .map((i) => this.issueOf(projectId, i));
    const prNumbers = uniqueListed.filter((i) => isPullRequestIssue(i)).map((i) => i.number);
    const fetchedPrs = await adapter.fetchPullRequests(
      projectId,
      repo,
      prNumbers,
      (headBranch, num) => this.resolveSessionId(projectId, headBranch, num, undefined),
    );
    const prs = fetchedPrs.map(({ pr }) => pr);
    // The import itself is silent, but a PR that already belongs to a session (one started
    // on its head branch before the import) gets a `pr.updated`, so the session's PR link
    // and its review inbox item follow as they would for a PR opened later.
    const linked: NewEvent[] = prs
      .filter((pr) => pr.sessionId !== null)
      .map((pr) => ({
        type: "pr.updated",
        sessionId: pr.sessionId,
        payload: { pr, changes: ["sessionId"] },
      }));
    if (stale()) return;
    this.deps.events.append([
      { type: "github.synced", sessionId: null, payload: { projectId, issues, prs } },
      ...linked,
    ]);
    state.since = maxUpdated(listed, state.since);
    state.baselineAt = state.since ?? new Date(this.now()).toISOString();
    state.etags = {};
  }

  private async incremental(
    adapter: ForgeAdapter,
    projectId: string,
    repo: ForgeRepo,
    state: SyncState,
    tick: number,
    stale: () => boolean,
  ): Promise<void> {
    const key = `issues?since=${state.since ?? ""}`;
    const pageSize = repo.providerType === "gitea" ? 50 : PAGE_SIZE;
    // GitHub honors `sort: "updated", direction: "asc"` so paging can stop once past `state.since`.
    // Gitea sorts by creation time descending, so we exhaust pages in the `since` window and
    // persist a continuation page/max-timestamp across polls if a burst exceeds `maxPages` so
    // the cursor always makes bounded forward progress.
    const orderedAsc = repo.providerType === "github";
    const maxPages = 40;
    const oldSince = state.since;
    const resuming = !orderedAsc && state.etags[GITEA_CONT_SINCE] === (oldSince ?? "");
    const startPage = resuming ? Math.max(1, Number(state.etags[GITEA_CONT_PAGE] ?? "1")) : 1;
    const priorMax = resuming ? state.etags[GITEA_CONT_MAX] || oldSince : oldSince;
    const listed: RestIssue[] = [];
    let etag: string | null = null;
    let pages = 0;
    let exhausted = true;
    let nextPage = startPage;
    for (;;) {
      const page = startPage + pages;
      const res = await adapter.listIssuesPage(repo, {
        state: "all",
        sort: "updated",
        direction: "asc",
        perPage: pageSize,
        ...(oldSince ? { since: overlap(oldSince) } : {}),
        ...(page > 1 ? { page } : {}),
        etag: page === 1 && !resuming ? state.etags[key] : undefined,
      });
      if (res.status === 304) break;
      pages++;
      listed.push(...res.data);
      if (page === 1) etag = res.etag;
      if (res.data.length < pageSize) break;
      if (orderedAsc) {
        // A full page still inside the overlap window: page on until past the cursor, so it moves.
        const last = res.data.at(-1);
        if (!oldSince || !last || last.updated_at > oldSince) break;
      } else if (pages >= maxPages) {
        exhausted = false;
        nextPage = page + 1;
        break;
      }
    }
    const events: NewEvent[] = [];
    const changedPrs = new Set<number>();
    // Stage cursor/continuation changes locally and commit to `state` only after PR/comment fetches
    // and event append succeed, so a transient failure never advances past unpersisted items.
    let nextSince = state.since;
    let nextEtags = state.etags;
    if (pages > 0) {
      const byNumber = new Map<number, RestIssue>();
      for (const raw of listed) byNumber.set(raw.number, raw);
      for (const raw of byNumber.values()) {
        if (isPullRequestIssue(raw)) {
          changedPrs.add(raw.number);
          continue;
        }
        const prev = this.deps.store.issue(projectId, raw.number);
        // The listing overlaps the cursor, so issues already seen come back: diffing them
        // reports nothing when unchanged. Their content decides, not `updated_at`, which forges
        // give in whole seconds: a close in the same second as the stored row keeps its time.
        const next = this.issueOf(projectId, raw);
        events.push(...diffIssue(prev, next, { importedBefore: state.baselineAt }));
      }
      const maxSeen = maxUpdated(listed, priorMax);
      if (exhausted) {
        // Only the current cursor's single-page ETag is useful; a moved cursor starts fresh.
        nextEtags =
          maxSeen === oldSince && startPage === 1 && pages === 1 && etag ? { [key]: etag } : {};
        nextSince = maxSeen;
      } else {
        // Persist continuation progress so the next poll picks up at `nextPage` instead of stalling.
        nextEtags = {
          [GITEA_CONT_SINCE]: oldSince ?? "",
          [GITEA_CONT_PAGE]: String(nextPage),
          ...(maxSeen ? { [GITEA_CONT_MAX]: maxSeen } : {}),
        };
      }
    }

    const open = this.deps.store.prs(projectId, "open");
    const refresh = new Set(changedPrs);
    const sessionBranches = this.sessionBranches(projectId);
    for (const pr of open) {
      const unsettled = pr.checks.state === "pending" || pr.mergeable === "unknown";
      // An unlinked same-repo PR whose head branch a session now works on is linked on this poll.
      const linkable =
        pr.sessionId === null && !pr.headCrossRepository && sessionBranches.has(pr.headBranch);
      if (unsettled || linkable || pr.sessionId !== null || tick % 4 === 0) refresh.add(pr.number);
    }
    if (refresh.size > 0) {
      const fetched = await adapter.fetchPullRequests(
        projectId,
        repo,
        [...refresh],
        (headBranch, number) =>
          this.resolveSessionId(
            projectId,
            headBranch,
            number,
            this.deps.store.pr(projectId, number),
          ),
      );
      const fetchedNumbers = new Set(fetched.map(({ pr }) => pr.number));
      for (const { pr: next, viewer } of fetched) {
        const prev = this.deps.store.pr(projectId, next.number);
        events.push(...diffPr(prev, next, { importedBefore: state.baselineAt, viewer }));
      }
      // An open PR we explicitly refreshed that the forge says no longer exists (404 / deleted)
      // must not stay stuck open in the projection forever.
      const nowIso = new Date(this.now()).toISOString();
      for (const prev of open) {
        if (!refresh.has(prev.number) || fetchedNumbers.has(prev.number)) continue;
        const closed: GithubPr = {
          ...prev,
          state: "closed",
          closedAt: prev.closedAt ?? nowIso,
          updatedAt: nowIso,
        };
        events.push(...diffPr(prev, closed, { importedBefore: state.baselineAt }));
      }
    }
    await fillNewComments({ adapter, store: this.deps.store, log: this.deps.log }, repo, events);
    const fresh = unapplied(this.deps.store, events);
    // No await between the check and the append: a repository change can't slip in between.
    if (stale()) return;
    if (fresh.length > 0) this.deps.events.append(fresh);
    state.since = nextSince;
    state.etags = nextEtags;
  }

  private issueOf(projectId: string, raw: RestIssue): GithubIssue {
    const issue = toGithubIssue(projectId, raw);
    if (issue.body && issue.body.length > BODY_LIMIT) issue.body = issue.body.slice(0, BODY_LIMIT);
    return GithubIssue.parse(issue);
  }

  /** Link a PR to its owning session: kept from before, or the session on its head branch. */
  private resolveSessionId(
    projectId: string,
    headBranch: string,
    number: number,
    prev: { sessionId: string | null } | undefined,
  ): string | null {
    if (prev?.sessionId) return prev.sessionId;
    const owner = this.deps.store
      .projectSessions(projectId)
      .filter((s) => (headBranch !== "" && s.branch === headBranch) || s.pr?.number === number)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return owner?.id ?? null;
  }

  /** Branches of the project's sessions (to link PRs opened on them). */
  private sessionBranches(projectId: string): Set<string> {
    const branches = new Set<string>();
    for (const s of this.deps.store.projectSessions(projectId))
      if (s.branch) branches.add(s.branch);
    return branches;
  }

  /**
   * True when an open, unlinked same-repo PR's head branch is `branch`: a session just started
   * on it and the next poll should link them.
   */
  hasUnlinkedPr(projectId: string, branch: string): boolean {
    return this.deps.store
      .prs(projectId, "open")
      .some((pr) => pr.sessionId === null && !pr.headCrossRepository && pr.headBranch === branch);
  }

  private hasActiveSessionPr(projectId: string): boolean {
    const sessions = new Map(this.deps.store.projectSessions(projectId).map((s) => [s.id, s]));
    return this.deps.store.prs(projectId, "open").some((pr) => {
      const session = pr.sessionId ? sessions.get(pr.sessionId) : undefined;
      return session !== undefined && !ENDED.has(session.status);
    });
  }

  private idleMs(): number {
    return this.deps.idleIntervalMs ?? 60_000;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

/**
 * The `since` to query with: the cursor minus a safety margin. Forge listings can return an
 * issue later than issues updated after it, so a cursor taken as-is would skip it forever.
 */
function overlap(since: string): string {
  return new Date(Date.parse(since) - SINCE_OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function maxUpdated(items: Array<{ updated_at: string }>, current: string | null): string | null {
  let max = current;
  for (const item of items) if (!max || item.updated_at > max) max = item.updated_at;
  return max;
}
