import { binName, unwrap } from "./command-words";
import { inlineScripts } from "./inline-scripts";
import { MAX_DEPTH } from "./ran-scripts";
import { parseShell, type ShellDialect, type SimpleCommand } from "./shell";

/** A command that opens a pull request, as far as its words say. */
export interface PullRequestCommand {
  /** The head branch it names (without the `owner:`); null when it names none or a variable. */
  head: string | null;
  /** The repository it names (`owner/repo`, or `host/owner/repo`); null when it names none. */
  repo: string | null;
}

/** CLIs whose `pr create` opens a pull request. */
const PR_CLIS: ReadonlySet<string> = new Set(["gh"]);

/** `gh api`'s endpoint for a repository's pull requests; one with a number after it is a read. */
const PULLS_ENDPOINT = /^(?:https:\/\/[^/]+\/)?\/?repos\/([^/]+\/[^/]+)\/pulls$/;

/**
 * The pull requests a command line opens (`gh pr create`, `gh api` posting to a repository's
 * `pulls`), also through a shell (`bash -lc "…"`). The line is read the way a shell splits it, so
 * the same words in a quoted string, a heredoc or a file name don't count, and neither does
 * looking at a pull request (`gh pr view`, `gh pr list`) or asking for help.
 */
export function pullRequestCommands(
  command: string,
  dialect: ShellDialect = "auto",
  depth = 0,
): PullRequestCommand[] {
  return flatten(parseShell(command, dialect)).flatMap((cmd) => {
    const [first, ...args] = unwrap(cmd.words).tokens;
    if (!first) return [];
    const bin = binName(first);
    if (!PR_CLIS.has(bin)) {
      if (depth >= MAX_DEPTH) return [];
      return inlineScripts(bin, args, cmd).flatMap((s) =>
        pullRequestCommands(s.text, s.dialect, depth + 1),
      );
    }
    const found = args[0]?.toLowerCase() === "api" ? apiCall(args) : prCreate(args);
    if (!found) return [];
    // A variable's value isn't known, so a name that holds one says nothing.
    const known = (word: string | null) => (word && !/[$`]/.test(word) ? word : null);
    return [{ head: known(found.head)?.replace(/^[^:]*:/, "") ?? null, repo: known(found.repo) }];
  });
}

/** Every simple command, those in substitutions, subshells and blocks included. */
function flatten(commands: SimpleCommand[]): SimpleCommand[] {
  return commands.flatMap((c) => [
    c,
    ...[...c.nested, ...(c.blocks ?? [])].flatMap((list) => flatten(list)),
  ]);
}

/** The last value given for an option: `-H x`, `-Hx`, `--head x`, `--head=x`. */
function option(args: string[], long: string, short: string): string | null {
  let value: string | null = null;
  args.forEach((arg, i) => {
    if (arg === long || arg === short) value = args[i + 1] ?? null;
    else if (arg.startsWith(`${long}=`)) value = arg.slice(long.length + 1);
    else if (arg.startsWith(short) && !arg.startsWith("--")) {
      value = arg.slice(short.length).replace(/^=/, "");
    }
  });
  return value;
}

function prCreate(args: string[]): PullRequestCommand | null {
  // With their case: `-H` is the head branch, `-h` asks for help.
  const [group, verb, ...rest] = args;
  if (group !== "pr" || (verb !== "create" && verb !== "new")) return null;
  if (rest.some((a) => a === "--help" || a === "-h" || a === "--dry-run")) return null;
  return { head: option(args, "--head", "-H"), repo: option(args, "--repo", "-R") };
}

function apiCall(args: string[]): PullRequestCommand | null {
  const repo = args.map((a) => PULLS_ENDPOINT.exec(a)?.[1]).find(Boolean);
  if (!repo) return null;
  const method = option(args, "--method", "-X");
  // Without a method, `gh api` posts as soon as it is given a field or a body.
  const sends = args.some((a) => /^(-[fF]|--(raw-)?field\b|--input\b)/.test(a));
  if (method ? method.toUpperCase() !== "POST" : !sends) return null;
  const head = args.map((a) => /^(?:-[fF]|--(?:raw-)?field=)?head=(.+)$/.exec(a)?.[1]);
  return {
    head: head.find(Boolean) ?? null,
    // `{owner}/{repo}` is the current folder's repository.
    repo: /[{:]/.test(repo) ? null : repo,
  };
}
