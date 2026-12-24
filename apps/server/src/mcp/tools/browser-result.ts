import {
  type BrowserDialog,
  type BrowserPageChanges,
  type BrowserProblems,
  DIALOG_TIMEOUT_MS,
} from "@codeden/contracts";

/**
 * What an agent reads after a browser action: the action, then only what it changed (a new
 * address, a new tab, errors), so it knows whether to look at the page again.
 */

const minutes = Math.round(DIALOG_TIMEOUT_MS / 60_000);

export function describeDialog(dialog: BrowserDialog): string {
  const kind = dialog.type === "beforeunload" ? '"Leave this page?" (beforeunload)' : dialog.type;
  return dialog.message ? `${kind} dialog "${dialog.message}"` : `${kind} dialog`;
}

/** What an agent reads when a page dialog is open: what it says, and how to answer it. */
export function dialogNote(dialog: BrowserDialog): string {
  const choices =
    dialog.type === "beforeunload"
      ? "accept: true to leave the page, false to stay"
      : dialog.type === "alert"
        ? "accept: true to close it"
        : "accept: true for OK, false for Cancel";
  const prompt =
    dialog.type === "prompt"
      ? `; promptText is what the prompt returns (default "${dialog.defaultValue ?? ""}")`
      : "";
  return `${dialog.type === "alert" ? "An" : "A"} ${describeDialog(dialog)} is open on tab ${dialog.tabId} (dialogId "${dialog.dialogId}"). The page waits until it is answered: call browser_dialog with that dialogId and ${choices}${prompt}. Unanswered, it is dismissed after ${minutes} minutes.`;
}

/** `2 console errors: a | b`, with how many more there were. */
function problemLine(what: string, { count, first }: BrowserProblems): string {
  const more = count - first.length;
  const noun = `${count} ${what}${count === 1 ? "" : "s"}`;
  return `${noun}: ${first.join(" | ")}${more > 0 ? ` | and ${more} more (browser_logs)` : ""}`;
}

export function changeLines(changes: BrowserPageChanges | undefined): string[] {
  if (!changes) return [];
  const lines: string[] = [];
  if (changes.closed) lines.push("The tab closed.");
  if (changes.url) {
    lines.push(`Page is now ${changes.url}${changes.title ? ` "${changes.title}"` : ""}`);
  } else if (changes.title) lines.push(`Page title is now "${changes.title}"`);
  for (const tab of changes.openedTabs ?? []) {
    lines.push(
      `Opened tab ${tab.tabId} in the background: ${tab.title || "(untitled)"} - ${tab.url}`,
    );
  }
  if (changes.downloads) lines.push(`Download started: ${changes.downloads.join(", ")}`);
  if (changes.errors) lines.push(problemLine("console error", changes.errors));
  if (changes.failedRequests) lines.push(problemLine("failed request", changes.failedRequests));
  if (changes.loading)
    lines.push("The page is still loading: wait for what you need with browser_wait.");
  return lines;
}

/** `text`, then what the action changed, then the dialog it opened. */
export function actionReply(
  text: string,
  result: { dialog?: BrowserDialog; changes?: BrowserPageChanges },
): string {
  return [
    text,
    ...changeLines(result.changes),
    ...(result.dialog ? [dialogNote(result.dialog)] : []),
  ].join("\n");
}
