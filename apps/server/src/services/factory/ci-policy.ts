import { parse } from "yaml";
import type { ForgeBranchCiPolicy } from "../forge/types";
import type { GithubService } from "../github/github-service";
import type { FactoryPr } from "./github-port";

export type CiExpectation = "required" | "configured" | "absent" | "unknown";

/** Only rule out a workflow when we can prove it cannot run for this PR.
 * Complex branch/path expressions may need a check, so err on the side of waiting. */
export function triggersCi(source: string, base: string, head: string): boolean {
  const events: unknown = parse(source, { maxAliasCount: 10 })?.on;
  if (!events) throw new Error("Missing workflow events");
  const triggers = ["pull_request", "pull_request_target", "push"];
  if (typeof events === "string") return triggers.includes(events);
  if (Array.isArray(events)) return events.some((e) => triggers.includes(e));
  if (typeof events !== "object") throw new Error("Invalid workflow events");
  return triggers.some((name) => {
    if (!Object.hasOwn(events, name)) return false;
    const filters = (events as Record<string, Record<string, unknown> | null>)[name];
    if (!filters) return true;
    const branch = name === "push" ? head : base;
    const include = filters.branches;
    const exclude = filters["branches-ignore"];
    if (name === "push" && !include && !exclude && (filters.tags || filters["tags-ignore"]))
      return false;
    if (Array.isArray(exclude) && exclude.includes(branch)) return false;
    if (
      Array.isArray(include) &&
      include.every((v) => typeof v === "string" && /^[a-zA-Z0-9_./-]+$/.test(v))
    )
      return include.includes(branch);
    return true;
  });
}

/** Read-only repository metadata, never the admin-only Actions permissions endpoint.
 * A denied/incomplete read cannot authorize skipping CI. */
export async function ciExpectation(
  github: GithubService,
  projectId: string,
  pr: FactoryPr,
  reads?: PolicyReads,
): Promise<CiExpectation> {
  const { repo: forgeRepo, adapter } = github.adapterForProject(projectId);
  const branch = pr.baseBranch ?? forgeRepo.defaultBranch;
  const key = JSON.stringify([projectId, branch]);
  const read = reads?.get(key) ?? adapter.branchCiPolicy(forgeRepo, branch);
  reads?.set(key, read);
  const policy = await read;
  if (policy === "required") return policy;
  if (pr.mergeState === "blocked" || pr.mergeState === "unstable" || pr.checks === "pending")
    return "unknown";
  if (pr.files.some((f) => f.startsWith(".github/workflows/") || f.startsWith(".gitea/workflows/")))
    return "configured";
  if (!Array.isArray(policy)) return policy;
  return policy.some((source) => triggersCi(source, branch, pr.headBranch))
    ? "configured"
    : "absent";
}

/** Only the repository reads are shared within a verification batch. Each
 * PR still has its own branch filters, changed workflows and merge state. */
export type PolicyReads = Map<string, Promise<ForgeBranchCiPolicy>>;
