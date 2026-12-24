import { setTimeout as delay } from "node:timers/promises";
import type { BrowserDialog, BrowserPageChanges, BrowserProblems } from "@codeden/contracts";
import type { Download, Frame, Page, Request, Response } from "playwright-core";
import type { BrowserSession } from "./session";
import { DOM_MAX_MS, type PageActivity, QUIET_MS, waitUntilSettled } from "./settle";
import { isMainFrame } from "./tab-status";

/** An action's result: the dialog it opened, which now waits for an answer, and what changed. */
export interface ActionResult {
  dialog?: BrowserDialog;
  changes?: BrowserPageChanges;
}

/** Problems listed with their text; the rest are only counted. */
const MAX_LISTED = 3;
/** Longest line of a listed problem. */
const MAX_LINE = 300;

/**
 * Resolves once nothing in the page's body changed for `QUIET_MS`, or after `DOM_MAX_MS`. Inline
 * style changes don't count: script-driven animations write them on every frame. A string, so it
 * runs in the page's realm (the runner has no DOM types).
 */
const DOM_QUIET = `new Promise((resolve) => {
  const root = document.body ?? document.documentElement;
  let timer;
  const done = () => {
    observer.disconnect();
    clearTimeout(timer);
    clearTimeout(limit);
    resolve(true);
  };
  const rest = () => {
    clearTimeout(timer);
    timer = setTimeout(done, ${QUIET_MS});
  };
  const observer = new MutationObserver((records) => {
    if (records.some((r) => r.type !== "attributes" || r.attributeName !== "style")) rest();
  });
  const limit = setTimeout(done, ${DOM_MAX_MS});
  if (root) {
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
  }
  rest();
})`;

/** Requests a page's content waits on; images, fonts and media don't hold an action up. */
const AWAITED = new Set(["document", "stylesheet", "script", "xhr", "fetch"]);

/** Follows one tab from just before an agent's action until its page settled. */
class ActionWatch implements PageActivity {
  private readonly page: Page;
  private readonly url: string;
  private readonly title: string;
  private readonly tabs: ReadonlySet<string>;
  /** The last log entry before the action: later ones are its doing. */
  private readonly logMark: number;
  private readonly open = new Set<Request>();
  private readonly downloads: string[] = [];
  /** The main frame's navigation that hasn't reached its new page yet. */
  private navigation: Request | null = null;
  /** When a request or navigation last moved on. */
  private movedAt = Number.NEGATIVE_INFINITY;
  private waiting: (() => void)[] = [];
  private loading = false;

  constructor(
    private readonly session: BrowserSession,
    private readonly tabId: string,
  ) {
    this.page = session.page(tabId);
    const tabs = session.listTabs();
    const tab = session.tab(tabId);
    this.url = tab.url;
    this.title = tab.title;
    this.tabs = new Set(tabs.map((t) => t.tabId));
    this.logMark = session.logs.lastId;
    this.page.on("request", this.onRequest);
    this.page.on("response", this.onResponse);
    this.page.on("requestfailed", this.onDone);
    this.page.on("framenavigated", this.onNavigated);
    this.page.on("download", this.onDownload);
    this.page.on("close", this.wake);
  }

  stop(): void {
    this.page.off("request", this.onRequest);
    this.page.off("response", this.onResponse);
    this.page.off("requestfailed", this.onDone);
    this.page.off("framenavigated", this.onNavigated);
    this.page.off("download", this.onDownload);
    this.page.off("close", this.wake);
    this.wake();
  }

  async settle(): Promise<void> {
    this.loading = !(await waitUntilSettled(this));
  }

  interrupted(): boolean {
    return this.page.isClosed() || this.session.dialogs.get(this.tabId) !== undefined;
  }

  navigating(): boolean {
    return this.navigation !== null;
  }

  openRequests(): number {
    return this.open.size;
  }

  networkQuietFor(): number {
    return performance.now() - this.movedAt;
  }

  async domQuiet(maxMs: number): Promise<void> {
    if (this.interrupted() || maxMs <= 0) return;
    const quiet = this.page.evaluate(DOM_QUIET).catch(async () => {
      // The document went away under it (a navigation): the new one gets its turn.
      await this.page
        .waitForLoadState("domcontentloaded", { timeout: maxMs })
        .catch(() => undefined);
      await this.page.evaluate(DOM_QUIET).catch(() => undefined);
    });
    // The page may be paused or busy and never answer.
    await Promise.race([quiet, delay(maxMs, undefined, { ref: false })]);
  }

  progress(maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, maxMs);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** What changed beyond the page's content; undefined when nothing did. */
  async changes(): Promise<BrowserPageChanges | undefined> {
    const { page, session, tabId } = this;
    const closed = page.isClosed();
    const tabsNow = session.isClosed ? [] : session.listTabs();
    const url = tabsNow.find((t) => t.tabId === tabId)?.url ?? this.url;
    // A page that isn't there yet has no title of its own.
    const title = this.loading || this.interrupted() ? this.title : await session.readTitle(tabId);
    const opened = tabsNow.filter((t) => !this.tabs.has(t.tabId));
    const since = {
      tabId,
      since: this.logMark,
      limit: Number.MAX_SAFE_INTEGER,
      level: "error",
    } as const;
    const failed = session.logs.networkEntries(since);
    // The browser's own console line for a failed request, which is listed as one already.
    const errors = session.logs
      .consoleEntries(since)
      .filter((e) => !e.text.startsWith("Failed to load resource"));
    const changes: BrowserPageChanges = {
      ...(!closed && url !== this.url ? { url } : {}),
      ...(title !== this.title ? { title } : {}),
      ...(opened.length > 0 ? { openedTabs: opened.slice(0, 20) } : {}),
      ...(closed ? { closed } : {}),
      ...(errors.length > 0 ? { errors: problems(errors.map((e) => e.text)) } : {}),
      ...(failed.length > 0
        ? {
            failedRequests: problems(
              failed.map((e) => `${e.method} ${e.url} -> ${e.failure ?? e.status}`),
            ),
          }
        : {}),
      ...(this.downloads.length > 0 ? { downloads: this.downloads.slice(0, 10) } : {}),
      ...(this.loading ? { loading: true } : {}),
    };
    return Object.keys(changes).length > 0 ? changes : undefined;
  }

  private readonly onRequest = (request: Request) => {
    if (!AWAITED.has(request.resourceType())) return;
    this.movedAt = performance.now();
    this.open.add(request);
    if (request.isNavigationRequest() && isMainFrame(request, this.page)) this.navigation = request;
  };

  private readonly onResponse = (response: Response) => this.onDone(response.request());

  /** Answered (the body follows at once, or streams for as long as it likes) or failed. */
  private readonly onDone = (request: Request) => {
    this.open.delete(request);
    // An answered navigation still has to reach its new page; a failed one is over.
    if (this.navigation === request && request.failure()) this.navigation = null;
    this.wake();
  };

  private readonly onNavigated = (frame: Frame) => {
    if (frame === this.page.mainFrame()) this.navigation = null;
    this.wake();
  };

  private readonly onDownload = (download: Download) => {
    this.downloads.push(download.suggestedFilename());
    // A link that downloads never reaches a new page.
    this.navigation = null;
    this.wake();
  };

  private readonly wake = () => {
    this.movedAt = performance.now();
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  };
}

function problems(all: string[]): BrowserProblems {
  const first = all.slice(0, MAX_LISTED).map((text) => {
    const line = text.split("\n")[0]?.trim() || "(no message)";
    return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line;
  });
  return { count: all.length, first };
}

/**
 * Run an agent's action on `tabId`, wait until the page settled, and report what changed. Returns
 * early with the dialog when the action, or something it set off, opens one: the page then waits
 * for an answer. Settling never fails an action that went through.
 */
export async function act(
  session: BrowserSession,
  tabId: string,
  action: () => Promise<unknown>,
): Promise<ActionResult> {
  const watch = new ActionWatch(session, tabId);
  const page = session.page(tabId);
  try {
    const { dialog } = await session.dialogs.race(tabId, async () => {
      try {
        await action();
      } catch (error) {
        // The action closed its own tab (a popup's Done button): it did what it was for.
        if (!page.isClosed()) throw error;
      }
      await watch.settle();
    });
    const changes = await watch.changes();
    return { ...(dialog ? { dialog } : {}), ...(changes ? { changes } : {}) };
  } finally {
    watch.stop();
  }
}
