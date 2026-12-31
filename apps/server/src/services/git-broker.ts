import {
  DEFAULT_GITHUB_PROVIDER_ID,
  type ForgeProviderConfig,
  forgeCloneUrl,
  forgeCredentialScope,
  GitCredential,
  type Project,
  projectForge,
} from "@codeden/contracts";
import type { Exec } from "./exec";
import { parseForgeRemote, parseGitHubRemote } from "./projects/detect";
import { isRemoteRunner, type RunnerPort } from "./runner-port";

/**
 * Git for runners that don't share the server's disk (`docs/remote-runners.md` §9): where they
 * clone a project from, and the credential the server brokers for one git operation (§9.2,
 * option A). The home runner gets no credential: it uses the user's own git setup, as before.
 */
export interface GitBroker {
  /** The URL such a runner clones the project from; null when it has no usable `origin`. */
  cloneUrl(project: Project): Promise<string | null>;
  /** The credential for one clone, fetch or push of `remoteUrl` on `runner`, if any. */
  credentialFor(runner: RunnerPort, remoteUrl: string | null): Promise<GitCredential | undefined>;
  /** The credential for a push of a session's clone of `project` (its `origin`), if any. */
  credentialForProject(
    runner: RunnerPort,
    project: Project | null,
  ): Promise<GitCredential | undefined>;
}

export interface GitBrokerDeps {
  exec: Exec;
  /** The user's GitHub token (`GithubAuth`), or null when GitHub isn't connected. */
  token: () => Promise<string | null>;
  /** Optional configured repo providers (`Settings.repoProviders`) for Gitea brokering. */
  providers?: () => ForgeProviderConfig[];
  /** Optional per-provider token lookup (falls back to `token()` for GitHub). */
  tokenForProvider?: (providerId: string) => Promise<string | null>;
  /** Optional authenticated login lookup for providers that verify HTTP Basic username (e.g. Gitea). */
  usernameForProvider?: (providerId: string) => Promise<string | null>;
}

/** The only host the built-in GitHub token is sent for. */
const GITHUB_HOST = "github.com";

/** The https URL of a GitHub repository, which the brokered token works with. */
export function githubCloneUrl(owner: string, repo: string): string {
  return `https://${GITHUB_HOST}/${owner}/${repo}.git`;
}

/** `url` without a user name or password (a token someone put into their remote). */
function withoutUserInfo(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * True when the built-in GitHub token may go with an operation on `remoteUrl`: https to
 * github.com itself, on the default port, with no credentials of its own in the URL.
 */
export function isGitHubHttpsRemote(remoteUrl: string): boolean {
  try {
    const url = new URL(remoteUrl);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === GITHUB_HOST &&
      url.port === "" &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

/** Match an HTTP(S) remote URL (without embedded userinfo) to a configured Gitea provider. */
function matchConfiguredHttpProvider(
  remoteUrl: string,
  providers: readonly ForgeProviderConfig[],
): ForgeProviderConfig | null {
  let url: URL;
  try {
    url = new URL(remoteUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  for (const provider of providers) {
    try {
      const base = new URL(provider.baseUrl);
      if (base.origin.toLowerCase() !== url.origin.toLowerCase()) continue;
      const prefix = base.pathname.replace(/\/+$/, "");
      if (!prefix || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
        return provider;
      }
    } catch {}
  }
  return null;
}

export function createGitBroker(deps: GitBrokerDeps): GitBroker {
  const providers = () => deps.providers?.() ?? [];
  const broker: GitBroker = {
    async cloneUrl(project) {
      // A forge project clones over its provider's HTTP(S) base URL so the brokered token works
      // whatever its remote is locally (ssh, scp-style).
      const forge = projectForge(project);
      if (forge) return forgeCloneUrl(forge);
      const result = await deps.exec("git", ["-C", project.path, "remote", "get-url", "origin"], {
        timeoutMs: 10_000,
      });
      const origin = result.code === 0 ? result.stdout.trim() : "";
      if (!origin) return null;
      const matched = parseForgeRemote(origin, providers());
      if (matched) {
        return forgeCloneUrl({
          baseUrl: matched.provider.baseUrl,
          owner: matched.owner,
          repo: matched.repo,
        });
      }
      const github = parseGitHubRemote(origin);
      return github ? githubCloneUrl(github.owner, github.repo) : withoutUserInfo(origin);
    },
    async credentialFor(runner, remoteUrl) {
      if (!isRemoteRunner(runner) || !remoteUrl) return undefined;
      if (isGitHubHttpsRemote(remoteUrl)) {
        const token = deps.tokenForProvider
          ? await deps.tokenForProvider(DEFAULT_GITHUB_PROVIDER_ID)
          : await deps.token();
        const scope = `https://${GITHUB_HOST}`;
        return token ? { scope, username: "x-access-token", password: token } : undefined;
      }
      const provider = matchConfiguredHttpProvider(remoteUrl, providers());
      if (!provider || !deps.tokenForProvider) return undefined;
      const scope = forgeCredentialScope(provider.baseUrl);
      if (!scope) return undefined;
      const token = await deps.tokenForProvider(provider.id);
      if (!token) return undefined;
      const login = (await deps.usernameForProvider?.(provider.id).catch(() => null))?.trim();
      const parsed = GitCredential.safeParse(
        login
          ? { scope, username: login, password: token }
          : { scope, username: token, password: "x-oauth-basic" },
      );
      return parsed.success ? parsed.data : undefined;
    },
    async credentialForProject(runner, project) {
      if (!isRemoteRunner(runner) || !project) return undefined;
      return broker.credentialFor(runner, await broker.cloneUrl(project));
    },
  };
  return broker;
}
