import { z } from "zod";

/**
 * Pluggable repository providers / forges (§9): built-in GitHub (`github`) plus any number of
 * user-configured Gitea instances (`gitea`). Tokens live in the OS keychain (`github.token` or
 * `forge.<id>.token`) or are inherited from CLI logins (`gh`, `tea`), never persisted in
 * `settings.json`.
 */

/** Supported repository forge implementations. */
export const ForgeType = z.enum(["github", "gitea"]);
export type ForgeType = z.infer<typeof ForgeType>;

/** Stable identifier for a configured repo provider (`"github"` is the built-in GitHub provider). */
export const ForgeProviderId = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "Use lowercase letters, numbers, hyphens or underscores");
export type ForgeProviderId = z.infer<typeof ForgeProviderId>;

/** Built-in GitHub provider id. */
export const DEFAULT_GITHUB_PROVIDER_ID = "github";
/** Default GitHub web base URL. */
export const DEFAULT_GITHUB_BASE_URL = "https://github.com";

/**
 * Normalize a forge web base URL: validates `http:` or `https:`, rejects embedded credentials,
 * queries and hashes, and strips trailing slashes (preserving any subpath like `/gitea`).
 */
export function normalizeForgeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Provider URL must start with http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Do not include credentials in the provider URL; use the token field instead");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Provider URL must not contain a query string or fragment");
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

/**
 * Canonical forge base URL key: lowercases the origin (scheme + host + default-normalized port)
 * while preserving case-sensitive mount pathnames without trailing slashes.
 */
export function canonicalForgeBaseUrl(raw: string): string {
  try {
    const u = new URL(normalizeForgeBaseUrl(raw));
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

/**
 * True when two forge base URLs point to the same server and mount path: compares origins
 * case-insensitively (scheme + host + default-normalized port) while preserving pathname casing.
 */
export function sameForgeBaseUrl(a: string, b: string): boolean {
  return canonicalForgeBaseUrl(a) === canonicalForgeBaseUrl(b);
}

/** Validated forge web base URL (`http(s)://host[:port][/subpath]`, no trailing slash). */
export const ForgeBaseUrl = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .superRefine((val, ctx) => {
    try {
      normalizeForgeBaseUrl(val);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid provider URL",
      });
    }
  })
  .transform((val) => normalizeForgeBaseUrl(val));

/**
 * A user-configured repo provider stored in `settings.json` (non-secret; tokens are kept in the
 * OS keychain under `forge.<id>.token`).
 */
export const ForgeProviderConfig = z.object({
  id: ForgeProviderId,
  /** Human-readable display name shown in Settings and Project selectors (e.g. "Local Gitea"). */
  name: z.string().trim().min(1).max(60),
  type: ForgeType,
  /** Web base URL, e.g. `http://localhost:3000` or `https://git.example.com`. */
  baseUrl: ForgeBaseUrl,
  /**
   * Optional SSH hostname or `~/.ssh/config` host alias when SSH remotes use a different host
   * than `baseUrl` (e.g. `git.internal` or `gitea-local`).
   */
  sshHost: z.string().trim().min(1).max(255).nullable().default(null),
  /**
   * Optional `tea` CLI login name (Gitea) to inherit credentials from `~/.config/tea/config.yml`
   * when no OS keychain token is stored.
   */
  teaLogin: z.string().trim().min(1).max(100).nullable().default(null),
});
export type ForgeProviderConfig = z.infer<typeof ForgeProviderConfig>;

/** Built-in GitHub provider config (always present, never stored in `settings.json`). */
export const BUILTIN_GITHUB_PROVIDER: ForgeProviderConfig = {
  id: DEFAULT_GITHUB_PROVIDER_ID,
  name: "GitHub",
  type: "github",
  baseUrl: DEFAULT_GITHUB_BASE_URL,
  sshHost: null,
  teaLogin: null,
};

/** Where a forge token came from: `gh` CLI, `tea` CLI config, OS keychain, or environment. */
export const ForgeTokenSource = z.enum(["gh", "tea", "keychain", "env"]);
export type ForgeTokenSource = z.infer<typeof ForgeTokenSource>;

/** Connection check result for one repo provider (the token itself never leaves the server). */
export const ForgeConnection = z.object({
  providerId: ForgeProviderId,
  providerType: ForgeType,
  providerName: z.string(),
  baseUrl: z.string(),
  connected: z.boolean(),
  source: ForgeTokenSource.nullable(),
  hasStoredToken: z.boolean().default(false),
  login: z.string().nullable(),
  message: z.string().nullable(),
});
export type ForgeConnection = z.infer<typeof ForgeConnection>;

/** Summary of one repo provider returned by `GET /api/repo-providers`. */
export const ForgeProviderSummary = z.object({
  config: ForgeProviderConfig,
  builtIn: z.boolean(),
  hasStoredToken: z.boolean(),
  connection: ForgeConnection.nullable().default(null),
});
export type ForgeProviderSummary = z.infer<typeof ForgeProviderSummary>;

/** `GET /api/repo-providers` response. */
export const ForgeProvidersResponse = z.object({
  providers: z.array(ForgeProviderSummary),
});
export type ForgeProvidersResponse = z.infer<typeof ForgeProvidersResponse>;

/** `POST /api/repo-providers` request: add a new Gitea (or custom) repo provider. */
export const CreateForgeProviderRequest = z.object({
  id: ForgeProviderId.optional(),
  name: z.string().trim().min(1).max(60),
  type: z.literal("gitea"),
  baseUrl: ForgeBaseUrl,
  sshHost: z.string().trim().min(1).max(255).nullable().optional(),
  teaLogin: z.string().trim().min(1).max(100).nullable().optional(),
  /** Optional Personal Access Token stored in the OS keychain (never written to settings.json). */
  token: z.string().trim().min(1).max(10_000).optional(),
});
export type CreateForgeProviderRequest = z.infer<typeof CreateForgeProviderRequest>;

/** `PATCH /api/repo-providers/:id` request. */
export const UpdateForgeProviderRequest = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  baseUrl: ForgeBaseUrl.optional(),
  sshHost: z.string().trim().min(1).max(255).nullable().optional(),
  teaLogin: z.string().trim().min(1).max(100).nullable().optional(),
  /** Replace the stored OS keychain token for this provider. */
  token: z.string().trim().min(1).max(10_000).optional(),
  /** Remove the stored OS keychain token for this provider. */
  clearToken: z.boolean().optional(),
});
export type UpdateForgeProviderRequest = z.infer<typeof UpdateForgeProviderRequest>;

/**
 * Repository coordinates for any forge-backed project (GitHub or Gitea).
 */
export const ForgeRepo = z.object({
  /** Configured repo provider id (`"github"` for built-in GitHub, or a Gitea provider id). */
  providerId: ForgeProviderId.default(DEFAULT_GITHUB_PROVIDER_ID),
  /** Forge implementation type (`"github"` or `"gitea"`). */
  providerType: ForgeType.default("github"),
  /** Web base URL of the forge (`"https://github.com"`, `"http://localhost:3000"`, ...). */
  baseUrl: z.string().min(1).default(DEFAULT_GITHUB_BASE_URL),
  owner: z.string().min(1),
  repo: z.string().min(1),
  remoteUrl: z.string().min(1),
  defaultBranch: z.string().min(1),
  /** True when the user explicitly pinned this provider/repo in project settings. */
  manual: z.boolean().default(false),
});
export type ForgeRepo = z.infer<typeof ForgeRepo>;

/** Valid single path segment for a forge repository owner or repo name. */
export const ForgeRepoSegment = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/, "Use letters, numbers, dots, hyphens or underscores")
  .refine((val) => val !== "." && val !== "..", "Invalid repository name segment");

/**
 * Per-project repo provider selection (`POST /api/projects`, `PATCH /api/projects/:id`):
 * - `auto`: follow `origin` auto-detection against GitHub and configured Gitea providers.
 * - `local`: keep this project local-only (ignore git remotes).
 * - `pinned`: bind this project explicitly to a configured provider (optionally overriding `owner`/`repo`).
 */
export const ProjectForgeSelection = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }),
  z.object({ mode: z.literal("local") }),
  z.object({
    mode: z.literal("pinned"),
    providerId: ForgeProviderId,
    owner: ForgeRepoSegment.optional(),
    repo: ForgeRepoSegment.optional(),
  }),
]);
export type ProjectForgeSelection = z.infer<typeof ProjectForgeSelection>;

/** Keychain secret key for a repo provider's token. */
export function forgeSecretKey(providerId: string): string {
  return providerId === DEFAULT_GITHUB_PROVIDER_ID ? "github.token" : `forge.${providerId}.token`;
}

/** True when `key` is a valid dynamic forge token keychain key (`forge.<id>.token`). */
export function isForgeSecretKey(key: string): boolean {
  return /^forge\.[a-z0-9][a-z0-9_-]{0,39}\.token$/.test(key);
}

/** Human-readable forge name for labels and prompts. */
export function forgeDisplayName(type: ForgeType, providerName?: string): string {
  if (providerName?.trim()) return providerName.trim();
  return type === "gitea" ? "Gitea" : "GitHub";
}

/** Web URL of an issue on its forge. */
export function forgeIssueUrl(
  repo: Pick<ForgeRepo, "baseUrl" | "owner" | "repo">,
  number: number,
): string {
  const base = repo.baseUrl.replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${number}`;
}

/** Web URL of a pull request on its forge (`/pull/N` on GitHub, `/pulls/N` on Gitea). */
export function forgePrUrl(
  repo: Pick<ForgeRepo, "providerType" | "baseUrl" | "owner" | "repo">,
  number: number,
): string {
  const base = repo.baseUrl.replace(/\/+$/, "");
  const segment = repo.providerType === "gitea" ? "pulls" : "pull";
  return `${base}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/${segment}/${number}`;
}

/**
 * Web URL of a file committed on `commitSha` that renders inline in markdown comments
 * (including private repos).
 */
export function forgeRawBlobUrl(
  repo: Pick<ForgeRepo, "providerType" | "baseUrl" | "owner" | "repo">,
  commitSha: string,
  path: string,
): string {
  const base = repo.baseUrl.replace(/\/+$/, "");
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  if (repo.providerType === "gitea") {
    return `${base}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/raw/commit/${commitSha}/${encoded}`;
  }
  return `${base}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/blob/${commitSha}/${encoded}?raw=true`;
}

/** HTTP(S) git clone URL for a forge repository. */
export function forgeCloneUrl(repo: Pick<ForgeRepo, "baseUrl" | "owner" | "repo">): string {
  const base = repo.baseUrl.replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}.git`;
}

/**
 * Origin (`scheme://host[:port]`) of a forge base URL, used as the git credential scope so
 * brokered tokens never leak to another host.
 */
export function forgeCredentialScope(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** One step inside a CI workflow job (GitHub Actions or Gitea Actions). */
export const ForgeCiStep = z.object({
  number: z.int().nonnegative(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type ForgeCiStep = z.infer<typeof ForgeCiStep>;

/** One job inside a CI workflow run, including its ordered step statuses. */
export const ForgeCiJob = z.object({
  id: z.int().positive(),
  runId: z.int().positive(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  url: z.string().nullable(),
  runnerName: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  steps: z.array(ForgeCiStep).default([]),
});
export type ForgeCiJob = z.infer<typeof ForgeCiJob>;

/** One CI workflow run (GitHub Actions or Gitea Actions). */
export const ForgeCiRun = z.object({
  id: z.int().positive(),
  runNumber: z.int().nonnegative().nullable(),
  attempt: z.int().positive().nullable(),
  name: z.string(),
  path: z.string().nullable(),
  event: z.string().nullable(),
  headBranch: z.string().nullable(),
  headSha: z.string().nullable(),
  status: z.string(),
  conclusion: z.string().nullable(),
  url: z.string().nullable(),
  createdAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ForgeCiRun = z.infer<typeof ForgeCiRun>;

/** One artifact produced by a CI workflow run. */
export const ForgeCiArtifact = z.object({
  id: z.int().positive(),
  name: z.string(),
  sizeBytes: z.int().nonnegative(),
  expired: z.boolean(),
  createdAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});
export type ForgeCiArtifact = z.infer<typeof ForgeCiArtifact>;
