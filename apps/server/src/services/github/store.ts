import type { GithubIssue, GithubPr, Session } from "@codeden/contracts";
import { and, desc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToSession } from "../../db/rows";
import {
  githubIssues,
  githubPrs,
  githubSyncState,
  items,
  queuedMessages,
  sessions,
  turns,
} from "../../db/schema";
import type { RanCommand } from "./pr-origin";
import { rowToIssue, rowToPr } from "./rows";

export type IssueStateFilter = "open" | "closed" | "all";

/** Sync cursors and ETags of one project (`github_sync_state`). */
export interface SyncState {
  etags: Record<string, string>;
  since: string | null;
  baselineAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}

/** Reads of the GitHub projections and the operational sync state. */
export class GithubStore {
  constructor(private readonly db: Db) {}

  issues(projectId: string, state: IssueStateFilter = "open", limit = 500): GithubIssue[] {
    const rows = this.db
      .select()
      .from(githubIssues)
      .where(
        and(
          eq(githubIssues.projectId, projectId),
          state === "all" ? undefined : eq(githubIssues.state, state),
        ),
      )
      .orderBy(desc(githubIssues.updatedAt))
      .limit(limit)
      .all();
    const bySession = this.sessionsByIssue(projectId);
    return rows.map((r) => rowToIssue(r, bySession.get(r.number) ?? []));
  }

  issue(projectId: string, number: number): GithubIssue | undefined {
    const row = this.db
      .select()
      .from(githubIssues)
      .where(and(eq(githubIssues.projectId, projectId), eq(githubIssues.number, number)))
      .get();
    return row ? rowToIssue(row, this.sessionsByIssue(projectId).get(number) ?? []) : undefined;
  }

  /** `open` includes drafts; `closed` includes merged PRs. */
  prs(projectId: string, state: IssueStateFilter = "open", limit = 500): GithubPr[] {
    const states =
      state === "open" ? ["open", "draft"] : state === "closed" ? ["closed", "merged"] : undefined;
    return this.db
      .select()
      .from(githubPrs)
      .where(
        and(
          eq(githubPrs.projectId, projectId),
          states ? inArray(githubPrs.state, states) : undefined,
        ),
      )
      .orderBy(desc(githubPrs.updatedAt))
      .limit(limit)
      .all()
      .map(rowToPr);
  }

  pr(projectId: string, number: number): GithubPr | undefined {
    const row = this.db
      .select()
      .from(githubPrs)
      .where(and(eq(githubPrs.projectId, projectId), eq(githubPrs.number, number)))
      .get();
    return row ? rowToPr(row) : undefined;
  }

  /** Project sessions, for linking PRs to sessions by head branch. */
  projectSessions(projectId: string): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.projectId, projectId))
      .all()
      .map(rowToSession);
  }

  /** A session's PRs in the project, in any state, newest first. */
  prsOf(projectId: string, sessionId: string): GithubPr[] {
    return this.db
      .select()
      .from(githubPrs)
      .where(and(eq(githubPrs.sessionId, sessionId), eq(githubPrs.projectId, projectId)))
      .orderBy(desc(githubPrs.number))
      .all()
      .map(rowToPr);
  }

  /** Whether messages wait for the session's turn to end. */
  hasQueuedMessages(sessionId: string): boolean {
    const row = this.db
      .select({ id: queuedMessages.id })
      .from(queuedMessages)
      .where(eq(queuedMessages.sessionId, sessionId))
      .get();
    return row !== undefined;
  }

  /**
   * The shell commands of these sessions (their subagents included) that were running at some
   * point between two instants. One that never ended ran as long as its turn: after a crash the
   * turn is closed, its commands aren't. Only sessions with a turn running then are read, not
   * every item.
   */
  commandsDuring(sessionIds: string[], from: string, to: string): RanCommand[] {
    const active = this.db
      .selectDistinct({ id: turns.sessionId })
      .from(turns)
      .where(
        and(
          inArray(turns.sessionId, sessionIds),
          lte(turns.startedAt, to),
          or(isNull(turns.completedAt), gte(turns.completedAt, from)),
        ),
      )
      .all();
    return this.db
      .select({ sessionId: items.sessionId, item: items.data })
      .from(items)
      .leftJoin(turns, and(eq(turns.sessionId, items.sessionId), eq(turns.id, items.turnId)))
      .where(
        and(
          inArray(
            items.sessionId,
            active.map((s) => s.id),
          ),
          eq(items.kind, "tool_call"),
          lte(items.createdAt, to),
          or(
            gte(items.updatedAt, from),
            and(
              eq(items.status, "in_progress"),
              or(isNull(turns.completedAt), gte(turns.completedAt, from)),
            ),
          ),
        ),
      )
      .all()
      .flatMap(({ sessionId, item }) =>
        item.kind === "tool_call" && item.toolKind === "command" ? [{ sessionId, item }] : [],
      );
  }

  syncState(projectId: string): SyncState {
    const row = this.db
      .select()
      .from(githubSyncState)
      .where(eq(githubSyncState.projectId, projectId))
      .get();
    return {
      etags: row?.etags ?? {},
      since: row?.since ?? null,
      baselineAt: row?.baselineAt ?? null,
      lastSyncAt: row?.lastSyncAt ?? null,
      lastError: row?.lastError ?? null,
    };
  }

  saveSyncState(projectId: string, state: SyncState): void {
    const row = { projectId, ...state, updatedAt: new Date().toISOString() };
    this.db
      .insert(githubSyncState)
      .values(row)
      .onConflictDoUpdate({ target: githubSyncState.projectId, set: row })
      .run();
  }

  private sessionsByIssue(projectId: string): Map<number, string[]> {
    const map = new Map<number, string[]>();
    for (const s of this.projectSessions(projectId)) {
      if (!s.issue) continue;
      map.set(s.issue.number, [...(map.get(s.issue.number) ?? []), s.id]);
    }
    return map;
  }
}
