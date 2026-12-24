import { z } from "zod";

/** The tabs of a session's browser (§12.2), what they may open, and what an action changed. */

const BROWSER_URL_SCHEMES = new Set(["http:", "https:", "data:", "blob:"]);

/**
 * Whether a session's browser may open `raw` (an absolute URL), on either engine (§12.2): the web,
 * `about:blank`, `data:` documents (agents use them for test pages) and `blob:` URLs.
 * Browser-internal pages (`chrome://`, `devtools://`, `edge://`), local files (`file://`) and
 * `javascript:` are refused, whoever asks: the page, the toolbar or an agent. An agent's browser
 * tools need no approval, so a `file://` page would read what the permission rules guard.
 */
export function isAllowedBrowserUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "about:") return url.pathname === "blank" || url.pathname === "srcdoc";
  return BROWSER_URL_SCHEMES.has(url.protocol);
}

/** Runner-assigned tab id, unique within a session's browser context (`t1`, `t2`, ...). */
export const BrowserTabId = z.string().min(1).max(100);
export type BrowserTabId = z.infer<typeof BrowserTabId>;

/** One tab of a session's browser context. */
export const BrowserTab = z.object({
  tabId: BrowserTabId,
  url: z.string(),
  title: z.string(),
  /** The tab shown in the panel and targeted when a command omits `tabId`. */
  active: z.boolean(),
  /** The page is loading. This and the next two are absent from older runners. */
  loading: z.boolean().optional(),
  /** There is a page to go back or forward to. */
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
});
export type BrowserTab = z.infer<typeof BrowserTab>;

/** Problems a page ran into: how many, and the first few as one line each (cut by the runner). */
export const BrowserProblems = z.object({
  count: z.int().positive(),
  first: z.array(z.string().max(1_000)).min(1).max(3),
});
export type BrowserProblems = z.infer<typeof BrowserProblems>;

/**
 * What an agent's action or navigation changed beyond the page's content, once the page settled:
 * only what did change is present, so the agent learns about a navigation, a new tab or an error
 * without asking for it.
 */
export const BrowserPageChanges = z.object({
  /** The address the tab is at now. */
  url: z.string().optional(),
  /** The page's title now. */
  title: z.string().optional(),
  /** Tabs the page opened (a popup, `target=_blank`). They stay in the background. */
  openedTabs: z.array(BrowserTab).max(20).optional(),
  /** The tab closed itself. */
  closed: z.literal(true).optional(),
  /** New console errors and uncaught page errors. */
  errors: BrowserProblems.optional(),
  /** Requests that failed or answered with an HTTP error (`POST http://... -> 500`). */
  failedRequests: BrowserProblems.optional(),
  /** File names of the downloads that started. */
  downloads: z.array(z.string().max(1_000)).max(10).optional(),
  /** The page was still waiting for a navigation or a request when the runner stopped waiting. */
  loading: z.literal(true).optional(),
});
export type BrowserPageChanges = z.infer<typeof BrowserPageChanges>;
