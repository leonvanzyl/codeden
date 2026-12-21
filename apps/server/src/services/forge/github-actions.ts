import { ForgeCiArtifact, ForgeCiJob, ForgeCiRun, type ForgeRepo } from "@codeden/contracts";
import { ServiceError } from "../errors";
import type { GithubClient } from "../github/client";
import type { ForgeBranchCiPolicy } from "./types";

const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;

/** List GitHub Actions workflow runs for a repository. */
export function githubListCiRuns(
  client: GithubClient,
  repo: ForgeRepo,
  opts: { branch?: string; headSha?: string; status?: string; limit?: number } = {},
): Promise<ForgeCiRun[]> {
  const perPage = Math.max(1, Math.min(opts.limit ?? 20, 50));
  return client.run(async (o) => {
    const res = await o.rest.actions.listWorkflowRunsForRepo({
      owner: repo.owner,
      repo: repo.repo,
      per_page: perPage,
      ...(opts.branch ? { branch: opts.branch } : {}),
      ...(opts.headSha ? { head_sha: opts.headSha } : {}),
      ...(opts.status ? { status: opts.status as never } : {}),
    });
    return res.data.workflow_runs.map((r) =>
      ForgeCiRun.parse({
        id: r.id,
        runNumber: r.run_number ?? null,
        attempt: r.run_attempt && r.run_attempt > 0 ? r.run_attempt : null,
        name: r.display_title?.trim() || r.name?.trim() || r.path || `Run #${r.id}`,
        path: r.path ?? null,
        event: r.event ?? null,
        headBranch: r.head_branch ?? null,
        headSha: r.head_sha ?? null,
        status: r.status ?? "unknown",
        conclusion: r.conclusion ?? null,
        url: r.html_url ?? null,
        createdAt: r.created_at ?? null,
        startedAt: r.run_started_at ?? null,
        completedAt: r.status === "completed" ? (r.updated_at ?? null) : null,
        updatedAt: r.updated_at ?? null,
      }),
    );
  });
}

/** List GitHub Actions jobs and individual steps for a workflow run. */
export function githubListCiJobs(
  client: GithubClient,
  repo: ForgeRepo,
  runId: number,
): Promise<ForgeCiJob[]> {
  return client.run(async (o) => {
    const res = await o.rest.actions.listJobsForWorkflowRun({
      owner: repo.owner,
      repo: repo.repo,
      run_id: runId,
      per_page: 100,
    });
    return res.data.jobs.map((j) =>
      ForgeCiJob.parse({
        id: j.id,
        runId: j.run_id || runId,
        name: j.name || `Job #${j.id}`,
        status: j.status,
        conclusion: j.conclusion ?? null,
        url: j.html_url ?? null,
        runnerName: j.runner_name ?? null,
        startedAt: j.started_at ?? null,
        completedAt: j.completed_at ?? null,
        steps: (j.steps ?? []).map((s) => ({
          number: s.number,
          name: s.name,
          status: s.status,
          conclusion: s.conclusion ?? null,
          startedAt: s.started_at ?? null,
          completedAt: s.completed_at ?? null,
        })),
      }),
    );
  });
}

/** Download plain-text execution logs for one GitHub Actions job. */
export function githubGetCiJobLogs(
  client: GithubClient,
  repo: ForgeRepo,
  jobId: number,
  opts: { maxBytes?: number } = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  return client.run(async (o) => {
    const res = await o.rest.actions.downloadJobLogsForWorkflowRun({
      owner: repo.owner,
      repo: repo.repo,
      job_id: jobId,
    });
    const raw = res.data as unknown;
    const buf =
      typeof raw === "string"
        ? Buffer.from(raw, "utf8")
        : Buffer.isBuffer(raw)
          ? raw
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw)
            : Buffer.from(String(raw ?? ""), "utf8");
    if (buf.byteLength > maxBytes) {
      // Keep the tail of oversized logs, which contains the failure output.
      return buf.subarray(buf.byteLength - maxBytes).toString("utf8");
    }
    return buf.toString("utf8");
  });
}

/** List workflow artifacts produced by a GitHub Actions run. */
export function githubListCiArtifacts(
  client: GithubClient,
  repo: ForgeRepo,
  runId: number,
): Promise<ForgeCiArtifact[]> {
  return client.run(async (o) => {
    const res = await o.rest.actions.listWorkflowRunArtifacts({
      owner: repo.owner,
      repo: repo.repo,
      run_id: runId,
      per_page: 100,
    });
    return res.data.artifacts.map((a) =>
      ForgeCiArtifact.parse({
        id: a.id,
        name: a.name,
        sizeBytes: Math.max(0, Math.trunc(a.size_in_bytes ?? 0)),
        expired: Boolean(a.expired),
        createdAt: a.created_at ?? null,
        expiresAt: a.expires_at ?? null,
      }),
    );
  });
}

/** Download a GitHub Actions artifact zip with a hard byte limit. */
export function githubDownloadCiArtifact(
  client: GithubClient,
  repo: ForgeRepo,
  artifactId: number,
  opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
  return client.run(async (o) => {
    const res = await o.rest.actions.downloadArtifact({
      owner: repo.owner,
      repo: repo.repo,
      artifact_id: artifactId,
      archive_format: "zip",
    });
    const raw = res.data as unknown;
    const buf = Buffer.isBuffer(raw)
      ? raw
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : typeof raw === "string"
          ? Buffer.from(raw, "binary")
          : Buffer.alloc(0);
    if (buf.byteLength > maxBytes) {
      throw new ServiceError(413, "too_large", `GitHub artifact exceeds ${maxBytes} byte limit`);
    }
    return buf;
  });
}

/** Rerun a specific job, all failed jobs, or the entire GitHub Actions workflow run. */
export async function githubRerunCi(
  client: GithubClient,
  repo: ForgeRepo,
  runId: number,
  opts: { jobId?: number; failedOnly?: boolean } = {},
): Promise<void> {
  await client.run(async (o) => {
    if (opts.jobId !== undefined) {
      await o.rest.actions.reRunJobForWorkflowRun({
        owner: repo.owner,
        repo: repo.repo,
        job_id: opts.jobId,
      });
      return;
    }
    if (opts.failedOnly === false) {
      await o.rest.actions.reRunWorkflow({
        owner: repo.owner,
        repo: repo.repo,
        run_id: runId,
      });
      return;
    }
    await o.rest.actions.reRunWorkflowFailedJobs({
      owner: repo.owner,
      repo: repo.repo,
      run_id: runId,
    });
  });
}

/** Read GitHub branch protections / rulesets and active workflow YAML files for `branch`. */
export async function githubBranchCiPolicy(
  client: GithubClient,
  repo: ForgeRepo,
  branch: string,
): Promise<ForgeBranchCiPolicy> {
  const { owner, repo: name } = repo;
  return client.run(async (o) => {
    const { data: base } = await o.rest.repos.getBranch({ owner, repo: name, branch });
    if (base.protection?.required_status_checks?.contexts?.length) return "required" as const;
    if (base.protected) {
      const { data: rules, headers } = await o.request(
        "GET /repos/{owner}/{repo}/rules/branches/{branch}",
        { owner, repo: name, branch, per_page: 100 },
      );
      if (
        rules.some((r) => ["required_status_checks", "workflows", "code_scanning"].includes(r.type))
      )
        return "required" as const;
      if (headers.link?.includes('rel="next"')) return "unknown" as const;
    }
    const listing = await o.rest.actions
      .listRepoWorkflows({ owner, repo: name, per_page: 100 })
      .catch(() => null);
    if (!listing) {
      // A fine-grained token may read contents but not Actions. A complete
      // tree with no workflow directory is still conclusive on a new repo.
      const tree = await o.rest.git.getTree({
        owner,
        repo: name,
        tree_sha: base.commit.commit.tree.sha,
      });
      if (tree.data.truncated) return "unknown" as const;
      const github = tree.data.tree.find((t) => t.path === ".github");
      if (!github) return "absent" as const;
      if (!github.sha || github.type !== "tree") return "unknown" as const;
      const folder = await o.rest.git.getTree({ owner, repo: name, tree_sha: github.sha });
      return folder.data.truncated || folder.data.tree.some((t) => t.path === "workflows")
        ? ("unknown" as const)
        : ("absent" as const);
    }
    const { data } = listing;
    if (data.total_count > data.workflows.length) return "unknown" as const;
    const active = data.workflows.filter((w) => w.state === "active");
    if (active.length > 12) return "unknown" as const;
    const sources: string[] = [];
    for (const w of active) {
      const { data: file } = await o.rest.repos.getContent({
        owner,
        repo: name,
        path: w.path,
        ref: base.commit.sha,
      });
      if (!("content" in file) || file.encoding !== "base64") return "unknown" as const;
      sources.push(Buffer.from(file.content, "base64").toString());
    }
    return sources;
  });
}
