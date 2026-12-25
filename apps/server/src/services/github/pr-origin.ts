import type { GithubPr, ItemOf, RawEventEnvelope, Session } from "@codeden/contracts";
import { pullRequestCommands } from "@codeden/providers";
import { isFactorySession } from "../factory/starter";
import type { FetchedPr } from "./graphql";
import type { GithubStore } from "./store";

/**
 * Which session opened a pull request whose head isn't its branch (§9), such as one an agent
 * opened with `gh pr create` from a branch it made itself.
 */

/** How far this machine's clock and the forge's may be apart. */
const CLOCK_SKEW_MS = 60_000;

/** A shell command of a session, and when it ran. */
export interface RanCommand {
  sessionId: string;
  item: Extract<ItemOf<"tool_call">, { toolKind: "command" }>;
}

/**
 * The session that opened `pr`, or null. Text in a transcript is never enough, because an issue,
 * a web page or someone else's pull request can put any text there. All of this must hold:
 *
 * - the account CodeDen uses opened it, and it is still open;
 * - the forge says it was created while a command of the session was running, so a command that
 *   only shows an existing pull request (or is told that one already exists) never counts;
 * - that command opens a pull request, and names this one's head branch or, when it names no
 *   branch, printed its exact URL;
 * - exactly one session qualifies.
 *
 * Only agent sessions count (a merge ends the session), and not the factory's: it finds its
 * builders' pull requests by their branch, and must not take up another one.
 */
export function openingSession(
  store: GithubStore,
  projectId: string,
  { node, viewer }: FetchedPr,
): string | null {
  if (node.state !== "OPEN" || !viewer) return null;
  if (node.author?.login.toLowerCase() !== viewer.toLowerCase()) return null;
  const created = Date.parse(node.createdAt);
  const sessions = store
    .projectSessions(projectId)
    .filter(
      (s) => s.role === "agent" && !isFactorySession(s) && Date.parse(s.createdAt) <= created,
    );
  const found = store
    .commandsDuring(
      sessions.map((s) => s.id),
      new Date(created - CLOCK_SKEW_MS).toISOString(),
      new Date(created + CLOCK_SKEW_MS).toISOString(),
    )
    .filter(({ item }) => opens(item, node));
  const ids = new Set(found.map((c) => c.sessionId));
  return ids.size === 1 ? ([...ids][0] ?? null) : null;
}

/** The command opens a pull request, and it is this one. */
function opens(item: RanCommand["item"], pr: { url: string; headRefName: string }): boolean {
  const repo = ownerAndRepo(pr.url.replace(/\/pulls?\/\d+$/, ""));
  return pullRequestCommands(item.command).some((c) => {
    if (c.repo && ownerAndRepo(c.repo) !== repo) return false;
    return c.head ? c.head === pr.headRefName : printed(item.output?.text ?? "", pr.url);
  });
}

/** `owner/repo` of a repository's address or name, whatever host or folder comes before it. */
function ownerAndRepo(repo: string): string {
  return repo.toLowerCase().split("/").slice(-2).join("/");
}

/** `url` is in `text`, and isn't the start of a longer one (`/pull/7` in `/pull/71`). */
function printed(text: string, url: string): boolean {
  const from = text.toLowerCase().split(url.toLowerCase());
  return from.slice(1).some((rest) => !/^\d/.test(rest));
}

/** Ages of an unowned pull request at which its session is looked for. */
const LOOKUP_AGES_MS = [0, 1, 5, 15, 60].map((minutes) => minutes * 60_000);

/**
 * When to look for the session of a pull request nobody owns: when it is first seen, then a few
 * times in its first hour (the command that opened it may still be running, for example waiting
 * for the checks). An older one gets a single look per server start.
 */
export class PrLookups {
  /** Looks taken so far, as a position in `LOOKUP_AGES_MS`, by the pull request's URL. */
  private readonly taken = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  due(pr: { url: string; createdAt: string | null }): boolean {
    return this.passed(pr) > (this.taken.get(pr.url) ?? 0);
  }

  take(pr: { url: string; createdAt: string | null }): void {
    this.taken.set(pr.url, this.passed(pr));
  }

  private passed({ createdAt }: { createdAt: string | null }): number {
    // A clock behind the forge's still takes the first look.
    const age = Math.max(0, this.now() - Date.parse(createdAt ?? ""));
    return LOOKUP_AGES_MS.filter((at) => !(age < at)).length;
  }
}

/** How old a pull request is when finding its session is no longer news. */
const OLD_NEWS_MS = 60 * 60_000;

/**
 * The event links a pull request its session opened a while ago (one from before CodeDen could
 * tell, or while it was off). The user and the agent have moved on, so it lands in the inbox
 * without notifying, and no message is sent about the state it was already in.
 */
export function linkedLate(event: RawEventEnvelope, session: Session | undefined): boolean {
  if (event.type !== "pr.updated" || !session) return false;
  const { pr, changes } = event.payload as { pr: GithubPr; changes: string[] };
  if (!changes.includes("sessionId") || !pr.createdAt) return false;
  const created = Date.parse(pr.createdAt);
  return created >= Date.parse(session.createdAt) && Date.parse(event.ts) - created > OLD_NEWS_MS;
}
