import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ForgeProviderConfig,
  type ForgeTokenSource,
  forgeSecretKey,
  sameForgeBaseUrl,
} from "@codeden/contracts";
import { parse } from "yaml";
import type { SecretStore, StoredSecretKey } from "../secrets";

/** A resolved Gitea token. Never logged, persisted or returned by an API. */
export interface GiteaToken {
  value: string;
  source: ForgeTokenSource;
}

export interface GiteaAuthDeps {
  config: ForgeProviderConfig;
  secrets: SecretStore;
  /** Override home directory (tests). */
  userHome?: string;
  /** Override environment (tests). */
  env?: NodeJS.ProcessEnv;
  /** How long a missing token is remembered before checking again (default 5 s). */
  missRetryMs?: number;
  now?: () => number;
}

interface TeaLoginEntry {
  name: string;
  url: string;
  token: string;
  default?: boolean;
}

/**
 * Parse `tea` CLI's `config.yml` `logins:` list using `yaml` (bounded aliases, no code execution).
 * Extracts `{ name, url, token, default }` entries.
 */
export function parseTeaConfig(yamlText: string): TeaLoginEntry[] {
  let parsed: unknown;
  try {
    parsed = parse(yamlText, { maxAliasCount: 10 });
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const logins = (parsed as { logins?: unknown }).logins;
  if (!Array.isArray(logins)) return [];
  const entries: TeaLoginEntry[] = [];
  for (const item of logins) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const token = typeof rec.token === "string" ? rec.token.trim() : "";
    if (!url || !token) continue;
    entries.push({
      name: typeof rec.name === "string" ? rec.name.trim() : "",
      url,
      token,
      ...(typeof rec.default === "boolean" ? { default: rec.default } : {}),
    });
  }
  return entries;
}

function teaConfigPaths(userHome: string, env: NodeJS.ProcessEnv): string[] {
  const paths: string[] = [];
  if (env.XDG_CONFIG_HOME) paths.push(join(env.XDG_CONFIG_HOME, "tea", "config.yml"));
  if (env.APPDATA) paths.push(join(env.APPDATA, "tea", "config.yml"));
  paths.push(join(userHome, ".config", "tea", "config.yml"));
  paths.push(join(userHome, "Library", "Application Support", "tea", "config.yml"));
  return [...new Set(paths)];
}

/**
 * Gitea token resolver (§9):
 * 1. OS keychain token (`forge.<providerId>.token`) configured in Settings -> Repo Providers.
 * 2. Inherited `tea` CLI login from `~/.config/tea/config.yml` matching `teaLogin` or `baseUrl`.
 * 3. `GITEA_TOKEN` environment variable when `GITEA_URL` matches `baseUrl`.
 */
export class GiteaAuth {
  private cached: GiteaToken | null = null;
  private missAt = 0;
  private pending: Promise<GiteaToken | null> | null = null;
  private reason: string | null = null;

  constructor(private readonly deps: GiteaAuthDeps) {}

  async token(): Promise<GiteaToken | null> {
    if (this.cached) return this.cached;
    const now = this.deps.now?.() ?? Date.now();
    if (this.missAt && now - this.missAt < (this.deps.missRetryMs ?? 5_000)) return null;
    this.pending ??= this.resolve().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  invalidate(rejected?: GiteaToken): void {
    if (!rejected || this.cached?.value === rejected.value) this.cached = null;
    this.missAt = 0;
  }

  lastReason(): string | null {
    return this.reason;
  }

  async hasStoredToken(): Promise<boolean> {
    return (await this.fromKeychain()) !== null;
  }

  private async resolve(): Promise<GiteaToken | null> {
    const token = (await this.fromKeychain()) ?? this.fromTeaConfig() ?? this.fromEnv();
    if (token) {
      this.cached = token;
      this.missAt = 0;
      this.reason = null;
    } else {
      this.missAt = this.deps.now?.() ?? Date.now();
      this.reason = `No token configured for ${this.deps.config.name}. Add a Personal Access Token in Settings → Repo Providers (or sign in with \`tea login add\`).`;
    }
    return token;
  }

  private async fromKeychain(): Promise<GiteaToken | null> {
    try {
      const key = forgeSecretKey(this.deps.config.id) as StoredSecretKey;
      const value = (await this.deps.secrets.get(key))?.trim();
      return value ? { value, source: "keychain" } : null;
    } catch {
      return null;
    }
  }

  private fromTeaConfig(): GiteaToken | null {
    const home = this.deps.userHome ?? homedir();
    const env = this.deps.env ?? process.env;
    for (const file of teaConfigPaths(home, env)) {
      if (!existsSync(file)) continue;
      try {
        const logins = parseTeaConfig(readFileSync(file, "utf8")).filter((l) =>
          sameForgeBaseUrl(l.url, this.deps.config.baseUrl),
        );
        const wanted = this.deps.config.teaLogin?.trim().toLowerCase();
        const match = wanted
          ? logins.find((l) => l.name.toLowerCase() === wanted)
          : (logins.find((l) => l.default) ?? logins[0]);
        if (match?.token) return { value: match.token, source: "tea" };
      } catch {
        // Ignore unreadable tea config and try next location.
      }
    }
    return null;
  }

  private fromEnv(): GiteaToken | null {
    const env = this.deps.env ?? process.env;
    const token = env.GITEA_TOKEN?.trim();
    const url = env.GITEA_URL?.trim();
    if (!token || !url) return null;
    if (!sameForgeBaseUrl(url, this.deps.config.baseUrl)) return null;
    return { value: token, source: "env" };
  }
}
