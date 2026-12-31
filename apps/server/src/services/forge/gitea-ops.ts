import { extname } from "node:path";
import { type ForgeRepo, forgeRawBlobUrl, type GitHubPrRef } from "@codeden/contracts";
import { errorMessage, ServiceError } from "../errors";
import { VISION_BRANCH } from "../factory/github-port";
import {
  EVIDENCE_BRANCH,
  type EvidenceFile,
  evidenceFileNames,
  type PublishedEvidence,
  safeFileName,
} from "../github/evidence";
import type { GiteaClient } from "./gitea-client";
import { type GiteaPullRequest, isSameRepoPrHead } from "./gitea-diff";
import { giteaRepoBase as repoBase } from "./gitea-meta";
import { type ForgeCompareFile, type ForgeCompareResult, revertTestResults } from "./types";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** Ensure `branch` exists on the Gitea repository, creating it from `fromBranch` when missing. */
async function ensureBranch(
  client: GiteaClient,
  repo: ForgeRepo,
  branch: string,
  fromRef: string,
): Promise<void> {
  try {
    await client.json(`${repoBase(repo)}/branches/${encodeURIComponent(branch)}`);
    return;
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "github_not_found") throw error;
  }
  await client.json(`${repoBase(repo)}/branches`, {
    method: "POST",
    body: { new_branch_name: branch, old_ref_name: fromRef, old_branch_name: fromRef },
  });
}

/**
 * Commit evidence files to `codeden/evidence` on Gitea using the batch Contents API
 * (`POST /repos/{owner}/{repo}/contents`), falling back to per-file creation on older Gitea.
 */
export async function giteaCommitEvidence(
  client: GiteaClient,
  repo: ForgeRepo,
  folder: string,
  files: EvidenceFile[],
  message: string,
): Promise<{ commitSha: string; files: PublishedEvidence[] }> {
  const fileNames = evidenceFileNames(files.map((f) => f.name));
  const entries = files.map((file, i) => {
    const fileName = fileNames[i] ?? safeFileName(file.name);
    return { ...file, path: `${folder}/${fileName}`, fileName };
  });

  await ensureBranch(client, repo, EVIDENCE_BRANCH, repo.defaultBranch);

  const commitMessage = /\[skip ci\]/i.test(message) ? message : `${message}\n\n[skip ci]`;
  const existingSha = async (path: string): Promise<string | null> => {
    try {
      const res = await client.json<{ sha?: string }>(
        `${repoBase(repo)}/contents/${encodePath(path)}`,
        {
          query: { ref: EVIDENCE_BRANCH },
        },
      );
      return res.sha ?? null;
    } catch (error) {
      if (error instanceof ServiceError && error.code === "github_not_found") return null;
      throw error;
    }
  };
  const buildOps = async (checkExisting: boolean) =>
    Promise.all(
      entries.map(async (e) => {
        const sha = checkExisting ? await existingSha(e.path) : null;
        return sha
          ? {
              operation: "update" as const,
              path: e.path,
              content: e.bytes.toString("base64"),
              sha,
            }
          : {
              operation: "create" as const,
              path: e.path,
              content: e.bytes.toString("base64"),
            };
      }),
    );

  let commitSha: string | null = null;
  try {
    const res = await client.json<{ commit?: { sha?: string } }>(`${repoBase(repo)}/contents`, {
      method: "POST",
      body: {
        branch: EVIDENCE_BRANCH,
        message: commitMessage,
        files: await buildOps(false),
      },
    });
    commitSha = res.commit?.sha ?? null;
  } catch (error) {
    const code = error instanceof ServiceError ? error.code : null;
    if (code === "github_validation") {
      // Retry after a partial upload: update files that already exist on the evidence branch.
      const res = await client.json<{ commit?: { sha?: string } }>(`${repoBase(repo)}/contents`, {
        method: "POST",
        body: {
          branch: EVIDENCE_BRANCH,
          message: commitMessage,
          files: await buildOps(true),
        },
      });
      commitSha = res.commit?.sha ?? null;
    } else if (code === "github_not_found" || code === "github_not_allowed") {
      // Older Gitea (< 1.19) lacks the batch `/contents` endpoint: fall back to per-file POST/PUT.
      for (const e of entries) {
        const sha = await existingSha(e.path);
        const res = await client.json<{ commit?: { sha?: string } }>(
          `${repoBase(repo)}/contents/${encodePath(e.path)}`,
          {
            method: sha ? "PUT" : "POST",
            body: {
              branch: EVIDENCE_BRANCH,
              message: commitMessage,
              content: e.bytes.toString("base64"),
              ...(sha ? { sha } : {}),
            },
          },
        );
        commitSha = res.commit?.sha ?? commitSha;
      }
    } else {
      throw error;
    }
  }

  if (!commitSha) {
    const branch = await client.json<{ commit?: { id?: string } }>(
      `${repoBase(repo)}/branches/${encodeURIComponent(EVIDENCE_BRANCH)}`,
    );
    commitSha = branch.commit?.id ?? "";
  }

  return {
    commitSha,
    files: entries.map((e) => ({
      name: e.fileName,
      path: e.path,
      url: forgeRawBlobUrl(repo, commitSha, e.path),
      isImage: IMAGE_EXTENSIONS.has(extname(e.fileName).toLowerCase()),
      caption: e.caption,
    })),
  };
}

/**
 * Compare `base...head` using Gitea's `GET /repos/{owner}/{repo}/compare/{base}...{head}`.
 * Real Gitea returns `{ total_commits, commits: [{ sha, files?: [{ filename, status }] }] }`
 * without top-level `files`, patches, or blob SHAs. Marks `complete: false` whenever commits
 * are truncated, file metadata is missing, or renames occurred (no `previous_filename`), and
 * leaves `patch: null` / `sha: null` so `diffKeyAt` never reuses approvals across head changes.
 */
export async function giteaCompareCommits(
  client: GiteaClient,
  repo: ForgeRepo,
  base: string,
  head: string,
): Promise<ForgeCompareResult> {
  interface GiteaCompareResponse {
    total_commits?: number;
    commits?: Array<{
      sha?: string;
      files?: Array<{ filename?: string; status?: string }> | null;
    }>;
  }
  const spec = `${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  const data = await client.json<GiteaCompareResponse>(`${repoBase(repo)}/compare/${spec}`);
  const commits = Array.isArray(data.commits) ? data.commits : [];
  const aheadBy = data.total_commits ?? commits.length;
  if (aheadBy === 0) {
    return { aheadBy: 0, behindBy: 0, files: [], complete: true };
  }

  let complete = commits.length >= aheadBy;
  const byPath = new Map<string, ForgeCompareFile>();
  for (const commit of commits) {
    if (!Array.isArray(commit.files)) {
      complete = false;
      continue;
    }
    for (const f of commit.files) {
      if (!f.filename) continue;
      const status = f.status === "deleted" ? "removed" : (f.status ?? "modified");
      if (status === "renamed") complete = false;
      if (!byPath.has(f.filename)) {
        byPath.set(f.filename, {
          path: f.filename,
          status,
          patch: null,
          sha: null,
        });
      }
    }
  }
  const files = [...byPath.values()];
  if (files.length === 0) complete = false;
  return {
    aheadBy,
    behindBy: 0,
    files,
    complete: complete && files.length < 300,
  };
}

/**
 * Whether Gitea Actions can run on the repository: `has_actions` enabled AND at least one
 * workflow file exists under `.gitea/workflows` or `.github/workflows`.
 */
export async function giteaActionsAvailable(
  client: GiteaClient,
  repo: ForgeRepo,
  log?: (message: string) => void,
): Promise<boolean | null> {
  try {
    const info = await client.json<{ has_actions?: boolean }>(repoBase(repo));
    if (info.has_actions === false) return false;
    for (const dir of [".gitea/workflows", ".github/workflows"]) {
      try {
        const entries = await client.json<Array<{ name?: string; type?: string }>>(
          `${repoBase(repo)}/contents/${encodePath(dir)}`,
          { query: { ref: repo.defaultBranch } },
        );
        if (
          Array.isArray(entries) &&
          entries.some((e) => e.type === "file" && /\.ya?ml$/i.test(e.name ?? ""))
        ) {
          return true;
        }
      } catch (error) {
        if (error instanceof ServiceError && error.code === "github_not_found") continue;
        throw error;
      }
    }
    return false;
  } catch (error) {
    log?.(`factory: reading Gitea Actions status: ${errorMessage(error)}`);
    return null;
  }
}

/** Commit the vision file to `codeden/vision` and open or update its PR on Gitea. */
export async function giteaShareVision(
  client: GiteaClient,
  repo: ForgeRepo,
  path: string,
  contents: string,
): Promise<GitHubPrRef | null> {
  const openPrs = await client.paginate<GiteaPullRequest>(`${repoBase(repo)}/pulls`, {
    state: "open",
  });
  const open = openPrs.find((p) => p.head?.ref === VISION_BRANCH && isSameRepoPrHead(p.head, repo));

  if (!open) {
    // Delete stale branch from an earlier merged/closed vision PR, then branch fresh from default.
    await client
      .request(`${repoBase(repo)}/branches/${encodeURIComponent(VISION_BRANCH)}`, {
        method: "DELETE",
      })
      .catch(() => undefined);
    await ensureBranch(client, repo, VISION_BRANCH, repo.defaultBranch);
  }

  let existing: { sha: string; content?: string } | null = null;
  try {
    const file = await client.json<{ sha?: string; content?: string }>(
      `${repoBase(repo)}/contents/${encodePath(path)}`,
      { query: { ref: VISION_BRANCH } },
    );
    if (file.sha) existing = { sha: file.sha, content: file.content };
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "github_not_found") throw error;
  }

  const encoded = Buffer.from(contents, "utf8").toString("base64");
  if (existing?.content && existing.content.replace(/\s+/g, "") === encoded) {
    return open
      ? { number: open.number, url: open.html_url, state: "open", title: open.title }
      : null;
  }

  const message = "docs: update the project vision\n\nSaved from the CodeDen vision editor.";
  if (existing) {
    await client.json(`${repoBase(repo)}/contents/${encodePath(path)}`, {
      method: "PUT",
      body: { branch: VISION_BRANCH, content: encoded, sha: existing.sha, message },
    });
  } else {
    await client.json(`${repoBase(repo)}/contents/${encodePath(path)}`, {
      method: "POST",
      body: { branch: VISION_BRANCH, content: encoded, message },
    });
  }

  if (open) {
    return { number: open.number, url: open.html_url, state: "open", title: open.title };
  }

  const pr = await client.json<{ number: number; html_url: string; title: string }>(
    `${repoBase(repo)}/pulls`,
    {
      method: "POST",
      body: {
        head: VISION_BRANCH,
        base: repo.defaultBranch,
        title: "Update the project vision",
        body: `Commits \`${path}\`, saved from the CodeDen vision editor. The factory reads the vision from the local checkout right away; merging this shares it with agent worktrees, which start from \`${repo.defaultBranch}\`.`,
      },
    },
  );
  return { number: pr.number, url: pr.html_url, state: "open", title: pr.title };
}

interface GiteaGitCommit {
  sha?: string;
  parents?: Array<{ sha?: string }>;
  commit?: { tree?: { sha?: string } };
}

/**
 * Whether `headSha` is exactly the inverse of squash merge `mergeSha` by tree comparison.
 */
export async function giteaRevertMatches(
  client: GiteaClient,
  repo: ForgeRepo,
  revert: { headSha: string; mergeSha: string },
): Promise<boolean> {
  const head = await client.json<GiteaGitCommit>(
    `${repoBase(repo)}/git/commits/${encodeURIComponent(revert.headSha)}`,
  );
  if (head.parents?.length !== 1 || head.parents[0]?.sha !== revert.mergeSha) return false;
  const merge = await client.json<GiteaGitCommit>(
    `${repoBase(repo)}/git/commits/${encodeURIComponent(revert.mergeSha)}`,
  );
  const parentSha = merge.parents?.[0]?.sha;
  if (!parentSha || merge.parents?.length !== 1) return false;
  const before = await client.json<GiteaGitCommit>(
    `${repoBase(repo)}/git/commits/${encodeURIComponent(parentSha)}`,
  );
  const headTree = head.commit?.tree?.sha;
  const beforeTree = before.commit?.tree?.sha;
  return Boolean(headTree && beforeTree && headTree === beforeTree);
}

interface GiteaTreeResponse {
  truncated?: boolean;
  tree?: Array<{ path?: string; mode?: string; type?: string; sha?: string }>;
}

/**
 * Open a revert PR on Gitea when `merge.sha` is still the head of `defaultBranch` and is a
 * single-parent squash merge. Diffs recursive git trees of `parentSha` and `merge.sha` so every
 * added/removed/modified regular file is restored verbatim. Bails out (`null`) if either tree is
 * truncated or any changed entry is non-`100644` (executable, symlink, submodule), since Gitea's
 * Contents API cannot preserve special modes (an agent with git handles those).
 */
export async function giteaRevertMerge(
  client: GiteaClient,
  repo: ForgeRepo,
  merge: { sha: string; prNumber: number; title: string },
): Promise<GitHubPrRef | null> {
  const branchInfo = await client.json<{ commit?: { id?: string } }>(
    `${repoBase(repo)}/branches/${encodeURIComponent(repo.defaultBranch)}`,
  );
  if (branchInfo.commit?.id !== merge.sha) return null;

  const commit = await client.json<GiteaGitCommit>(
    `${repoBase(repo)}/git/commits/${encodeURIComponent(merge.sha)}`,
  );
  const parentSha = commit.parents?.[0]?.sha;
  if (!parentSha || commit.parents?.length !== 1) return null;

  const [parentTreeRes, mergeTreeRes] = await Promise.all([
    client.json<GiteaTreeResponse>(`${repoBase(repo)}/git/trees/${encodeURIComponent(parentSha)}`, {
      query: { recursive: true },
    }),
    client.json<GiteaTreeResponse>(`${repoBase(repo)}/git/trees/${encodeURIComponent(merge.sha)}`, {
      query: { recursive: true },
    }),
  ]);
  if (parentTreeRes.truncated || mergeTreeRes.truncated) return null;

  type Leaf = { mode: string; type: string; sha: string };
  const toMap = (res: GiteaTreeResponse): Map<string, Leaf> => {
    const m = new Map<string, Leaf>();
    for (const entry of res.tree ?? []) {
      if (!entry.path || !entry.sha || entry.type === "tree") continue;
      m.set(entry.path, {
        mode: entry.mode ?? "",
        type: entry.type ?? "",
        sha: entry.sha,
      });
    }
    return m;
  };
  const parentMap = toMap(parentTreeRes);
  const mergeMap = toMap(mergeTreeRes);
  const paths = new Set([...parentMap.keys(), ...mergeMap.keys()]);

  const operations: Array<{
    operation: "create" | "update" | "delete";
    path: string;
    content?: string;
    sha?: string;
  }> = [];

  const readBlob = async (sha: string): Promise<string | null> => {
    const blob = await client.json<{ content?: string }>(
      `${repoBase(repo)}/git/blobs/${encodeURIComponent(sha)}`,
    );
    return blob.content !== undefined ? blob.content.replace(/\s+/g, "") : null;
  };

  for (const path of paths) {
    const before = parentMap.get(path);
    const after = mergeMap.get(path);
    if (before && after && before.sha === after.sha && before.mode === after.mode) continue;
    // Bail out on executable files, symlinks, or submodules so `giteaRevertMatches` stays exact.
    if (before && (before.type !== "blob" || before.mode !== "100644")) return null;
    if (after && (after.type !== "blob" || after.mode !== "100644")) return null;

    if (!before && after) {
      operations.push({ operation: "delete", path, sha: after.sha });
    } else if (before && !after) {
      const content = await readBlob(before.sha);
      if (content === null) return null;
      operations.push({ operation: "create", path, content });
    } else if (before && after) {
      const content = await readBlob(before.sha);
      if (content === null) return null;
      operations.push({ operation: "update", path, content, sha: after.sha });
    }
  }
  if (operations.length === 0) return null;

  const branch = `codeden/revert-${merge.prNumber}-${merge.sha.slice(0, 7)}`;
  await ensureBranch(client, repo, branch, merge.sha);

  await client.json(`${repoBase(repo)}/contents`, {
    method: "POST",
    body: {
      branch,
      message: `Revert "${merge.title}" (#${merge.prNumber})\n\nAutomatic revert by the CodeDen factory: CI on ${repo.defaultBranch} failed after the merge.`,
      files: operations,
    },
  });

  const pr = await client.json<{ number: number; html_url: string; title: string }>(
    `${repoBase(repo)}/pulls`,
    {
      method: "POST",
      body: {
        head: branch,
        base: repo.defaultBranch,
        title: `Revert "${merge.title}"`,
        body: `Reverts #${merge.prNumber} (${merge.sha}).\n\nCI on \`${repo.defaultBranch}\` failed after the merge, so the CodeDen factory opened this revert and paused its loop. It merges first, once its own CI is green; the loop resumes when \`${repo.defaultBranch}\` is green again.\n\n${revertTestResults(repo.defaultBranch, merge.prNumber)}`,
      },
    },
  );
  return { number: pr.number, url: pr.html_url, state: "open", title: pr.title };
}
