import { resolve } from "node:path";
import type { ForgeCiJob, ForgeCiRun } from "@codeden/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { ServiceError } from "../../../services/errors";
import { defineTool, ToolError } from "../../define";
import { inGithubProject } from "./available";

const MAX_LOG_CHARS = 32_000;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required"]);

function isFailedConclusion(conclusion: string | null | undefined): boolean {
  return Boolean(conclusion && FAILED_CONCLUSIONS.has(conclusion.toLowerCase()));
}

/** Resolve headSha/branch from an explicit PR number or the caller's session PR. */
async function resolveTargetRef(
  services: AppServices,
  projectId: string,
  sessionId: string | null | undefined,
  opts: { prNumber?: number; branch?: string; headSha?: string },
): Promise<{ branch?: string; headSha?: string }> {
  if (opts.headSha || opts.branch) {
    return { branch: opts.branch, headSha: opts.headSha };
  }
  const session = sessionId ? services.sessionRepo.find(sessionId)?.session : undefined;
  const prNum = opts.prNumber ?? session?.pr?.number;
  if (prNum) {
    const pr = await services.github
      .getPrStatus(projectId, prNum, { cached: true })
      .catch(() => null);
    if (pr?.headSha) return { headSha: pr.headSha };
    if (pr?.headBranch) return { branch: pr.headBranch };
  }
  if (session?.branch) return { branch: session.branch };
  return {};
}

async function resolveRun(
  services: AppServices,
  projectId: string,
  sessionId: string | null | undefined,
  opts: { runId?: number; prNumber?: number; branch?: string; headSha?: string },
): Promise<{ runId: number; run: ForgeCiRun | null }> {
  if (opts.runId) return { runId: opts.runId, run: null };
  const ref = await resolveTargetRef(services, projectId, sessionId, opts);
  const runs = await services.github.listCiRuns(projectId, { ...ref, limit: 10 });
  const latest = runs[0];
  if (!latest) {
    throw new ToolError(
      "No CI workflow runs found for this branch/PR. Pass `runId` or call `list_ci_runs` first.",
    );
  }
  return { runId: latest.id, run: latest };
}

function formatLogSlice(
  raw: string,
  opts: { tailLines: number; query?: string },
): { text: string; totalLines: number; shownLines: number; truncated: boolean } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let selected: string[];
  if (opts.query?.trim()) {
    const needle = opts.query.trim().toLowerCase();
    const keep = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      if ((lines[i] ?? "").toLowerCase().includes(needle)) {
        for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) keep.add(k);
      }
    }
    const indices = [...keep].sort((a, b) => a - b);
    selected = indices.slice(-opts.tailLines).map((i) => `${i + 1}: ${lines[i] ?? ""}`);
  } else {
    selected = lines.slice(-opts.tailLines);
  }
  let text = selected.join("\n");
  let truncated = selected.length < lines.length;
  if (text.length > MAX_LOG_CHARS) {
    text = text.slice(text.length - MAX_LOG_CHARS);
    truncated = true;
  }
  return { text, totalLines: lines.length, shownLines: selected.length, truncated };
}

/** `list_ci_runs`: list CI workflow runs on GitHub Actions or Gitea Actions. */
export const listCiRunsTool = defineTool({
  name: "list_ci_runs",
  description:
    "List CI workflow runs for this project (works on both GitHub Actions and Gitea Actions). Defaults to your session's PR commit/branch when no filter is passed.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    prNumber: z.int().positive().optional().describe("Filter to a pull request's head commit"),
    branch: z.string().min(1).max(255).optional().describe("Filter by branch name"),
    headSha: z.string().min(4).max(64).optional().describe("Filter by commit SHA"),
    status: z.string().min(1).max(40).optional().describe("Optional status filter"),
    limit: z.int().min(1).max(50).optional().describe("Max runs to return (default 10)"),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const ref = await resolveTargetRef(services, projectId, sessionId, input);
    const runs = await services.github.listCiRuns(projectId, {
      ...ref,
      ...(input.status ? { status: input.status } : {}),
      limit: input.limit ?? 10,
    });
    return { count: runs.length, runs };
  },
});

/** `get_ci_run`: inspect one CI workflow run's jobs, individual step statuses, and artifacts. */
export const getCiRunTool = defineTool({
  name: "get_ci_run",
  description:
    "Inspect a CI workflow run: returns every job, individual step statuses/conclusions, runner name, and downloadable workflow artifacts (works on both GitHub and Gitea). Defaults to the latest run for your session's PR.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    runId: z
      .int()
      .positive()
      .optional()
      .describe("Workflow run id (default: latest for PR/branch)"),
    prNumber: z.int().positive().optional().describe("Resolve latest run for this PR number"),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const { runId, run } = await resolveRun(services, projectId, sessionId, input);
    const [jobs, artifacts] = await Promise.all([
      services.github.listCiJobs(projectId, runId),
      services.github.listCiArtifacts(projectId, runId).catch((error) => {
        if (
          error instanceof ServiceError &&
          (error.code === "github_not_found" || error.code === "github_not_allowed")
        ) {
          return [];
        }
        throw error;
      }),
    ]);
    return { runId, run, jobs, artifacts };
  },
});

/** `get_ci_logs`: fetch plain-text execution logs for a CI job (defaults to first failing job). */
export const getCiLogsTool = defineTool({
  name: "get_ci_logs",
  description:
    "Fetch execution logs for a CI workflow job (works on both GitHub and Gitea). Pass `jobId`, or omit it to automatically read logs for the first failing job of `runId` (or your session's latest PR run). Supports `tailLines` and `query` filtering.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    jobId: z.int().positive().optional().describe("Specific CI job id (from get_ci_run)"),
    runId: z.int().positive().optional().describe("Workflow run id when jobId is omitted"),
    prNumber: z.int().positive().optional().describe("PR number when jobId and runId are omitted"),
    tailLines: z
      .int()
      .min(10)
      .max(1000)
      .optional()
      .describe("Number of trailing lines to return (default 200, max 1000)"),
    query: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Case-insensitive substring filter (includes ±2 lines of context)"),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    let jobId = input.jobId;
    let jobMeta: Pick<ForgeCiJob, "id" | "name" | "status" | "conclusion" | "url"> | null = null;
    if (!jobId) {
      const { runId } = await resolveRun(services, projectId, sessionId, input);
      const jobs = await services.github.listCiJobs(projectId, runId);
      const picked = jobs.find((j) => isFailedConclusion(j.conclusion)) ?? jobs[0];
      if (!picked) throw new ToolError(`Workflow run #${runId} has no jobs yet.`);
      jobId = picked.id;
      jobMeta = {
        id: picked.id,
        name: picked.name,
        status: picked.status,
        conclusion: picked.conclusion,
        url: picked.url,
      };
    }
    const raw = await services.github.getCiJobLogs(projectId, jobId);
    const slice = formatLogSlice(raw, {
      tailLines: input.tailLines ?? 200,
      query: input.query,
    });
    return {
      jobId,
      ...(jobMeta ? { job: jobMeta } : {}),
      totalLines: slice.totalLines,
      shownLines: slice.shownLines,
      truncated: slice.truncated,
      logs: slice.text,
    };
  },
});

/** `download_ci_artifact`: download a workflow artifact zip into CodeDen's managed artifact folder. */
export const downloadCiArtifactTool = defineTool({
  name: "download_ci_artifact",
  description:
    "Download a CI workflow artifact zip (from `get_ci_run`) into CodeDen's managed artifacts folder and return its local file path so you can inspect or unzip it. Works on both GitHub and Gitea.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    artifactId: z.int().positive().describe("Artifact id from get_ci_run"),
    name: z.string().min(1).max(120).optional().describe("Optional display name for the saved zip"),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const bytes = await services.github.downloadCiArtifact(projectId, input.artifactId);
    const baseName = input.name?.trim() || `ci-artifact-${input.artifactId}`;
    const fileName = baseName.toLowerCase().endsWith(".zip") ? baseName : `${baseName}.zip`;
    const saved = services.artifacts.save({
      bytes,
      name: baseName,
      mediaType: "application/zip",
      kind: "file",
      projectId,
      sessionId: sessionId ?? null,
      fileName,
    });
    return {
      artifactId: saved.id,
      name: saved.name,
      sizeBytes: saved.sizeBytes,
      sha256: saved.sha256,
      path: resolve(services.artifacts.rootDir, saved.path),
    };
  },
});

/** `rerun_ci_run`: rerun failed jobs, a specific job, or an entire CI workflow run. */
export const rerunCiRunTool = defineTool({
  name: "rerun_ci_run",
  description:
    "Rerun failed CI jobs, a single job (`jobId`), or an entire workflow run (`failedOnly: false`). Works on both GitHub Actions and Gitea Actions. Defaults to rerunning failed jobs of the latest run for your session's PR.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    runId: z
      .int()
      .positive()
      .optional()
      .describe("Workflow run id (default: latest for PR/branch)"),
    prNumber: z.int().positive().optional().describe("Resolve latest run for this PR number"),
    jobId: z.int().positive().optional().describe("Rerun only this specific job id"),
    failedOnly: z
      .boolean()
      .optional()
      .describe(
        "When jobId is omitted: true reruns only failed jobs (default), false reruns all jobs",
      ),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const { runId } = await resolveRun(services, projectId, sessionId, input);
    await services.github.rerunCi(projectId, runId, {
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      ...(input.failedOnly !== undefined ? { failedOnly: input.failedOnly } : {}),
    });
    const scope =
      input.jobId !== undefined
        ? `job #${input.jobId} of run #${runId}`
        : input.failedOnly === false
          ? `all jobs in run #${runId}`
          : `failed jobs in run #${runId}`;
    return {
      ok: true,
      runId,
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      message: `Requested rerun of ${scope}.`,
    };
  },
});
