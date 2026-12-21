import { ForgeCiArtifact, ForgeCiJob, ForgeCiRun, type ForgeRepo } from "@codeden/contracts";
import type { GiteaClient } from "./gitea-client";
import { normalizeGiteaTimestamp } from "./gitea-diff";
import { giteaRepoBase as repoBase } from "./gitea-meta";

const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;

interface RawGiteaRun {
  id: number;
  run_number?: number | null;
  run_attempt?: number | null;
  display_title?: string | null;
  path?: string | null;
  event?: string | null;
  head_branch?: string | null;
  head_sha?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  updated_at?: string | null;
}

interface RawGiteaStep {
  number?: number | null;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

interface RawGiteaJob {
  id: number;
  run_id?: number | null;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  runner_name?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: RawGiteaStep[] | null;
}

interface RawGiteaArtifact {
  id: number;
  name?: string | null;
  size_in_bytes?: number | null;
  expired?: boolean | null;
  created_at?: string | null;
  expires_at?: string | null;
}

/** List Gitea Actions workflow runs (`GET /repos/{owner}/{repo}/actions/runs`). */
export async function giteaListCiRuns(
  client: GiteaClient,
  repo: ForgeRepo,
  opts: { branch?: string; headSha?: string; status?: string; limit?: number } = {},
): Promise<ForgeCiRun[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
  const res = await client.json<{ workflow_runs?: RawGiteaRun[] | null }>(
    `${repoBase(repo)}/actions/runs`,
    {
      query: {
        ...(opts.branch ? { branch: opts.branch } : {}),
        ...(opts.headSha ? { head_sha: opts.headSha } : {}),
        ...(opts.status ? { status: opts.status } : {}),
        limit,
      },
    },
  );
  const runs = Array.isArray(res?.workflow_runs) ? res.workflow_runs : [];
  return runs.map((r) =>
    ForgeCiRun.parse({
      id: r.id,
      runNumber: typeof r.run_number === "number" ? r.run_number : null,
      attempt: typeof r.run_attempt === "number" && r.run_attempt > 0 ? r.run_attempt : null,
      name: r.display_title?.trim() || r.path?.trim() || `Run #${r.id}`,
      path: r.path ?? null,
      event: r.event ?? null,
      headBranch: r.head_branch ?? null,
      headSha: r.head_sha ?? null,
      status: r.status ?? "unknown",
      conclusion: r.conclusion || null,
      url: r.html_url ?? null,
      createdAt: normalizeGiteaTimestamp(r.created_at),
      startedAt: normalizeGiteaTimestamp(r.started_at),
      completedAt: normalizeGiteaTimestamp(r.completed_at),
      updatedAt: normalizeGiteaTimestamp(r.updated_at),
    }),
  );
}

/** List jobs and individual step details for a Gitea Actions run. */
export async function giteaListCiJobs(
  client: GiteaClient,
  repo: ForgeRepo,
  runId: number,
): Promise<ForgeCiJob[]> {
  const res = await client.json<{ jobs?: RawGiteaJob[] | null }>(
    `${repoBase(repo)}/actions/runs/${runId}/jobs`,
    { query: { limit: 50 } },
  );
  const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
  return jobs.map((j) =>
    ForgeCiJob.parse({
      id: j.id,
      runId: typeof j.run_id === "number" && j.run_id > 0 ? j.run_id : runId,
      name: j.name?.trim() || `Job #${j.id}`,
      status: j.status ?? "unknown",
      conclusion: j.conclusion || null,
      url: j.html_url ?? null,
      runnerName: j.runner_name || null,
      startedAt: normalizeGiteaTimestamp(j.started_at),
      completedAt: normalizeGiteaTimestamp(j.completed_at),
      steps: (Array.isArray(j.steps) ? j.steps : []).map((s, idx) => ({
        number: typeof s.number === "number" && s.number >= 0 ? s.number : idx + 1,
        name: s.name?.trim() || `Step ${idx + 1}`,
        status: s.status ?? "unknown",
        conclusion: s.conclusion || null,
        startedAt: normalizeGiteaTimestamp(s.started_at),
        completedAt: normalizeGiteaTimestamp(s.completed_at),
      })),
    }),
  );
}

/** Download plain-text execution logs for one Gitea Actions job. */
export async function giteaGetCiJobLogs(
  client: GiteaClient,
  repo: ForgeRepo,
  jobId: number,
  opts: { maxBytes?: number } = {},
): Promise<string> {
  const bytes = await client.download(`${repoBase(repo)}/actions/jobs/${jobId}/logs`, {
    maxBytes: opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES,
    tail: true,
    accept: "text/plain, */*",
  });
  return bytes.toString("utf8");
}

/** List workflow artifacts produced by a Gitea Actions run. */
export async function giteaListCiArtifacts(
  client: GiteaClient,
  repo: ForgeRepo,
  runId: number,
): Promise<ForgeCiArtifact[]> {
  const res = await client.json<{ artifacts?: RawGiteaArtifact[] | null }>(
    `${repoBase(repo)}/actions/runs/${runId}/artifacts`,
  );
  const artifacts = Array.isArray(res?.artifacts) ? res.artifacts : [];
  return artifacts.map((a) =>
    ForgeCiArtifact.parse({
      id: a.id,
      name: a.name?.trim() || `artifact-${a.id}`,
      sizeBytes: Math.max(0, Math.trunc(a.size_in_bytes ?? 0)),
      expired: Boolean(a.expired),
      createdAt: normalizeGiteaTimestamp(a.created_at),
      expiresAt: normalizeGiteaTimestamp(a.expires_at),
    }),
  );
}

/** Download a Gitea Actions artifact zip (handles 302 blob redirect without leaking tokens). */
export function giteaDownloadCiArtifact(
  client: GiteaClient,
  repo: ForgeRepo,
  artifactId: number,
  opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  return client.download(`${repoBase(repo)}/actions/artifacts/${artifactId}/zip`, {
    maxBytes: opts.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES,
    accept: "application/zip, application/octet-stream, */*",
  });
}

/** Rerun a specific job, all failed jobs, or the entire Gitea Actions workflow run. */
export async function giteaRerunCi(
  client: GiteaClient,
  repo: ForgeRepo,
  runId: number,
  opts: { jobId?: number; failedOnly?: boolean } = {},
): Promise<void> {
  if (opts.jobId !== undefined) {
    await client.request(`${repoBase(repo)}/actions/runs/${runId}/jobs/${opts.jobId}/rerun`, {
      method: "POST",
    });
    return;
  }
  const suffix = opts.failedOnly === false ? "rerun" : "rerun-failed-jobs";
  await client.request(`${repoBase(repo)}/actions/runs/${runId}/${suffix}`, {
    method: "POST",
  });
}
