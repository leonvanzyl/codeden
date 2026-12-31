import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ACTIVE_SESSION_STATUSES,
  BUILTIN_GITHUB_PROVIDER,
  type CreateProjectRequest,
  type CreateProjectResponse,
  DEFAULT_VISION_PATH,
  type DisconnectGithubResponse,
  FactoryLimits,
  type ForgeProviderConfig,
  type ForgeRepo,
  forgeCloneUrl,
  forgeDisplayName,
  isFactoryMode,
  isForgeProject,
  type Project,
  type ProjectDetection,
  type ProjectForgeSelection,
  projectForge,
  type RefreshProjectResponse,
  sortProjects,
  type UpdateProjectRequest,
} from "@codeden/contracts";
import { and, count, eq, inArray, max } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToProject } from "../../db/rows";
import { projects, sessions } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { badRequest, conflict, notFound, ServiceError } from "../errors";
import type { Exec } from "../exec";
import { cloneDestination } from "./clone-destination";
import {
  detectPlainFolder,
  detectProject,
  isDirectory,
  normalizeCloneUrl,
  parseGenericGitRemote,
  redactUrls,
  sameRealPath,
} from "./detect";
import { type Reconciled, reconcileProject, withForge } from "./reconcile";

export { redactUrls };

export interface ProjectServiceDeps {
  db: Db;
  store: EventStore;
  exec: Exec;
  /** Where clones go when the user doesn't pick a folder (`~/codeden-projects`). */
  projectsDir: string;
  /** User-configured repo providers from settings (`Settings.repoProviders`). */
  providers?: () => ForgeProviderConfig[];
  /** Whether the project keeps work items or changes on this computer (§9, Local projects). */
  hasLocalWork?: (projectId: string) => boolean;
}

const CLONE_TIMEOUT_MS = 10 * 60_000;

/** Turn a name into a filesystem-safe slug (`[a-z0-9-]`, max 40 chars). */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "project";
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

type DefaultAgent = Pick<
  Project,
  "defaultProvider" | "defaultModel" | "defaultEffort" | "defaultSpeed"
>;

/**
 * A project's default provider, model and effort after an update. A model id belongs to its
 * provider, so a new default provider without a model in the same update clears the model and
 * effort; a model or effort without a default provider is refused.
 */
export function defaultAgent(current: DefaultAgent, patch: UpdateProjectRequest): DefaultAgent {
  const provider =
    patch.defaultProvider !== undefined ? patch.defaultProvider : current.defaultProvider;
  const keep = provider === current.defaultProvider;
  const model =
    patch.defaultModel !== undefined ? patch.defaultModel : keep ? current.defaultModel : null;
  const effort =
    patch.defaultEffort !== undefined ? patch.defaultEffort : keep ? current.defaultEffort : null;
  const speed =
    patch.defaultSpeed !== undefined
      ? patch.defaultSpeed
      : keep && current.defaultModel === model
        ? current.defaultSpeed
        : null;
  if (provider === null && (model !== null || effort !== null || speed)) {
    throw badRequest(
      "A default model or effort needs a default provider",
      "default_provider_required",
    );
  }
  return {
    defaultProvider: provider,
    defaultModel: model,
    defaultEffort: effort,
    defaultSpeed: speed,
  };
}

/** Projects: add from a local folder or a git clone, update, archive (§9, §14 step 5). */
export class ProjectService {
  constructor(private readonly deps: ProjectServiceDeps) {}

  /** Projects in the canonical order (§13): pinned first, then manual order, then name. */
  list(opts: { includeArchived?: boolean } = {}): Project[] {
    const all = this.deps.db.select().from(projects).all().map(rowToProject);
    return sortProjects(all.filter((p) => opts.includeArchived || p.archivedAt === null));
  }

  get(id: string): Project {
    const row = this.deps.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!row) throw notFound(`No project ${id}`, "project_not_found");
    return rowToProject(row);
  }

  async create(req: CreateProjectRequest): Promise<CreateProjectResponse> {
    const folder =
      req.source.type === "local" ? resolve(req.source.path) : await this.clone(req.source);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(folder);
    } catch {
      throw badRequest(`Folder not found: ${folder}`, "folder_not_found");
    }
    if (!stat.isDirectory()) throw badRequest(`Not a folder: ${folder}`, "not_a_folder");

    const detected = await detectProject(this.deps.exec, folder, this.configuredProviders(), {
      askOrigin: true,
    });
    const path = detected.gitRoot ?? folder;
    const existing = this.list({ includeArchived: true }).find((p) => samePath(p.path, path));
    if (existing && existing.archivedAt === null) {
      throw conflict(`${existing.name} is already a project`, "project_exists");
    }
    const now = new Date().toISOString();
    if (existing) {
      // Restored: take what the folder looks like today (it may have gained a forge remote).
      const restored = { ...existing, archivedAt: null, updatedAt: now };
      const { project: reconciled } = this.reconcile(restored, detected, now);
      const project = req.repoProvider
        ? this.applyForgeSelection(reconciled, req.repoProvider, detected.remoteUrl, now)
        : reconciled;
      this.deps.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
      return { project, detected };
    }
    const built = this.build(req, path, detected, now);
    const project = req.repoProvider
      ? this.applyForgeSelection(built, req.repoProvider, detected.remoteUrl, now)
      : built;
    this.deps.store.append([{ type: "project.created", sessionId: null, payload: { project } }]);
    return { project, detected };
  }

  update(id: string, patch: UpdateProjectRequest): Project {
    const current = this.get(id);
    const now = new Date().toISOString();
    let next = { ...current, updatedAt: now } as Project;
    if (patch.name !== undefined) next.name = patch.name;
    Object.assign(next, defaultAgent(current, patch));
    if (patch.autonomy !== undefined) next.autonomy = patch.autonomy;
    if (patch.timezone !== undefined) next.timezone = patch.timezone;
    if (patch.defaultBranch !== undefined) next.defaultBranch = patch.defaultBranch;
    // Pinning keeps `sortOrder`, so a project lands in its group by its manual position.
    if (patch.pinned !== undefined) next.pinned = patch.pinned;
    // Applies to agent sessions opened from now on; running ones keep the environment they have.
    if (patch.agentCiEnv !== undefined) next.agentCiEnv = patch.agentCiEnv;
    if (patch.repoProvider !== undefined) {
      next = this.applyForgeSelection(next, patch.repoProvider, null, now);
    }
    // Applies to sessions started from now on; running ones stay where they run.
    if (patch.execution !== undefined) {
      if (patch.execution.backend === "docker" && !isForgeProject(next)) {
        throw badRequest(
          "Docker sandboxes need a connected repository provider: each container clones the repository",
          "backend_unavailable",
        );
      }
      next.execution = { backend: patch.execution.backend };
    }
    this.deps.store.append([
      { type: "project.updated", sessionId: null, payload: { project: next } },
    ]);
    return next;
  }

  /**
   * Async variant of `update` used by `PATCH /api/projects/:id` when `repoProvider` changes:
   * reads `origin` from disk to infer `owner/repo` on `pinned` if omitted, or runs a fresh
   * detection when switching back to `auto`.
   */
  async updateWithDetection(id: string, patch: UpdateProjectRequest): Promise<Project> {
    if (
      patch.repoProvider?.mode === "pinned" &&
      (!patch.repoProvider.owner || !patch.repoProvider.repo)
    ) {
      const current = this.get(id);
      const existing = projectForge(current);
      if (!existing && isDirectory(current.path)) {
        const detected = await detectProject(
          this.deps.exec,
          current.path,
          this.configuredProviders(),
        );
        const parsed = detected.remoteUrl ? parseGenericGitRemote(detected.remoteUrl) : null;
        if (parsed) {
          patch = {
            ...patch,
            repoProvider: {
              ...patch.repoProvider,
              owner: patch.repoProvider.owner ?? parsed.owner,
              repo: patch.repoProvider.repo ?? parsed.repo,
            },
          };
        }
      }
    }
    const updated = this.update(id, patch);
    if (patch.repoProvider?.mode === "auto") {
      return (await this.refresh(id)).project;
    }
    return updated;
  }

  /** Propagate a provider's updated `baseUrl` into all projects currently linked to it. */
  syncProviderBaseUrl(providerId: string, baseUrl: string): number {
    const now = new Date().toISOString();
    let changed = 0;
    for (const project of this.list({ includeArchived: true })) {
      const forge = projectForge(project);
      if (!forge || forge.providerId !== providerId || forge.baseUrl === baseUrl) continue;
      const nextForge = {
        ...forge,
        baseUrl,
        ...(forge.manual
          ? { remoteUrl: forgeCloneUrl({ baseUrl, owner: forge.owner, repo: forge.repo }) }
          : {}),
      };
      const next: Project =
        project.kind === "gitea"
          ? { ...project, forge: nextForge, updatedAt: now }
          : project.kind === "github"
            ? { ...project, forge: nextForge, updatedAt: now }
            : project;
      this.deps.store.append([
        { type: "project.updated", sessionId: null, payload: { project: next } },
      ]);
      changed++;
    }
    return changed;
  }

  /**
   * Set the manual order of the project list (§13). `projectIds` must name every non-archived
   * project exactly once. Pinned projects still list first; within each group the order given
   * here applies.
   */
  reorder(projectIds: string[]): Project[] {
    const active = this.list();
    const known = new Set(active.map((p) => p.id));
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const id of projectIds) {
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
    const unknown = [...seen].filter((id) => !known.has(id));
    const missing = active.filter((p) => !seen.has(p.id)).map((p) => p.id);
    if (duplicates.size > 0 || unknown.length > 0 || missing.length > 0) {
      const problems = [
        duplicates.size > 0 && `listed more than once: ${[...duplicates].join(", ")}`,
        unknown.length > 0 && `not active projects: ${unknown.join(", ")}`,
        missing.length > 0 && `missing: ${missing.join(", ")}`,
      ].filter(Boolean);
      throw badRequest(
        `The order must list every active project exactly once (${problems.join("; ")})`,
        "invalid_order",
      );
    }
    this.deps.store.append([
      { type: "projects.reordered", sessionId: null, payload: { projectIds } },
    ]);
    return this.list();
  }

  /**
   * Archive a project (§13). Refused (409 `project_has_active_sessions`) while any of its
   * sessions, of any role, is working or about to (`ACTIVE_SESSION_STATUSES`): the worktree
   * cleanup that follows leaves those alone, so they would carry on, or start, in a project
   * that is no longer listed. The check and the event are one synchronous step.
   */
  archive(id: string): void {
    this.get(id);
    const active = this.activeSessionCount(id);
    if (active > 0) {
      throw conflict(
        active === 1
          ? "1 session of this project is still working or waiting to start. Stop it first."
          : `${active} sessions of this project are still working or waiting to start. Stop them first.`,
        "project_has_active_sessions",
      );
    }
    this.deps.store.append([
      { type: "project.archived", sessionId: null, payload: { projectId: id } },
    ]);
  }

  /**
   * Detect the folder's git checkout and GitHub remote again and apply what changed (§9, see
   * `reconcileProject`): a folder that gained a GitHub `origin` becomes a `github` project; one
   * that lost it keeps its coordinates and gets a `remoteWarning`. Appends `project.updated`
   * only when something changed.
   */
  async refresh(id: string): Promise<RefreshProjectResponse> {
    const before = this.get(id);
    if (!isDirectory(before.path)) {
      return {
        project: before,
        outcome: "folder_missing",
        changed: false,
        message: `The project folder is missing: ${before.path}`,
        detected: null,
      };
    }
    const detected = await detectProject(this.deps.exec, before.path, this.configuredProviders());
    // Re-read: another change (a rename, a pin) may have landed while git ran.
    return this.apply(id, detected);
  }

  /**
   * `refresh` at once, without running git, for a folder git can't find a checkout for
   * (`detectPlainFolder`); null when only git can tell, or the folder is missing. Server start
   * runs it before it serves anything, so a plain folder never reads as a git repository while
   * the start-up check works through the other projects (#454).
   */
  refreshPlainFolder(id: string): RefreshProjectResponse | null {
    const { path } = this.get(id);
    const detected = isDirectory(path) ? detectPlainFolder(path) : null;
    return detected ? this.apply(id, detected) : null;
  }

  /** Reconcile the project with what was detected, appending `project.updated` if it changed. */
  private apply(id: string, detected: ProjectDetection): RefreshProjectResponse {
    const result = this.reconcile(this.get(id), detected, new Date().toISOString());
    if (result.changed) {
      this.deps.store.append([
        { type: "project.updated", sessionId: null, payload: { project: result.project } },
      ]);
    }
    return { ...result, detected };
  }

  /**
   * Make a forge project local-only: the user's answer to a missing remote. Refused while
   * `origin` still points to the forge (the next check would connect it again, unless switched
   * via `repoProvider: { mode: "local" }`) and in a factory mode. Synced issues and PRs stay in
   * the database.
   */
  async disconnectGithub(id: string): Promise<DisconnectGithubResponse> {
    const project = this.get(id);
    const currentForge = projectForge(project);
    if (!currentForge) {
      throw conflict(`${project.name} is not connected to a repo provider`, "not_a_github_project");
    }
    if (isFactoryMode(project.autonomyMode)) {
      throw conflict(
        "Switch the autonomy mode to assisted or manual before disconnecting the repo provider",
        "factory_mode",
      );
    }
    const detected = isDirectory(project.path)
      ? await detectProject(this.deps.exec, project.path, this.configuredProviders())
      : null;
    if (detected?.forge && !currentForge.manual) {
      const { owner, repo, providerType } = detected.forge;
      throw conflict(
        `origin still points to ${owner}/${repo} on ${forgeDisplayName(providerType)}; change or remove it first`,
        "github_remote_present",
      );
    }
    const current = this.get(id);
    if (!isForgeProject(current)) return { project: current };
    const next = this.toLocal(current, new Date().toISOString(), false);
    this.deps.store.append([
      { type: "project.updated", sessionId: null, payload: { project: next } },
    ]);
    return { project: next };
  }

  private configuredProviders(): ForgeProviderConfig[] {
    return this.deps.providers?.() ?? [];
  }

  private findProvider(providerId: string): ForgeProviderConfig {
    if (providerId === BUILTIN_GITHUB_PROVIDER.id) return BUILTIN_GITHUB_PROVIDER;
    const found = this.configuredProviders().find((p) => p.id === providerId);
    if (!found) {
      throw badRequest(`Unknown repo provider: ${providerId}`, "unknown_repo_provider");
    }
    return found;
  }

  private toLocal(project: Project, now: string, pinLocal: boolean): Project {
    const clean = { ...project } as Record<string, unknown>;
    delete clean.github;
    delete clean.forge;
    delete clean.remoteWarning;
    delete clean.forgeMode;
    return {
      ...(clean as Omit<Extract<Project, { kind: "local" }>, "kind" | "execution" | "updatedAt">),
      kind: "local",
      execution: { backend: "local" },
      ...(pinLocal ? { forgeMode: "local" as const } : {}),
      updatedAt: now,
    };
  }

  private applyForgeSelection(
    project: Project,
    selection: ProjectForgeSelection,
    detectedRemoteUrl: string | null,
    now: string,
  ): Project {
    if (selection.mode === "local") {
      if (isFactoryMode(project.autonomyMode)) {
        throw conflict(
          "Switch the autonomy mode to assisted or manual before switching to local-only",
          "factory_mode",
        );
      }
      return this.toLocal(project, now, true);
    }
    if (selection.mode === "auto") {
      const clean = { ...project, updatedAt: now } as Record<string, unknown>;
      delete clean.forgeMode;
      const current = projectForge(project);
      if (current?.manual) {
        return withForge(clean as Project, { ...current, manual: false });
      }
      return clean as Project;
    }
    const provider = this.findProvider(selection.providerId);
    const existing = projectForge(project);
    const parsedRemote = detectedRemoteUrl ? parseGenericGitRemote(detectedRemoteUrl) : null;
    const owner = selection.owner ?? existing?.owner ?? parsedRemote?.owner;
    const repo = selection.repo ?? existing?.repo ?? parsedRemote?.repo;
    if (!owner || !repo) {
      throw badRequest(
        "Specify owner and repo when selecting a repo provider for a project without a matching git remote",
        "repo_coordinates_required",
      );
    }
    const forge: ForgeRepo = {
      providerId: provider.id,
      providerType: provider.type,
      baseUrl: provider.baseUrl,
      owner,
      repo,
      remoteUrl:
        detectedRemoteUrl ??
        existing?.remoteUrl ??
        forgeCloneUrl({ baseUrl: provider.baseUrl, owner, repo }),
      defaultBranch: project.defaultBranch ?? existing?.defaultBranch ?? "main",
      manual: true,
    };
    return { ...withForge(project, forge), updatedAt: now };
  }

  private reconcile(project: Project, detected: ProjectDetection, now: string): Reconciled {
    return reconcileProject(project, detected, {
      now,
      gitDirPresent: existsSync(join(project.path, ".git")),
      ownCheckout: !detected.gitRoot || sameRealPath(detected.gitRoot, project.path),
      hasLocalWork: this.deps.hasLocalWork?.(project.id) ?? false,
    });
  }

  private build(
    req: CreateProjectRequest,
    path: string,
    detected: ProjectDetection,
    now: string,
  ): Project {
    const name = req.name ?? basename(path);
    const base = {
      id: randomUUID(),
      name,
      slug: this.uniqueSlug(slugify(name)),
      path,
      isGitRepo: detected.isGitRepo,
      defaultBranch: detected.defaultBranch,
      defaultProvider: req.defaultProvider ?? null,
      defaultModel: null,
      defaultEffort: null,
      autonomy: req.autonomy ?? null,
      autonomyMode: "assisted" as const,
      visionPath: DEFAULT_VISION_PATH,
      factoryLimits: FactoryLimits.parse({}),
      killSwitch: false,
      timezone: null,
      agentCiEnv: true,
      execution: { backend: "local" as const },
      pinned: false,
      sortOrder: this.nextSortOrder(),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };
    const local: Project = { ...base, kind: "local" };
    if (detected.forge) return withForge(local, detected.forge);
    return detected.github ? { ...base, kind: "github", github: detected.github } : local;
  }

  /** How many of the project's sessions are working or about to, archived ones included. */
  private activeSessionCount(projectId: string): number {
    const row = this.deps.db
      .select({ n: count() })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          inArray(sessions.status, [...ACTIVE_SESSION_STATUSES]),
        ),
      )
      .get();
    return row?.n ?? 0;
  }

  /** New projects go to the end of the unpinned group, after every slot (archived included). */
  private nextSortOrder(): number {
    const row = this.deps.db
      .select({ last: max(projects.sortOrder) })
      .from(projects)
      .get();
    return typeof row?.last === "number" ? row.last + 1 : 0;
  }

  private uniqueSlug(base: string): string {
    const taken = new Set(this.list({ includeArchived: true }).map((p) => p.slug));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  private async clone(source: Extract<CreateProjectRequest["source"], { type: "clone" }>) {
    const provider = source.providerId ? this.findProvider(source.providerId) : undefined;
    const { url, name } = normalizeCloneUrl(source.url, provider);
    const dest = resolve(source.path ?? join(source.parentDir ?? this.deps.projectsDir, name));
    // Already a checkout of this repository (a reinstall, a second profile): add it as is.
    if ((await cloneDestination(this.deps.exec, dest, url)) === "reuse") return dest;
    mkdirSync(dirname(dest), { recursive: true });
    const result = await this.deps.exec("git", ["clone", "--", url, dest], {
      timeoutMs: CLONE_TIMEOUT_MS,
      cwd: dirname(dest),
    });
    if (result.notFound) throw new ServiceError(503, "git_missing", "git is not installed");
    if (result.code !== 0) {
      const detail = redactUrls(result.stderr.trim().split("\n").slice(-3).join("\n"));
      throw new ServiceError(502, "clone_failed", detail || "git clone failed");
    }
    return dest;
  }
}
