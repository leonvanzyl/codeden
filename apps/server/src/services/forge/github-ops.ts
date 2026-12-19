import type { ChecksState, ForgeRepo, GitHubPrRef, GithubLabelRequest } from "@codeden/contracts";
import { errorMessage } from "../errors";
import { VISION_BRANCH } from "../factory/github-port";
import type { GithubClient } from "../github/client";
import type { RestIssue } from "../github/diff";
import { authorAssociation } from "../github/graphql";
import { type ForgeActor, type ForgeCompareResult, revertTestResults } from "./types";

/** GitHub's compare API caps the `files` array at 300 entries. */
export const COMPARE_FILE_LIMIT = 300;

export async function githubLabelIssue(
  client: GithubClient,
  repo: ForgeRepo,
  number: number,
  req: GithubLabelRequest,
): Promise<RestIssue> {
  await client.run(async (o) => {
    if (req.add.length > 0) {
      await o.rest.issues.addLabels({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: number,
        labels: req.add,
      });
    }
    for (const name of req.remove) {
      try {
        await o.rest.issues.removeLabel({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: number,
          name,
        });
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
    }
  });
  return client.run(async (o) => {
    const res = await o.rest.issues.get({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: number,
    });
    return res.data as RestIssue;
  });
}

export async function githubIssueAuthor(
  client: GithubClient,
  repo: ForgeRepo,
  number: number,
): Promise<ForgeActor> {
  const data = await client.run(
    async (o) =>
      (await o.rest.issues.get({ owner: repo.owner, repo: repo.repo, issue_number: number })).data,
  );
  return {
    login: data.user?.login ?? null,
    association: authorAssociation(data.author_association),
  };
}

export function githubCommenters(
  client: GithubClient,
  repo: ForgeRepo,
  number: number,
  opts: { pr: boolean },
): Promise<ForgeActor[]> {
  return client.run(async (o) => {
    const page = { owner: repo.owner, repo: repo.repo, per_page: 100 } as const;
    const toActor = (c: {
      user?: { login: string } | null;
      author_association?: string | null;
    }) => ({
      login: c.user?.login ?? null,
      association: authorAssociation(c.author_association),
    });
    const conversation = await o.paginate(o.rest.issues.listComments, {
      ...page,
      issue_number: number,
    });
    if (!opts.pr) return conversation.map(toActor);
    const [reviews, inline] = await Promise.all([
      o.paginate(o.rest.pulls.listReviews, { ...page, pull_number: number }),
      o.paginate(o.rest.pulls.listReviewComments, { ...page, pull_number: number }),
    ]);
    return [...conversation, ...reviews, ...inline].map(toActor);
  });
}

export function githubChecksForCommit(
  client: GithubClient,
  repo: ForgeRepo,
  sha: string,
): Promise<{ state: ChecksState; failed: string[] }> {
  return client.run(async (o) => {
    const [combined, runs] = await Promise.all([
      o.rest.repos.getCombinedStatusForRef({ owner: repo.owner, repo: repo.repo, ref: sha }),
      o.rest.checks.listForRef({ owner: repo.owner, repo: repo.repo, ref: sha, per_page: 100 }),
    ]);
    const states: Array<{ name: string; state: "success" | "failure" | "pending" }> = [
      ...combined.data.statuses.map((s) => ({
        name: s.context,
        state:
          s.state === "success"
            ? ("success" as const)
            : s.state === "pending"
              ? ("pending" as const)
              : ("failure" as const),
      })),
      ...runs.data.check_runs.map((r) => ({
        name: r.name,
        state:
          r.status !== "completed"
            ? ("pending" as const)
            : ["success", "neutral", "skipped"].includes(r.conclusion ?? "")
              ? ("success" as const)
              : ("failure" as const),
      })),
    ];
    const failed = states.filter((s) => s.state === "failure").map((s) => s.name);
    if (states.length === 0) return { state: "none" as const, failed };
    if (failed.length > 0) return { state: "failure" as const, failed };
    if (states.some((s) => s.state === "pending")) return { state: "pending" as const, failed };
    return { state: "success" as const, failed };
  });
}

export function githubGetBranchHead(
  client: GithubClient,
  repo: ForgeRepo,
  branch: string,
): Promise<string> {
  return client.run(
    async (o) =>
      (await o.rest.repos.getBranch({ owner: repo.owner, repo: repo.repo, branch })).data.commit
        .sha,
  );
}

export async function githubMainShaAt(
  client: GithubClient,
  repo: ForgeRepo,
  branch: string,
  at: string,
): Promise<string | null> {
  const commits = await client.run(
    async (o) =>
      (
        await o.rest.repos.listCommits({
          owner: repo.owner,
          repo: repo.repo,
          sha: branch,
          until: at,
          per_page: 1,
        })
      ).data,
  );
  return commits[0]?.sha ?? null;
}

export async function githubCompareCommits(
  client: GithubClient,
  repo: ForgeRepo,
  base: string,
  head: string,
): Promise<ForgeCompareResult> {
  const data = await client.run(
    async (o) =>
      (
        await o.rest.repos.compareCommitsWithBasehead({
          owner: repo.owner,
          repo: repo.repo,
          basehead: `${base}...${head}`,
          per_page: 1,
        })
      ).data,
  );
  const listed = data.files ?? [];
  return {
    aheadBy: data.ahead_by,
    behindBy: data.behind_by,
    files: listed.map((f) => ({
      path: f.filename,
      ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
      status: f.status,
      patch: f.patch ?? null,
      sha: f.sha ?? null,
    })),
    complete: listed.length < COMPARE_FILE_LIMIT,
  };
}

export async function githubActionsAvailable(
  client: GithubClient,
  repo: ForgeRepo,
  log?: (message: string) => void,
): Promise<boolean | null> {
  try {
    return await client.run(async (o) => {
      const permissions = await o.rest.actions.getGithubActionsPermissionsRepository({
        owner: repo.owner,
        repo: repo.repo,
      });
      if (!permissions.data.enabled) return false;
      const workflows = await o.rest.actions.listRepoWorkflows({
        owner: repo.owner,
        repo: repo.repo,
        per_page: 100,
      });
      return workflows.data.workflows.some((w) => w.state === "active");
    });
  } catch (error) {
    log?.(`factory: reading the Actions settings: ${errorMessage(error)}`);
    return null;
  }
}

export function githubShareVision(
  client: GithubClient,
  repo: ForgeRepo,
  path: string,
  contents: string,
): Promise<GitHubPrRef | null> {
  const { owner, repo: name, defaultBranch } = repo;
  const ref = (pr: { number: number; html_url: string; title: string }): GitHubPrRef => ({
    number: pr.number,
    url: pr.html_url,
    state: "open",
    title: pr.title,
  });
  return client.run(async (o) => {
    const open = (
      await o.rest.pulls.list({
        owner,
        repo: name,
        head: `${owner}:${VISION_BRANCH}`,
        state: "open",
        per_page: 1,
      })
    ).data[0];
    const parentRef = open ? `heads/${VISION_BRANCH}` : `heads/${defaultBranch}`;
    const parent = (await o.rest.git.getRef({ owner, repo: name, ref: parentRef })).data.object.sha;
    const parentTree = (await o.rest.git.getCommit({ owner, repo: name, commit_sha: parent })).data
      .tree.sha;
    const tree = await o.rest.git.createTree({
      owner,
      repo: name,
      base_tree: parentTree,
      tree: [{ path, mode: "100644", type: "blob", content: contents }],
    });
    if (tree.data.sha === parentTree) return open ? ref(open) : null;
    const commit = await o.rest.git.createCommit({
      owner,
      repo: name,
      message: "docs: update the project vision\n\nSaved from the CodeDen vision editor.",
      tree: tree.data.sha,
      parents: [parent],
    });
    if (open) {
      await o.rest.git.updateRef({
        owner,
        repo: name,
        ref: `heads/${VISION_BRANCH}`,
        sha: commit.data.sha,
      });
      return ref(open);
    }
    await o.rest.git
      .createRef({ owner, repo: name, ref: `refs/heads/${VISION_BRANCH}`, sha: commit.data.sha })
      .catch(() =>
        o.rest.git.updateRef({
          owner,
          repo: name,
          ref: `heads/${VISION_BRANCH}`,
          sha: commit.data.sha,
          force: true,
        }),
      );
    const pr = await o.rest.pulls.create({
      owner,
      repo: name,
      head: VISION_BRANCH,
      base: defaultBranch,
      title: "Update the project vision",
      body: `Commits \`${path}\`, saved from the CodeDen vision editor. The factory reads the vision from the local checkout right away; merging this shares it with agent worktrees, which start from \`${defaultBranch}\`.`,
    });
    return ref(pr.data);
  });
}

export function githubRevertMerge(
  client: GithubClient,
  repo: ForgeRepo,
  merge: { sha: string; prNumber: number; title: string },
): Promise<GitHubPrRef | null> {
  const { owner, repo: name, defaultBranch } = repo;
  return client.run(async (o) => {
    const head = (await o.rest.git.getRef({ owner, repo: name, ref: `heads/${defaultBranch}` }))
      .data.object.sha;
    if (head !== merge.sha) return null;
    const commit = (await o.rest.git.getCommit({ owner, repo: name, commit_sha: merge.sha })).data;
    const parent = commit.parents[0]?.sha;
    if (!parent || commit.parents.length !== 1) return null;
    const parentTree = (await o.rest.git.getCommit({ owner, repo: name, commit_sha: parent })).data
      .tree.sha;
    const revert = await o.rest.git.createCommit({
      owner,
      repo: name,
      message: `Revert "${merge.title}" (#${merge.prNumber})\n\nAutomatic revert by the CodeDen factory: CI on ${defaultBranch} failed after the merge.`,
      tree: parentTree,
      parents: [merge.sha],
    });
    const branch = `codeden/revert-${merge.prNumber}-${merge.sha.slice(0, 7)}`;
    await o.rest.git.createRef({
      owner,
      repo: name,
      ref: `refs/heads/${branch}`,
      sha: revert.data.sha,
    });
    const pr = await o.rest.pulls.create({
      owner,
      repo: name,
      head: branch,
      base: defaultBranch,
      title: `Revert "${merge.title}"`,
      body: `Reverts #${merge.prNumber} (${merge.sha}).\n\nCI on \`${defaultBranch}\` failed after the merge, so the CodeDen factory opened this revert and paused its loop. It merges first, once its own CI is green; the loop resumes when \`${defaultBranch}\` is green again.\n\n${revertTestResults(defaultBranch, merge.prNumber)}`,
    });
    return { number: pr.data.number, url: pr.data.html_url, state: "open", title: pr.data.title };
  });
}

export function githubRevertMatches(
  client: GithubClient,
  repo: ForgeRepo,
  revert: { headSha: string; mergeSha: string },
): Promise<boolean> {
  return client.run(async (o) => {
    const head = (
      await o.rest.git.getCommit({
        owner: repo.owner,
        repo: repo.repo,
        commit_sha: revert.headSha,
      })
    ).data;
    if (head.parents.length !== 1 || head.parents[0]?.sha !== revert.mergeSha) return false;
    const merge = (
      await o.rest.git.getCommit({
        owner: repo.owner,
        repo: repo.repo,
        commit_sha: revert.mergeSha,
      })
    ).data;
    const parent = merge.parents[0]?.sha;
    if (!parent || merge.parents.length !== 1) return false;
    const before = (
      await o.rest.git.getCommit({ owner: repo.owner, repo: repo.repo, commit_sha: parent })
    ).data;
    return head.tree.sha === before.tree.sha;
  });
}
