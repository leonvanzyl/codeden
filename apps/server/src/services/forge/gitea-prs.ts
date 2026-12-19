import {
  type ForgeRepo,
  GithubPr,
  type GithubPrDiffFile,
  type MergePrRequest,
  type MergePrResponse,
} from "@codeden/contracts";
import { ServiceError } from "../errors";
import type { PrInfo } from "../github/pr-files";
import type { GiteaClient } from "./gitea-client";
import {
  combineGiteaPrFiles,
  type GiteaChangedFile,
  type GiteaCombinedStatus,
  type GiteaCommitItem,
  type GiteaPullRequest,
  type GiteaReview,
  giteaLogin,
  isSameRepoPrHead,
  toGiteaPr,
} from "./gitea-diff";
import { type GiteaAssociationCache, giteaRepoBase } from "./gitea-meta";

async function fetchOnePr(
  client: GiteaClient,
  associations: GiteaAssociationCache,
  projectId: string,
  repo: ForgeRepo,
  number: number,
  sessionFor: (headBranch: string, number: number) => string | null,
): Promise<GithubPr | null> {
  let pr: GiteaPullRequest;
  try {
    pr = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`);
  } catch (error) {
    if (error instanceof ServiceError && error.code === "github_not_found") return null;
    throw error;
  }
  const headSha = pr.head?.sha ?? null;
  const [reviews, commits, status] = await Promise.all([
    client.paginate<GiteaReview>(`${giteaRepoBase(repo)}/pulls/${number}/reviews`, {}, 20),
    client.paginate<GiteaCommitItem>(`${giteaRepoBase(repo)}/pulls/${number}/commits`, {}, 4),
    headSha
      ? client
          .json<GiteaCombinedStatus>(
            `${giteaRepoBase(repo)}/commits/${encodeURIComponent(headSha)}/status`,
          )
          .catch((error) => {
            // A GC'd or deleted-fork head commit can return 404; propagate all other errors (5xx/429/401).
            if (error instanceof ServiceError && error.code === "github_not_found") return null;
            throw error;
          })
      : Promise.resolve(null),
  ]);
  const reviewers = [
    ...new Set(reviews.map((r) => giteaLogin(r.user)).filter(Boolean) as string[]),
  ];
  const assoc = await associations.resolveMany(repo, reviewers);
  const sameRepo = isSameRepoPrHead(pr.head, repo);
  // Only same-repository PRs may link to a session by head branch name; fork PRs still match by PR number.
  const sessionId = sessionFor(sameRepo ? (pr.head?.ref ?? "") : "", pr.number);
  return GithubPr.parse(
    toGiteaPr({
      projectId,
      pr,
      reviews,
      associations: assoc,
      commits,
      status,
      sessionId,
      headCrossRepository: !sameRepo,
    }),
  );
}

export async function giteaFetchPullRequests(
  client: GiteaClient,
  associations: GiteaAssociationCache,
  projectId: string,
  repo: ForgeRepo,
  numbers: number[],
  viewer: string | null,
  sessionFor: (headBranch: string, number: number) => string | null,
): Promise<Array<{ pr: GithubPr; viewer: string | null }>> {
  const unique = [...new Set(numbers)];
  if (unique.length === 0) return [];
  const out: Array<{ pr: GithubPr; viewer: string | null }> = [];
  const concurrency = 5;
  for (let i = 0; i < unique.length; i += concurrency) {
    const slice = unique.slice(i, i + concurrency);
    const settled = await Promise.all(
      slice.map((n) => fetchOnePr(client, associations, projectId, repo, n, sessionFor)),
    );
    for (const pr of settled) {
      if (pr) out.push({ pr, viewer });
    }
  }
  return out;
}

export async function giteaListOpenPrsForBranch(
  client: GiteaClient,
  repo: ForgeRepo,
  branch: string,
): Promise<Array<{ number: number; title: string; url: string }>> {
  const open = await client.paginate<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls`, {
    state: "open",
  });
  return open
    .filter((p) => p.head?.ref === branch && isSameRepoPrHead(p.head, repo))
    .map((p) => ({ number: p.number, title: p.title, url: p.html_url }));
}

export async function giteaCreatePr(
  client: GiteaClient,
  repo: ForgeRepo,
  input: { title: string; body: string; head: string; base: string; draft: boolean },
): Promise<{ number: number; url: string; title: string }> {
  const title =
    input.draft && !/^wip[:\s]/i.test(input.title) ? `WIP: ${input.title}` : input.title;
  const created = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls`, {
    method: "POST",
    body: {
      title,
      body: input.body,
      head: input.head,
      base: input.base,
    },
  });
  return { number: created.number, url: created.html_url, title: created.title };
}

export async function giteaUpdatePr(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
  input: { title?: string; body?: string; state?: "open" | "closed" },
): Promise<void> {
  await client.json(`${giteaRepoBase(repo)}/pulls/${number}`, {
    method: "PATCH",
    body: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.state !== undefined ? { state: input.state } : {}),
    },
  });
}

export async function giteaGetPrInfo(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
): Promise<PrInfo> {
  const pr = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`);
  const isDraft = Boolean(pr.draft || /^wip[:\s]/i.test(pr.title));
  const mergeableState = isDraft
    ? "draft"
    : pr.mergeable === true
      ? "clean"
      : pr.mergeable === false
        ? "dirty"
        : "unknown";
  return {
    body: pr.body ?? "",
    additions: pr.additions ?? 0,
    deletions: pr.deletions ?? 0,
    changedFiles: pr.changed_files ?? 0,
    headSha: pr.head?.sha ?? "",
    baseBranch: pr.base?.ref ?? repo.defaultBranch,
    mergeableState,
  };
}

export async function giteaListPrFiles(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
): Promise<GithubPrDiffFile[]> {
  const [files, diffText] = await Promise.all([
    client.paginate<GiteaChangedFile>(`${giteaRepoBase(repo)}/pulls/${number}/files`, {}, 60),
    client.text(`${giteaRepoBase(repo)}/pulls/${number}.diff`).catch(() => ""),
  ]);
  return combineGiteaPrFiles(files, diffText);
}

export async function giteaMergePr(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
  req: MergePrRequest,
): Promise<MergePrResponse> {
  await client.request(`${giteaRepoBase(repo)}/pulls/${number}/merge`, {
    method: "POST",
    body: {
      Do: req.method,
      ...(req.sha ? { head_commit_id: req.sha } : {}),
      ...(req.commitTitle ? { merge_title_field: req.commitTitle } : {}),
      ...(req.commitMessage ? { merge_message_field: req.commitMessage } : {}),
    },
  });
  const after = await client
    .json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`)
    .catch(() => null);
  return { merged: after?.merged ?? true, sha: after?.merge_commit_sha ?? null };
}

export async function giteaUpdatePrBranch(
  client: GiteaClient,
  providerName: string,
  repo: ForgeRepo,
  number: number,
  expectedHeadSha: string,
): Promise<void> {
  const pr = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`);
  if (pr.head?.sha && pr.head.sha !== expectedHeadSha) {
    throw new ServiceError(
      422,
      "github_validation",
      `${providerName}: PR #${number} head moved (${pr.head.sha.slice(0, 7)} != ${expectedHeadSha.slice(0, 7)})`,
    );
  }
  await client.request(`${giteaRepoBase(repo)}/pulls/${number}/update`, {
    method: "POST",
    query: { style: "merge" },
  });
}
