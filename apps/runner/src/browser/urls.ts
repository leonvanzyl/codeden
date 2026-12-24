import { isAllowedBrowserUrl } from "@codeden/contracts";
import { CommandError } from "../errors";

const LOCAL_FILE_MESSAGE =
  "The session browser doesn't open files from disk (file:// or a path). Serve the folder over HTTP instead (the project's dev server, or any static file server) and open its http://localhost:<port> address.";

/** `C:\x`, `/x`, `./x`, `~/x`: a path on disk rather than an address. */
const LOCAL_PATH = /^(?:[a-z]:[\\/]|\\|\/(?!\/)|\.{1,2}[\\/]|~[\\/])/i;

/**
 * Validate and normalize a URL for navigation, by the one rule both engines share
 * (`isAllowedBrowserUrl`). A bare `host[:port][/path]` gets `http://`; local files,
 * browser-internal pages (`edge://`, `chrome://`, `devtools://`) and `javascript:` are refused.
 *
 * This is the only way to a `file://` page: every navigation the runner makes comes through here
 * (address bar, agents, new tabs, hand-off), and Chromium itself refuses the ones a page starts
 * (a link, a script, a redirect, a frame, `fetch`) from any page this allows.
 */
export function normalizeUrl(input: string): string {
  const raw = input.trim();
  if (raw === "") throw new CommandError("invalid_url", "URL is empty");
  if (/^(?:view-source:)?file:/i.test(raw) || LOCAL_PATH.test(raw)) {
    throw new CommandError("invalid_url", LOCAL_FILE_MESSAGE);
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(\/|$)/.test(raw);
  const candidate = hasScheme ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new CommandError("invalid_url", `Not a valid URL: ${input}`);
  }
  if (!isAllowedBrowserUrl(url.href)) {
    throw new CommandError("invalid_url", `URL scheme ${url.protocol} is not allowed`);
  }
  return url.href;
}

/** URL of a local dev server on `port`. */
export function devServerUrl(port: number, path = "/"): string {
  return `http://localhost:${port}${path.startsWith("/") ? path : `/${path}`}`;
}
