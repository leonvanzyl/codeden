import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SecretKey } from "@codeden/contracts";

/** Static `SecretKey` or a dynamic per-provider forge token key (`forge.<id>.token`). */
export type StoredSecretKey = SecretKey | `forge.${string}.token`;

/**
 * Secrets in the OS keychain (§6), e.g. an optional ElevenLabs key or a Gitea token. Values
 * never go to `settings.json`, logs or API responses. On headless Linux hosts without a D-Bus
 * Secret Service daemon, falls back to an owner-only (`0600`) `<home>/secrets.json` file that
 * is guarded like `install-token` (`CODEDEN_CREDENTIAL_FILES`) so tokens survive restarts.
 */
export interface SecretStore {
  readonly backend: "keyring" | "file" | "memory";
  get(key: StoredSecretKey): Promise<string | null>;
  set(key: StoredSecretKey, value: string): Promise<void>;
  delete(key: StoredSecretKey): Promise<void>;
}

/** In-memory store for tests and machines without a usable keychain or data directory. */
export class MemorySecretStore implements SecretStore {
  readonly backend = "memory" as const;
  private readonly values = new Map<string, string>();

  async get(key: StoredSecretKey): Promise<string | null> {
    return this.values.get(key) ?? null;
  }
  async set(key: StoredSecretKey, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: StoredSecretKey): Promise<void> {
    this.values.delete(key);
  }
}

interface SecretsFilePayload {
  version: 1;
  secrets: Record<string, string>;
}

/**
 * Owner-only (`0600`) JSON secret store inside CodeDen's data directory (`<home>/secrets.json`).
 * Used when no persistent OS keychain is available (e.g. headless Linux / remote SSH without
 * D-Bus Secret Service, where `@napi-rs/keyring` would silently fall back to volatile kernel
 * `keyutils` that loses all tokens across SSH sessions and restarts).
 */
export class FileSecretStore implements SecretStore {
  readonly backend = "file" as const;

  constructor(readonly filePath: string) {}

  async get(key: StoredSecretKey): Promise<string | null> {
    const map = this.readAll();
    const val = map[key];
    return typeof val === "string" ? val : null;
  }

  async set(key: StoredSecretKey, value: string): Promise<void> {
    const map = this.readAll();
    map[key] = value;
    this.writeAll(map);
  }

  async delete(key: StoredSecretKey): Promise<void> {
    const map = this.readAll();
    if (!(key in map)) return;
    delete map[key];
    this.writeAll(map);
  }

  private readAll(): Record<string, string> {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(
        `Failed to read secret store ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: Partial<SecretsFilePayload>;
    try {
      parsed = JSON.parse(raw) as Partial<SecretsFilePayload>;
    } catch (error) {
      throw new Error(
        `Secret store ${this.filePath} contains invalid JSON; refusing to overwrite: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !parsed ||
      typeof parsed.secrets !== "object" ||
      parsed.secrets === null ||
      Array.isArray(parsed.secrets)
    ) {
      throw new Error(
        `Secret store ${this.filePath} has an unexpected structure; refusing to overwrite`,
      );
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.secrets)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }

  private writeAll(secrets: Record<string, string>): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const payload: SecretsFilePayload = { version: 1, secrets };
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best effort on filesystems without POSIX permissions (e.g. Windows).
    }
  }
}

interface KeyringEntryOptions {
  linux?: { store?: "secret-service" | "keyutils" };
}

interface KeyringEntry {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deletePassword(): Promise<boolean>;
}
type EntryCtor = new (
  service: string,
  account: string,
  options?: KeyringEntryOptions,
) => KeyringEntry;

/** OS keychain through `@napi-rs/keyring` (Credential Manager, Keychain, Secret Service). */
export class KeyringSecretStore implements SecretStore {
  readonly backend = "keyring" as const;

  constructor(
    private readonly Entry: EntryCtor,
    private readonly service = "codeden",
    private readonly options?: KeyringEntryOptions,
  ) {}

  async get(key: StoredSecretKey): Promise<string | null> {
    return new this.Entry(this.service, key, this.options).getPassword();
  }
  async set(key: StoredSecretKey, value: string): Promise<void> {
    await new this.Entry(this.service, key, this.options).setPassword(value);
  }
  async delete(key: StoredSecretKey): Promise<void> {
    await new this.Entry(this.service, key, this.options).deletePassword();
  }
}

export interface SecretStoreOptions {
  /** CodeDen data directory (`<home>`), used for persistent `secrets.json` fallback on headless hosts. */
  dataDir?: string;
}

/**
 * The OS keychain when a persistent store is reachable (macOS Keychain, Windows Credential
 * Manager, or Linux Secret Service). On headless Linux where Secret Service is unavailable (and
 * `@napi-rs/keyring` would silently fall back to volatile kernel `keyutils`), or when the native
 * module can't load, falls back to an owner-only (`0600`) `<dataDir>/secrets.json` file, or
 * in-memory storage if no `dataDir` was given.
 */
export async function createSecretStore(
  log?: (m: string) => void,
  opts: SecretStoreOptions = {},
): Promise<SecretStore> {
  const fallback = (reason: string): SecretStore => {
    if (opts.dataDir) {
      const file = join(opts.dataDir, "secrets.json");
      log?.(`${reason}; storing secrets in ${file} (0600)`);
      return new FileSecretStore(file);
    }
    log?.(`${reason}; keeping secrets in memory`);
    return new MemorySecretStore();
  };

  let Entry: EntryCtor;
  try {
    const mod = (await import("@napi-rs/keyring")) as unknown as { AsyncEntry: EntryCtor };
    Entry = mod.AsyncEntry;
  } catch (error) {
    return fallback(`keychain unavailable (${String(error)})`);
  }

  if (process.platform === "linux") {
    const linuxOptions: KeyringEntryOptions = { linux: { store: "secret-service" } };
    try {
      await new Entry("codeden", "__codeden_secret_service_probe__", linuxOptions).getPassword();
      return new KeyringSecretStore(Entry, "codeden", linuxOptions);
    } catch {
      return fallback("Linux Secret Service unavailable (headless session)");
    }
  }

  return new KeyringSecretStore(Entry);
}
