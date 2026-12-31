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
import { extractDiffPatchForKey, splitUnifiedDiff } from "./gitea-unified-diff";
import type { ForgeCompareFile, ForgeCompareResult } from "./types";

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

const MAX_PATCHLESS_BLOB_LOOKUPS = 20;

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function normalizePrFileStatus(status: string): string {
  switch (status.toLowerCase()) {
    case "deleted":
      return "removed";
    case "changed":
      return "modified";
    default:
      return status.toLowerCase();
  }
}

/**
 * Race-safe diff file list + hunk-only patches for `prDiffKey` on Gitea.
 * Verifies the PR's `head.sha`, `base.sha`, and `merge_base` before AND after reading
 * `/pulls/{n}/files` and `/pulls/{n}.diff`, returning `complete: false` if anything shifted
 * mid-read. Resolves blob SHAs at `expectedHeadSha` for binary/patchless files (up to 20).
 */
export async function giteaPrDiffFilesAt(
  client: GiteaClient,
  repo: ForgeRepo,
  number: number,
  expectedHeadSha: string,
): Promise<ForgeCompareResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pr1 = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`);
    if (pr1.head?.sha !== expectedHeadSha || !pr1.base?.sha) {
      return { aheadBy: 1, behindBy: 0, files: [], complete: false };
    }

    const [rawFiles, diffText] = await Promise.all([
      client.paginate<GiteaChangedFile>(`${giteaRepoBase(repo)}/pulls/${number}/files`, {}, 60),
      client.text(`${giteaRepoBase(repo)}/pulls/${number}.diff`),
    ]);

    const pr2 = await client.json<GiteaPullRequest>(`${giteaRepoBase(repo)}/pulls/${number}`);
    if (pr2.head?.sha !== expectedHeadSha) {
      return { aheadBy: 1, behindBy: 0, files: [], complete: false };
    }
    if (pr2.base?.sha !== pr1.base.sha || (pr2.merge_base ?? null) !== (pr1.merge_base ?? null)) {
      // Base moved mid-read while head stayed put: retry once for a clean snapshot.
      if (attempt === 0) continue;
      return { aheadBy: 1, behindBy: 0, files: [], complete: false };
    }

    if (rawFiles.length > 0 && !diffText.trim()) {
      return { aheadBy: 1, behindBy: 0, files: [], complete: false };
    }
    const sections = splitUnifiedDiff(diffText);
    const files: ForgeCompareFile[] = rawFiles.map((f) => {
      const section =
        sections.get(f.filename) ??
        (f.previous_filename ? sections.get(f.previous_filename) : undefined);
      const patch = section ? extractDiffPatchForKey(section) : null;
      return {
        path: f.filename,
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        status: normalizePrFileStatus(f.status),
        patch,
        sha: null,
      };
    });

    const patchless = files.filter((f) => f.patch === null);
    if (patchless.length > 0 && patchless.length <= MAX_PATCHLESS_BLOB_LOOKUPS) {
      for (const f of patchless) {
        if (f.status === "removed") continue;
        try {
          const meta = await client.json<{ sha?: string }>(
            `${giteaRepoBase(repo)}/contents/${encodePath(f.path)}`,
            { query: { ref: expectedHeadSha } },
          );
          if (meta.sha) f.sha = meta.sha;
        } catch (error) {
          if (error instanceof ServiceError && error.code === "github_not_found") continue;
          throw error;
        }
      }
    }

    const complete =
      (typeof pr1.changed_files !== "number" || rawFiles.length >= pr1.changed_files) &&
      rawFiles.length < 3000;
    return {
      aheadBy: rawFiles.length > 0 ? 1 : 0,
      behindBy: 0,
      files,
      complete,
    };
  }
  return { aheadBy: 1, behindBy: 0, files: [], complete: false };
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
