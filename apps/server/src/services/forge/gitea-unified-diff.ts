import type { GithubPrDiffFile } from "@codeden/contracts";

/** Minimal Gitea PR file shape from `GET /repos/{owner}/{repo}/pulls/{index}/files`. */
export interface GiteaChangedFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
}

const C_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
};

function decodeGitQuoted(inner: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const oct = /^[0-7]{3}/.exec(inner.slice(i + 1));
      if (oct) {
        bytes.push(Number.parseInt(oct[0], 8));
        i += 3;
        continue;
      }
      const next = inner[i + 1] ?? "";
      const mapped = C_ESCAPES[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 1;
        continue;
      }
    }
    const cp = inner.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
    if (cp > 0xffff) i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function unquoteGitPath(raw: string, stripPrefix = true): string {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? decodeGitQuoted(trimmed.slice(1, -1))
      : trimmed;
  return stripPrefix ? unquoted.replace(/^[ab]\//, "") : unquoted;
}

function parseDiffHeaderPaths(headerLine: string): { a: string; b: string } | null {
  const rest = headerLine.slice("diff --git ".length).trim();
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted?.[1] && quoted[2]) {
    return { a: unquoteGitPath(quoted[1]), b: unquoteGitPath(quoted[2]) };
  }
  // Unquoted paths containing spaces (e.g. `a/dir/my file.ts b/dir/my file.ts`).
  if (rest.startsWith("a/")) {
    const marker = " b/";
    let idx = rest.indexOf(marker, 2);
    while (idx !== -1) {
      const a = rest.slice(2, idx);
      const b = rest.slice(idx + marker.length);
      if (a === b) return { a, b };
      idx = rest.indexOf(marker, idx + 1);
    }
    const last = rest.lastIndexOf(marker);
    if (last > 2) return { a: rest.slice(2, last), b: rest.slice(last + marker.length) };
  }
  return null;
}

function parseSectionPaths(section: string): { a: string; b: string } | null {
  const lines = section.split(/\r?\n/);
  let fromPath: string | null = null;
  let toPath: string | null = null;
  for (let i = 1; i < Math.min(lines.length, 15); i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("rename from ")) {
      fromPath = unquoteGitPath(line.slice("rename from ".length), false);
    } else if (line.startsWith("rename to ")) {
      toPath = unquoteGitPath(line.slice("rename to ".length), false);
    } else if (line.startsWith("--- ")) {
      const raw = line.slice(4).split("\t", 1)[0] ?? "";
      if (raw.trim() !== "/dev/null") fromPath = unquoteGitPath(raw);
    } else if (line.startsWith("+++ ")) {
      const raw = line.slice(4).split("\t", 1)[0] ?? "";
      if (raw.trim() !== "/dev/null") toPath = unquoteGitPath(raw);
    }
  }
  if (fromPath || toPath) {
    const a = fromPath ?? toPath ?? "";
    const b = toPath ?? fromPath ?? "";
    if (a || b) return { a, b };
  }
  return parseDiffHeaderPaths(lines[0] ?? "");
}

/**
 * Split a full git unified diff (as returned by Gitea's `GET /pulls/{index}.diff`) into a map
 * from file path (`b/<path>` or `a/<path>` for deletions) to its complete `diff --git ...` patch.
 */
export function splitUnifiedDiff(diffText: string): Map<string, string> {
  const byPath = new Map<string, string>();
  if (!diffText.trim()) return byPath;
  const sections = diffText.split(/(?=^diff --git )/m);
  for (const section of sections) {
    if (!section.startsWith("diff --git ")) continue;
    const parsed = parseSectionPaths(section);
    if (!parsed) continue;
    const normalized = section.endsWith("\n") ? section : `${section}\n`;
    byPath.set(parsed.b, normalized);
    if (parsed.a !== parsed.b && !byPath.has(parsed.a)) byPath.set(parsed.a, normalized);
  }
  return byPath;
}

function normalizeGiteaFileStatus(status: string): string {
  switch (status.toLowerCase()) {
    case "deleted":
      return "removed";
    case "changed":
      return "modified";
    default:
      return status.toLowerCase();
  }
}

/** Combine Gitea's `/pulls/{index}/files` metadata with per-file unified patches from `.diff`. */
export function combineGiteaPrFiles(
  files: readonly GiteaChangedFile[],
  diffText: string,
): GithubPrDiffFile[] {
  const patches = splitUnifiedDiff(diffText);
  return files.map((f) => ({
    path: f.filename,
    ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
    status: normalizeGiteaFileStatus(f.status),
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    patch:
      patches.get(f.filename) ??
      (f.previous_filename ? patches.get(f.previous_filename) : null) ??
      null,
  }));
}

/**
 * Extract the hunk-only patch from one `diff --git` section for `prDiffKey` fingerprinting.
 * Strips volatile `index <old>..<new>` blob hashes (which change when the base branch moves
 * elsewhere in the same file) while preserving mode changes (`old mode` -> `new mode`) and
 * returning `null` for binary or patchless entries so the caller falls back to blob SHA hashing.
 */
export function extractDiffPatchForKey(section: string): string | null {
  const lines = section.split(/\r?\n/);
  let oldMode: string | null = null;
  let newMode: string | null = null;
  let specialMode: string | null = null;
  let hunkIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ")) {
      hunkIndex = i;
      break;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      return null;
    }
    if (line.startsWith("old mode ")) oldMode = line.slice("old mode ".length).trim();
    else if (line.startsWith("new mode ")) newMode = line.slice("new mode ".length).trim();
    else if (line.startsWith("new file mode ")) {
      const m = line.slice("new file mode ".length).trim();
      if (m !== "100644") specialMode = `new:${m}`;
    } else if (line.startsWith("deleted file mode ")) {
      const m = line.slice("deleted file mode ".length).trim();
      if (m !== "100644") specialMode = `del:${m}`;
    }
  }
  const modePrefix =
    oldMode && newMode && oldMode !== newMode
      ? `mode:${oldMode}->${newMode}`
      : specialMode
        ? `mode:${specialMode}`
        : null;
  if (hunkIndex === -1) {
    return oldMode && newMode && oldMode !== newMode ? `mode:${oldMode}->${newMode}` : null;
  }
  const body = lines.slice(hunkIndex).join("\n").replace(/\n+$/, "");
  return modePrefix ? `${modePrefix}\n${body}` : body;
}
