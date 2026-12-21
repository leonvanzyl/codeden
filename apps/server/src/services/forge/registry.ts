import {
  BUILTIN_GITHUB_PROVIDER,
  type CreateForgeProviderRequest,
  DEFAULT_GITHUB_PROVIDER_ID,
  type ForgeConnection,
  ForgeProviderConfig,
  type ForgeProviderSummary,
  type ForgeRepo,
  forgeSecretKey,
  type Project,
  projectForge,
  type Settings,
  sameForgeBaseUrl,
  type UpdateForgeProviderRequest,
} from "@codeden/contracts";
import { badRequest, conflict, notFound } from "../errors";
import { slugify } from "../projects/project-service";
import type { SecretStore, StoredSecretKey } from "../secrets";
import { GiteaForgeAdapter } from "./gitea-adapter";
import type { GithubForgeAdapter } from "./github-adapter";
import type { ForgeAdapter } from "./types";

export interface ForgeRegistryDeps {
  github: GithubForgeAdapter;
  secrets: SecretStore;
  getSettings: () => Settings;
  patchSettings: (patch: { repoProviders: ForgeProviderConfig[] }) => Settings;
  projects: () => Project[];
  fetch?: typeof fetch;
  userHome?: string;
  log?: (message: string) => void;
}

/**
 * Registry of all configured repository providers (§9): built-in GitHub (`"github"`) plus any
 * number of user-configured Gitea instances in `settings.repoProviders`. Manages adapter
 * caching, OS keychain tokens, connection testing, and provider CRUD.
 */
export class ForgeRegistry {
  private readonly giteaAdapters = new Map<
    string,
    { signature: string; adapter: GiteaForgeAdapter }
  >();

  constructor(private readonly deps: ForgeRegistryDeps) {}

  /** All configured providers: built-in GitHub first, followed by user-configured providers. */
  configs(): ForgeProviderConfig[] {
    return [BUILTIN_GITHUB_PROVIDER, ...this.deps.getSettings().repoProviders];
  }

  /** Look up one provider's config by id; throws 404 when unknown. */
  getConfig(providerId: string): ForgeProviderConfig {
    const found = this.configs().find((c) => c.id === providerId);
    if (!found) throw notFound(`Unknown repo provider: ${providerId}`, "unknown_repo_provider");
    return found;
  }

  /** Look up an adapter by provider id (throws 404 if not configured). */
  adapter(providerId: string): ForgeAdapter {
    if (providerId === DEFAULT_GITHUB_PROVIDER_ID) return this.deps.github;
    const config = this.getConfig(providerId);
    const sig = JSON.stringify(config);
    const hit = this.giteaAdapters.get(providerId);
    if (hit && hit.signature === sig) return hit.adapter;
    const adapter = new GiteaForgeAdapter({
      config,
      secrets: this.deps.secrets,
      fetch: this.deps.fetch,
      userHome: this.deps.userHome,
      log: this.deps.log,
    });
    this.giteaAdapters.set(providerId, { signature: sig, adapter });
    return adapter;
  }

  /** Look up the adapter for a project's `ForgeRepo`, falling back to an ad-hoc config if needed. */
  adapterForRepo(repo: ForgeRepo): ForgeAdapter {
    if (repo.providerType === "github" && repo.providerId === DEFAULT_GITHUB_PROVIDER_ID) {
      return this.deps.github;
    }
    const configured = this.configs().find((c) => c.id === repo.providerId);
    if (configured) return this.adapter(configured.id);
    // Provider was deleted after the project was linked; construct an adapter from stored coordinates.
    return new GiteaForgeAdapter({
      config: ForgeProviderConfig.parse({
        id: repo.providerId,
        name: repo.providerId,
        type: repo.providerType,
        baseUrl: repo.baseUrl,
      }),
      secrets: this.deps.secrets,
      fetch: this.deps.fetch,
      userHome: this.deps.userHome,
      log: this.deps.log,
    });
  }

  /** List all providers with stored-token indicators (and optional live connection checks). */
  async list(opts: { checkConnections?: boolean } = {}): Promise<ForgeProviderSummary[]> {
    const configs = this.configs();
    return Promise.all(
      configs.map(async (config) => {
        const key = forgeSecretKey(config.id) as StoredSecretKey;
        const hasStoredToken = Boolean(
          (await this.deps.secrets.get(key).catch(() => null))?.trim(),
        );
        const connection = opts.checkConnections
          ? await this.adapter(config.id).connection()
          : null;
        return {
          config,
          builtIn: config.id === DEFAULT_GITHUB_PROVIDER_ID,
          hasStoredToken,
          connection,
        };
      }),
    );
  }

  /** Test connectivity for one provider by id (invalidates cached auth first so re-checks are live). */
  async testConnection(providerId: string): Promise<ForgeConnection> {
    const adapter = this.adapter(providerId);
    adapter.invalidate();
    return adapter.connection();
  }

  /** Add a new user-configured Gitea provider and optionally store its PAT in the OS keychain. */
  async create(req: CreateForgeProviderRequest): Promise<ForgeProviderSummary> {
    const existing = this.deps.getSettings().repoProviders;
    const id = req.id ?? this.uniqueId(req.name, existing);
    if (id === DEFAULT_GITHUB_PROVIDER_ID) {
      throw badRequest(
        'Provider id "github" is reserved for built-in GitHub',
        "invalid_provider_id",
      );
    }
    if (existing.some((p) => p.id === id)) {
      throw conflict(`A repo provider with id "${id}" already exists`, "provider_exists");
    }
    const config = ForgeProviderConfig.parse({
      id,
      name: req.name,
      type: req.type,
      baseUrl: req.baseUrl,
      sshHost: req.sshHost ?? null,
      teaLogin: req.teaLogin ?? null,
    });
    if (req.token) {
      await this.deps.secrets.set(forgeSecretKey(id) as StoredSecretKey, req.token);
    }
    this.deps.patchSettings({ repoProviders: [...existing, config] });
    this.giteaAdapters.delete(id);
    const connection = await this.adapter(id).connection();
    return {
      config,
      builtIn: false,
      hasStoredToken: Boolean(req.token),
      connection,
    };
  }

  /** Update a repo provider's configuration and/or OS keychain token. */
  async update(providerId: string, req: UpdateForgeProviderRequest): Promise<ForgeProviderSummary> {
    const secretKey = forgeSecretKey(providerId) as StoredSecretKey;
    if (providerId === DEFAULT_GITHUB_PROVIDER_ID) {
      if (req.name !== undefined || req.baseUrl !== undefined || req.sshHost !== undefined) {
        throw badRequest(
          "Built-in GitHub provider settings cannot be edited (only its token)",
          "provider_readonly",
        );
      }
      if (req.clearToken) await this.deps.secrets.delete(secretKey);
      else if (req.token) await this.deps.secrets.set(secretKey, req.token);
      this.deps.github.invalidate();
      const connection = await this.deps.github.connection();
      return {
        config: BUILTIN_GITHUB_PROVIDER,
        builtIn: true,
        hasStoredToken: connection.hasStoredToken,
        connection,
      };
    }

    const existing = this.deps.getSettings().repoProviders;
    const idx = existing.findIndex((p) => p.id === providerId);
    const prev = idx >= 0 ? existing[idx] : undefined;
    if (!prev) throw notFound(`Unknown repo provider: ${providerId}`, "unknown_repo_provider");
    const next = ForgeProviderConfig.parse({
      ...prev,
      ...(req.name !== undefined ? { name: req.name } : {}),
      ...(req.baseUrl !== undefined ? { baseUrl: req.baseUrl } : {}),
      ...(req.sshHost !== undefined ? { sshHost: req.sshHost } : {}),
      ...(req.teaLogin !== undefined ? { teaLogin: req.teaLogin } : {}),
    });
    const baseUrlChanged = !sameForgeBaseUrl(prev.baseUrl, next.baseUrl);
    if (req.clearToken || (baseUrlChanged && !req.token)) {
      // Never reuse or transmit a token stored for an earlier destination URL to a new host.
      await this.deps.secrets.delete(secretKey);
    } else if (req.token) {
      await this.deps.secrets.set(secretKey, req.token);
    }

    const updatedList = existing.map((p, i) => (i === idx ? next : p));
    this.deps.patchSettings({ repoProviders: updatedList });
    this.giteaAdapters.delete(providerId);
    const connection = await this.adapter(providerId).connection();
    return {
      config: next,
      builtIn: false,
      hasStoredToken: connection.hasStoredToken,
      connection,
    };
  }

  /** Remove a user-configured repo provider and delete its stored OS keychain token. */
  async remove(providerId: string): Promise<void> {
    if (providerId === DEFAULT_GITHUB_PROVIDER_ID) {
      throw badRequest("Built-in GitHub provider cannot be deleted", "provider_readonly");
    }
    const existing = this.deps.getSettings().repoProviders;
    if (!existing.some((p) => p.id === providerId)) {
      throw notFound(`Unknown repo provider: ${providerId}`, "unknown_repo_provider");
    }
    const using = this.deps
      .projects()
      .filter((p) => p.archivedAt === null && projectForge(p)?.providerId === providerId);
    if (using.length > 0) {
      const names = using.map((p) => p.name).join(", ");
      throw conflict(
        `Cannot remove this provider while projects use it (${names}). Switch them to another provider or local-only first.`,
        "provider_in_use",
      );
    }
    this.deps.patchSettings({ repoProviders: existing.filter((p) => p.id !== providerId) });
    this.giteaAdapters.delete(providerId);
    await this.deps.secrets
      .delete(forgeSecretKey(providerId) as StoredSecretKey)
      .catch(() => undefined);
  }

  /** Find a configured provider whose `baseUrl` matches `url` (for local image proxying, git broker, etc.). */
  matchByUrl(url: string): ForgeProviderConfig | null {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    for (const config of this.configs()) {
      try {
        const base = new URL(config.baseUrl);
        if (base.origin.toLowerCase() !== target.origin.toLowerCase()) continue;
        const basePath = base.pathname.replace(/\/+$/, "");
        if (
          !basePath ||
          target.pathname === basePath ||
          target.pathname.startsWith(`${basePath}/`)
        ) {
          return config;
        }
      } catch {}
    }
    return null;
  }

  private uniqueId(name: string, existing: readonly ForgeProviderConfig[]): string {
    const taken = new Set([DEFAULT_GITHUB_PROVIDER_ID, ...existing.map((p) => p.id)]);
    const base = slugify(name);
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
  }
}
