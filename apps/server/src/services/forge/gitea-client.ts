import { CODEDEN_VERSION, type ForgeProviderConfig } from "@codeden/contracts";
import { errorMessage, ServiceError } from "../errors";
import { GithubNotConnectedError, GithubRateLimitError } from "../github/client";
import type { GiteaAuth } from "./gitea-auth";

export interface GiteaClientDeps {
  config: ForgeProviderConfig;
  auth: GiteaAuth;
  /** Custom fetch (tests point at a fake Gitea server). */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface GiteaRequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  accept?: string;
  rawText?: boolean;
}

export interface GiteaResponse<T> {
  status: number;
  data: T;
  headers: Headers;
}

/** Gitea's default `API.MAX_RESPONSE_ITEMS` is 50; stay within it for reliable pagination. */
export const GITEA_PAGE_LIMIT = 50;

/**
 * Authenticated HTTP client for Gitea REST API v1 (`<baseUrl>/api/v1/...`).
 * Handles 401 token refresh once, rate limits, pagination, and maps HTTP errors to the same
 * `ServiceError` codes CodeDen's factory and UI expect.
 */
export class GiteaClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly deps: GiteaClientDeps) {
    this.apiBase = `${deps.config.baseUrl.replace(/\/+$/, "")}/api/v1`;
    this.fetchImpl = deps.fetch ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? 30_000;
  }

  /** Run an authenticated JSON (or raw text) request against Gitea `/api/v1`. */
  async request<T>(path: string, opts: GiteaRequestOptions = {}): Promise<GiteaResponse<T>> {
    const token = await this.deps.auth.token();
    if (!token) {
      throw new GithubNotConnectedError(
        this.deps.auth.lastReason() ?? `${this.deps.config.name} is not connected`,
      );
    }
    const res = await this.send<T>(path, opts, token.value);
    if (res.status !== 401) return this.unwrap(res);

    // Token may have been rotated in Settings or tea config: re-read once.
    this.deps.auth.invalidate(token);
    const fresh = await this.deps.auth.token();
    if (!fresh || fresh.value === token.value) {
      throw new GithubNotConnectedError(
        `${this.deps.config.name} rejected the token. Update it in Settings → Repo Providers.`,
      );
    }
    const retry = await this.send<T>(path, opts, fresh.value);
    if (retry.status === 401) {
      this.deps.auth.invalidate(fresh);
      throw new GithubNotConnectedError(
        `${this.deps.config.name} rejected the token. Update it in Settings → Repo Providers.`,
      );
    }
    return this.unwrap(retry);
  }

  /** Convenience helper returning just `response.data`. */
  async json<T>(path: string, opts: GiteaRequestOptions = {}): Promise<T> {
    return (await this.request<T>(path, opts)).data;
  }

  /** Fetch raw text (e.g. `.diff` endpoint). */
  async text(path: string, opts: Omit<GiteaRequestOptions, "rawText"> = {}): Promise<string> {
    return (
      await this.request<string>(path, {
        ...opts,
        accept: opts.accept ?? "text/plain",
        rawText: true,
      })
    ).data;
  }

  /**
   * Download raw bytes (e.g. CI job logs or artifact zip) with a hard byte limit and safe redirect
   * handling: `Authorization` is stripped if a redirect leaves this provider's exact origin+subpath.
   */
  async download(
    path: string,
    opts: {
      maxBytes: number;
      tail?: boolean;
      accept?: string;
      query?: GiteaRequestOptions["query"];
    },
  ): Promise<Buffer> {
    const token = await this.deps.auth.token();
    if (!token) {
      throw new GithubNotConnectedError(
        this.deps.auth.lastReason() ?? `${this.deps.config.name} is not connected`,
      );
    }
    const base = new URL(this.deps.config.baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    const withinProvider = (u: URL): boolean =>
      u.origin.toLowerCase() === base.origin.toLowerCase() &&
      (!basePath || u.pathname === basePath || u.pathname.startsWith(`${basePath}/`));

    const runDownload = async (tok: string): Promise<Response> => {
      let current = new URL(this.buildUrl(path, opts.query));
      for (let redirects = 0; ; redirects++) {
        const headers: Record<string, string> = {
          Accept: opts.accept ?? "*/*",
          "User-Agent": `codeden/${CODEDEN_VERSION}`,
        };
        if (withinProvider(current)) headers.Authorization = `token ${tok}`;
        let res: Response;
        try {
          res = await this.fetchImpl(current, {
            method: "GET",
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(this.timeoutMs),
          });
        } catch (error) {
          throw new ServiceError(
            502,
            "github_error",
            `${this.deps.config.name} download failed: ${errorMessage(error)}`,
          );
        }
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel();
          if (redirects >= 5) {
            throw new ServiceError(
              502,
              "github_error",
              `${this.deps.config.name}: too many redirects`,
            );
          }
          const next = new URL(location, current);
          if (
            (next.protocol !== "http:" && next.protocol !== "https:") ||
            next.username ||
            next.password
          ) {
            throw new ServiceError(403, "address_blocked", "Unsafe download redirect blocked");
          }
          current = next;
          continue;
        }
        return res;
      }
    };

    let res = await runDownload(token.value);
    if (res.status === 401) {
      await res.body?.cancel();
      this.deps.auth.invalidate(token);
      const fresh = await this.deps.auth.token();
      if (!fresh || fresh.value === token.value) {
        throw new GithubNotConnectedError(
          `${this.deps.config.name} rejected the token. Update it in Settings → Repo Providers.`,
        );
      }
      res = await runDownload(fresh.value);
      if (res.status === 401) {
        await res.body?.cancel();
        this.deps.auth.invalidate(fresh);
        throw new GithubNotConnectedError(
          `${this.deps.config.name} rejected the token. Update it in Settings → Repo Providers.`,
        );
      }
    }

    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      let data: unknown = raw;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {}
      throw toGiteaError(this.deps.config.name, res.status, data, res.headers);
    }

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (!opts.tail && Number.isFinite(declared) && declared > opts.maxBytes) {
      await res.body?.cancel();
      throw new ServiceError(
        413,
        "too_large",
        `${this.deps.config.name}: download exceeds ${opts.maxBytes} byte limit`,
      );
    }

    const chunks: Uint8Array[] = [];
    let size = 0;
    let totalStreamed = 0;
    const maxStreamBytes = opts.tail
      ? Math.max(opts.maxBytes * 10, 20 * 1024 * 1024)
      : opts.maxBytes;
    try {
      for await (const chunk of res.body ?? []) {
        totalStreamed += chunk.length;
        if (!opts.tail && totalStreamed > opts.maxBytes) {
          await res.body?.cancel();
          throw new ServiceError(
            413,
            "too_large",
            `${this.deps.config.name}: download exceeds ${opts.maxBytes} byte limit`,
          );
        }
        chunks.push(chunk);
        size += chunk.length;
        if (opts.tail) {
          while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= opts.maxBytes) {
            size -= chunks.shift()?.length ?? 0;
          }
          if (totalStreamed >= maxStreamBytes) {
            await res.body?.cancel();
            break;
          }
        }
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        502,
        "github_error",
        `${this.deps.config.name} download interrupted: ${errorMessage(error)}`,
      );
    }
    const merged = Buffer.concat(chunks);
    return opts.tail && merged.byteLength > opts.maxBytes
      ? merged.subarray(merged.byteLength - opts.maxBytes)
      : merged;
  }

  /** Paginate a Gitea list endpoint (`page=1..maxPages`, `limit=50`). */
  async paginate<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined> = {},
    maxPages = 20,
  ): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.json<T[]>(path, {
        query: { ...query, page, limit: GITEA_PAGE_LIMIT },
      });
      if (!Array.isArray(items) || items.length === 0) break;
      out.push(...items);
      if (items.length < GITEA_PAGE_LIMIT) break;
    }
    return out;
  }

  private buildUrl(path: string, query?: GiteaRequestOptions["query"]): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.apiBase}${cleanPath}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  private async send<T>(
    path: string,
    opts: GiteaRequestOptions,
    token: string,
  ): Promise<{ status: number; data: unknown; headers: Headers }> {
    const url = this.buildUrl(path, opts.query);
    const headers: Record<string, string> = {
      Authorization: `token ${token}`,
      Accept: opts.accept ?? "application/json",
      "User-Agent": `codeden/${CODEDEN_VERSION}`,
      ...opts.headers,
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: opts.method ?? "GET",
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ServiceError(
        502,
        "github_error",
        `${this.deps.config.name} request failed: ${errorMessage(error)}`,
      );
    }
    if (res.status === 204 || res.status === 304) {
      return { status: res.status, data: null as T, headers: res.headers };
    }
    const raw = await res.text();
    if (opts.rawText && res.ok) {
      return { status: res.status, data: raw, headers: res.headers };
    }
    if (!raw) return { status: res.status, data: null, headers: res.headers };
    try {
      return { status: res.status, data: JSON.parse(raw), headers: res.headers };
    } catch {
      return { status: res.status, data: raw, headers: res.headers };
    }
  }

  private unwrap<T>(res: { status: number; data: unknown; headers: Headers }): GiteaResponse<T> {
    if ((res.status >= 200 && res.status < 300) || res.status === 304) {
      return res as GiteaResponse<T>;
    }
    throw toGiteaError(this.deps.config.name, res.status, res.data, res.headers);
  }
}

export function toGiteaError(
  providerName: string,
  status: number,
  data: unknown,
  headers: Headers,
): Error {
  const payload = data as { message?: string; errors?: string[] } | string | null;
  const base =
    typeof payload === "string" ? payload.slice(0, 300) : payload?.message || `HTTP ${status}`;
  const details =
    typeof payload === "object" && payload && Array.isArray(payload.errors)
      ? payload.errors.filter(Boolean)
      : [];
  const message =
    details.length > 0
      ? `${providerName}: ${base} (${details.join("; ")})`
      : `${providerName}: ${base}`;

  if (status === 429) {
    const retryAfter = Number(headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 60_000;
    return new GithubRateLimitError(Date.now() + waitMs);
  }
  if (status === 404) return new ServiceError(404, "github_not_found", message);
  if (status === 403) return new ServiceError(403, "github_forbidden", message);
  if (status === 409) return new ServiceError(409, "github_conflict", message);
  if (status === 422) return new ServiceError(422, "github_validation", message);
  if (status === 405) return new ServiceError(409, "github_not_allowed", message);
  return new ServiceError(502, "github_error", message);
}
