import type {
  ChecksState,
  ForgeRepo,
  GithubAuthorAssociation,
  GithubLabelRequest,
} from "@codeden/contracts";
import { ServiceError } from "../errors";
import type { RestIssue } from "../github/diff";
import { GITEA_PAGE_LIMIT, type GiteaClient } from "./gitea-client";
import {
  type GiteaCombinedStatus,
  type GiteaIssue,
  type GiteaLabel,
  type GiteaReview,
  giteaLogin,
  giteaToRestIssue,
  permissionToAssociation,
  summarizeGiteaStatus,
} from "./gitea-diff";
import type { ForgeActor, ForgeRawComment } from "./types";

const ASSOCIATION_TTL_MS = 5 * 60_000;
const ASSOCIATION_CACHE_MAX = 256;

export function giteaRepoBase(repo: ForgeRepo): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
}

/** Short-lived collaborator permission cache mapping Gitea permissions to author associations. */
export class GiteaAssociationCache {
  private readonly entries = new Map<string, { value: GithubAuthorAssociation; at: number }>();

  constructor(private readonly client: GiteaClient) {}

  async resolveMany(
    repo: ForgeRepo,
    logins: readonly string[],
  ): Promise<Map<string, GithubAuthorAssociation>> {
    const out = new Map<string, GithubAuthorAssociation>();
    await Promise.all(
      logins.map(async (login) => {
        out.set(login.toLowerCase(), await this.resolve(repo, login));
      }),
    );
    return out;
  }

  async resolve(repo: ForgeRepo, login: string): Promise<GithubAuthorAssociation> {
    if (login.toLowerCase() === repo.owner.toLowerCase()) return "owner";
    const key = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}:${login.toLowerCase()}`;
    const hit = this.entries.get(key);
    const now = Date.now();
    if (hit && now - hit.at < ASSOCIATION_TTL_MS) return hit.value;
    let value: GithubAuthorAssociation = "none";
    let cacheable = true;
    try {
      const res = await this.client.json<{ permission?: string }>(
        `${giteaRepoBase(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      value = permissionToAssociation(res.permission);
    } catch (error) {
      if (error instanceof ServiceError && error.code === "github_not_found") {
        value = "none";
      } else if (error instanceof ServiceError && error.code === "github_forbidden") {
        value = "none";
        cacheable = false;
      } else {
        throw error;
      }
    }
    if (cacheable) {
      this.entries.set(key, { value, at: now });
      while (this.entries.size > ASSOCIATION_CACHE_MAX) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    return value;
  }
}

export function listGiteaRepoLabels(client: GiteaClient, repo: ForgeRepo): Promise<GiteaLabel[]> {
  return client.paginate<GiteaLabel>(`${giteaRepoBase(repo)}/labels`, {}, 10);
}

export async function ensureGiteaLabelIds(
  client: GiteaClient,
  repo: ForgeRepo,
  names: readonly string[],
): Promise<number[]> {
  const existing = await listGiteaRepoLabels(client, repo);
  const byName = new Map(existing.map((l) => [l.name.toLowerCase(), l.id]));
  const ids: number[] = [];
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    let id = byName.get(name.toLowerCase());
    if (id === undefined) {
      const created = await client.json<GiteaLabel>(`${giteaRepoBase(repo)}/labels`, {
        method: "POST",
        body: { name, color: "6e7681" },
      });
      id = created.id;
      byName.set(name.toLowerCase(), id);
    }
    ids.push(id);
  }
  return ids;
}

export async function giteaChecksForCommit(
  client: GiteaClient,
  repo: ForgeRepo,
  sha: string,
): Promise<{ state: ChecksState; failed: string[] }> {
  const combined = await client.json<GiteaCombinedStatus>(
    `${giteaRepoBase(repo)}/commits/${encodeURIComponent(sha)}/status`,
  );
  const summary = summarizeGiteaStatus(combined);
  const failed = summary.checks
    .filter((c) => c.conclusion && !["success", "neutral", "skipped"].includes(c.conclusion))
    .map((c) => c.name);
  return { state: summary.state, failed };
}

export async function giteaGetBranchHead(
  client: GiteaClient,
  providerName: string,
  repo: ForgeRepo,
  branch: string,
): Promise<string> {
  const data = await client.json<{ commit?: { id?: string } }>(
    `${giteaRepoBase(repo)}/branches/${encodeURIComponent(branch)}`,
  );
  if (!data.commit?.id) {
    throw new ServiceError(502, "github_error", `${providerName}: missing branch head SHA`);
  }
  return data.commit.id;
}

export async function giteaMainShaAt(
  client: GiteaClient,
  repo: ForgeRepo,
  branch: string,
  at: string,
): Promise<string | null> {
  const targetMs = Date.parse(at);
  for (let page = 1; page <= 10; page++) {
    const commits = await client.json<
      Array<{ sha?: string; created?: string; commit?: { committer?: { date?: string } } }>
    >(`${giteaRepoBase(repo)}/commits`, {
      query: {
        sha: branch,
        page,
        limit: GITEA_PAGE_LIMIT,
        stat: false,
        verification: false,
        files: false,
      },
    });
    if (!Array.isArray(commits) || commits.length === 0) return null;
    for (const c of commits) {
      const ts = Date.parse(c.commit?.committer?.date ?? c.created ?? "");
      if (Number.isFinite(ts) && ts <= targetMs && c.sha) return c.sha;
    }
    if (commits.length < GITEA_PAGE_LIMIT) return null;
  }
  return null;
}

export async function giteaLabelIssue(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
  req: GithubLabelRequest,
): Promise<RestIssue> {
  if (req.add.length > 0) {
    const ids = await ensureGiteaLabelIds(client, repo, req.add);
    if (ids.length > 0) {
      await client.json(`${giteaRepoBase(repo)}/issues/${number}/labels`, {
        method: "POST",
        body: { labels: ids },
      });
    }
  }
  if (req.remove.length > 0) {
    const existing = await listGiteaRepoLabels(client, repo);
    for (const name of req.remove) {
      const match = existing.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (!match) continue;
      try {
        await client.request(`${giteaRepoBase(repo)}/issues/${number}/labels/${match.id}`, {
          method: "DELETE",
        });
      } catch (error) {
        if (!(error instanceof ServiceError) || error.code !== "github_not_found") throw error;
      }
    }
  }
  const raw = await client.json<GiteaIssue>(`${giteaRepoBase(repo)}/issues/${number}`);
  return giteaToRestIssue(raw, repo.baseUrl, repo.owner, repo.repo);
}

export async function giteaIssueAuthor(
  client: GiteaClient,
  associations: GiteaAssociationCache,
  repo: ForgeRepo,
  number: number,
): Promise<ForgeActor> {
  const issue = await client.json<GiteaIssue>(`${giteaRepoBase(repo)}/issues/${number}`);
  const login = giteaLogin(issue.user);
  const association = login ? await associations.resolve(repo, login) : "none";
  return { login, association };
}

export async function giteaCommenters(
  client: GiteaClient,
  associations: GiteaAssociationCache,
  conversation: ForgeRawComment[],
  repo: ForgeRepo,
  number: number,
  opts: { pr: boolean },
): Promise<ForgeActor[]> {
  const actors: ForgeActor[] = conversation.map((c) => ({
    login: c.author,
    association: c.authorAssociation,
  }));
  if (!opts.pr) return actors;
  const reviews = await client.paginate<GiteaReview>(
    `${giteaRepoBase(repo)}/pulls/${number}/reviews`,
    {},
    50,
  );
  const reviewAuthors = [
    ...new Set(reviews.map((r) => giteaLogin(r.user)).filter(Boolean) as string[]),
  ];
  const assoc = await associations.resolveMany(repo, reviewAuthors);
  for (const r of reviews) {
    const login = giteaLogin(r.user);
    actors.push({
      login,
      association: login ? (assoc.get(login.toLowerCase()) ?? "none") : "none",
    });
  }
  return actors;
}
