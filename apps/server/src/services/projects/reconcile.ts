import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITHUB_PROVIDER_ID,
  type ForgeRepo,
  forgeDisplayName,
  type GitHubRepo,
  type Project,
  type ProjectDetection,
  type ProjectRefreshOutcome,
  projectForge,
  sameForgeBaseUrl,
} from "@codeden/contracts";

/** The result of applying a fresh detection to a stored project. */
export interface Reconciled {
  /** The project to keep: the input object itself unless `changed`. */
  project: Project;
  changed: boolean;
  outcome: ProjectRefreshOutcome;
  /** One line for the UI. */
  message: string;
}

/** Facts about the folder that `ProjectDetection` does not carry. */
export interface ReconcileFacts {
  now: string;
  /** `.git` exists in the folder, so a failed detection means git failed, not "no checkout". */
  gitDirPresent: boolean;
  /** The detected git root is the project folder itself (not a parent checkout). */
  ownCheckout: boolean;
  /** Work items or changes are kept here, which move to GitHub first (`local-work/move.ts`). */
  hasLocalWork: boolean;
}

const label = (r: Pick<GitHubRepo, "owner" | "repo">) => `${r.owner}/${r.repo}`;

/** Same GitHub repository; GitHub owner and repository names are case-insensitive. */
export function sameGithubRepo(
  a: Pick<GitHubRepo, "owner" | "repo">,
  b: Pick<GitHubRepo, "owner" | "repo">,
): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

/** Same repository on the same configured forge provider. */
export function sameForgeRepo(a: ForgeRepo, b: ForgeRepo): boolean {
  return (
    a.providerId === b.providerId &&
    a.providerType === b.providerType &&
    sameForgeBaseUrl(a.baseUrl, b.baseUrl) &&
    sameGithubRepo(a, b)
  );
}

function detectedForgeOf(detected: ProjectDetection): ForgeRepo | null {
  if (detected.forge !== undefined) return detected.forge;
  if (!detected.github) return null;
  return {
    providerId: DEFAULT_GITHUB_PROVIDER_ID,
    providerType: "github",
    baseUrl: DEFAULT_GITHUB_BASE_URL,
    owner: detected.github.owner,
    repo: detected.github.repo,
    remoteUrl: detected.github.remoteUrl,
    defaultBranch: detected.github.defaultBranch,
    manual: false,
  };
}

/** Attach a `ForgeRepo` to a project's base fields, setting `kind` and legacy `github` field. */
export function withForge(project: Project, forge: ForgeRepo): Project {
  const { remoteWarning: _warning, forgeMode: _mode, ...rest } = project;
  const clean = { ...rest } as Record<string, unknown>;
  delete clean.github;
  delete clean.forge;
  if (forge.providerType === "github") {
    return {
      ...(clean as Omit<Extract<Project, { kind: "github" }>, "kind" | "github" | "forge">),
      kind: "github",
      github: {
        owner: forge.owner,
        repo: forge.repo,
        remoteUrl: forge.remoteUrl,
        defaultBranch: forge.defaultBranch,
      },
      ...(forge.manual || forge.providerId !== DEFAULT_GITHUB_PROVIDER_ID ? { forge } : {}),
    };
  }
  return {
    ...(clean as Omit<Extract<Project, { kind: "gitea" }>, "kind" | "forge">),
    kind: "gitea",
    forge,
  };
}

const keeping =
  (project: Project) =>
  (outcome: ProjectRefreshOutcome, message: string): Reconciled => ({
    project,
    changed: false,
    outcome,
    message,
  });

/**
 * Apply what re-detecting a project's folder found (§9). Pure: the caller appends the event.
 *
 * - local → forge (when `forgeMode !== "local"`): a matching GitHub or Gitea `origin` upgrades
 *   the project to `kind: "github" | "gitea"` (at once, or for GitHub with local work in it,
 *   once that work moved via `pendingGithub`).
 * - pinned forge (`forge.manual`): keeps the user's chosen provider/repo even when `origin`
 *   differs (e.g. a custom SSH alias).
 * - not a git checkout → checkout: the default branch is recorded, so worktrees work.
 * - another forge repository (or URL) on `origin`: the coordinates follow it.
 * - a forge project without a matching `origin`: never downgraded; a `remoteWarning` is set and
 *   the user decides (restore the remote, or disconnect / switch to local-only).
 * - `isGitRepo` follows the folder, so its new sessions get worktrees or run in place. A `.git`
 *   that git couldn't read changes nothing.
 */
export function reconcileProject(
  project: Project,
  detected: ProjectDetection,
  facts: ReconcileFacts,
): Reconciled {
  const keep = keeping(project);
  if (!detected.isGitRepo && facts.gitDirPresent) {
    return keep(
      "unchanged",
      `Couldn't read the git checkout in ${project.path}; is git installed?`,
    );
  }
  if (detected.isGitRepo && !facts.ownCheckout) {
    return keep(
      "unchanged",
      `This folder is inside the git checkout at ${detected.gitRoot}; add that folder as a project to use its remote`,
    );
  }
  const result = reconcileRemote(project, detected, facts);
  const isGitRepo = detected.isGitRepo;
  if (result.project.isGitRepo === isGitRepo) return result;
  if (result.changed) return { ...result, project: { ...result.project, isGitRepo } };
  return {
    project: { ...project, isGitRepo, updatedAt: facts.now },
    changed: true,
    outcome: isGitRepo ? "git_detected" : "git_missing",
    message: isGitRepo
      ? "Found a git repository: new sessions get their own worktree"
      : "Not a git repository: sessions run in the project folder",
  };
}

/** The kind, forge coordinates and default branch, from a detection of the project's own folder. */
function reconcileRemote(
  project: Project,
  detected: ProjectDetection,
  facts: ReconcileFacts,
): Reconciled {
  const keep = keeping(project);
  const update = (next: Project, outcome: ProjectRefreshOutcome, message: string): Reconciled => ({
    project: { ...next, updatedAt: facts.now },
    changed: true,
    outcome,
    message,
  });

  const currentForge = projectForge(project);
  const detectedForge = detectedForgeOf(detected);

  // User pinned a specific repo provider for this project: never overwrite or warn on mismatch.
  if (currentForge?.manual) {
    if (project.defaultBranch === null && detected.defaultBranch) {
      return update(
        { ...project, defaultBranch: detected.defaultBranch },
        "git_detected",
        `Pinned to ${label(currentForge)} (${forgeDisplayName(currentForge.providerType)})`,
      );
    }
    return keep(
      "unchanged",
      `Pinned to ${label(currentForge)} (${forgeDisplayName(currentForge.providerType)})`,
    );
  }

  if (currentForge) {
    const forgeName = forgeDisplayName(currentForge.providerType);
    const missingCode =
      currentForge.providerType === "github" ? "github_remote_missing" : "forge_remote_missing";
    if (!detectedForge) {
      const remoteUrl = detected.isGitRepo ? detected.remoteUrl : null;
      const message = remoteUrl
        ? `origin now points to ${remoteUrl}, not ${forgeName}; ${forgeName} features still use ${label(currentForge)}`
        : `This folder has no ${forgeName} remote on origin any more; ${forgeName} features still use ${label(currentForge)}`;
      if (project.remoteWarning && project.remoteWarning.remoteUrl === remoteUrl) {
        return keep(missingCode, message);
      }
      return update(
        {
          ...project,
          remoteWarning: { code: missingCode, remoteUrl, detectedAt: facts.now },
        },
        missingCode,
        message,
      );
    }
    if (!sameForgeRepo(currentForge, detectedForge)) {
      const outcome: ProjectRefreshOutcome =
        currentForge.providerType === "github" && detectedForge.providerType === "github"
          ? "github_changed"
          : "forge_changed";
      return update(
        withForge(project, detectedForge),
        outcome,
        `Now connected to ${label(detectedForge)} (was ${label(currentForge)})`,
      );
    }
    if (currentForge.remoteUrl !== detectedForge.remoteUrl) {
      // Same repository, new URL (https ↔ ssh, a rename's new casing): keep the default branch.
      const updatedForge: ForgeRepo = {
        ...currentForge,
        owner: detectedForge.owner,
        repo: detectedForge.repo,
        remoteUrl: detectedForge.remoteUrl,
      };
      const outcome: ProjectRefreshOutcome =
        updatedForge.providerType === "github" ? "github_changed" : "forge_changed";
      return update(
        withForge(project, updatedForge),
        outcome,
        `Updated the remote of ${label(updatedForge)} to ${updatedForge.remoteUrl}`,
      );
    }
    if (project.remoteWarning) {
      const { remoteWarning: _warning, ...cleared } = project;
      const outcome: ProjectRefreshOutcome =
        currentForge.providerType === "github" ? "github_connected" : "forge_connected";
      return update(cleared as Project, outcome, `Connected to ${label(currentForge)} again`);
    }
    return keep("unchanged", `Connected to ${label(currentForge)}`);
  }

  // User explicitly chose Local-only: do not auto-upgrade to a forge.
  if (project.forgeMode === "local") {
    if (project.defaultBranch === null && detected.defaultBranch) {
      return update(
        { ...project, defaultBranch: detected.defaultBranch },
        "git_detected",
        `Found a git repository on ${detected.defaultBranch} (set to local-only)`,
      );
    }
    return keep("unchanged", "Project is set to local-only");
  }

  const gh = detected.github;
  if (gh && facts.hasLocalWork && detectedForge?.providerType === "github") {
    const message = `Its work moves to ${label(gh)}: what is in progress finishes here first`;
    if (
      project.kind === "local" &&
      project.pendingGithub &&
      isDeepStrictEqual(project.pendingGithub, gh)
    ) {
      return keep("github_pending", message);
    }
    return update({ ...project, kind: "local", pendingGithub: gh }, "github_pending", message);
  }
  const pendingGithub = project.kind === "local" ? project.pendingGithub : undefined;
  const local =
    project.kind === "local" ? (({ pendingGithub: _p, ...rest }) => rest)(project) : project;
  if (detectedForge) {
    const next = withForge(
      { ...local, defaultBranch: local.defaultBranch ?? detectedForge.defaultBranch },
      detectedForge,
    );
    const outcome: ProjectRefreshOutcome =
      detectedForge.providerType === "github" ? "github_connected" : "forge_connected";
    return update(next, outcome, `Connected to ${label(detectedForge)}`);
  }
  if (pendingGithub) {
    return update(local, "unchanged", "The GitHub remote is gone again: its work stays here");
  }
  if (!detected.isGitRepo) {
    return keep("unchanged", "Not a git repository yet, so there is no forge remote");
  }
  const elsewhere = detected.remoteUrl ? ` (origin is ${detected.remoteUrl})` : "";
  if (project.defaultBranch === null && detected.defaultBranch) {
    return update(
      { ...project, defaultBranch: detected.defaultBranch },
      "git_detected",
      `Found a git repository on ${detected.defaultBranch}; still no matching repo provider remote on origin${elsewhere}`,
    );
  }
  return keep("unchanged", `Still no matching repo provider remote on origin${elsewhere}`);
}
