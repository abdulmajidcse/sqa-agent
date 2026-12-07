import { mkdirSync } from "node:fs";
import type { BrowserObservation, Controller } from "@sqa/shared";
import type { CdpTransport } from "./cdp";
import { ActionError, BrowserTab, type DialogEntry, type PointerAction, type RequestGuard } from "./tab";

export interface DownloadInfo {
  id: string;
  tabId: string;
  url: string;
  suggestedFilename: string;
  path: string;
  state: "in_progress" | "completed" | "cancelled" | "failed";
  mimeType: string;
  totalBytes: number;
  startedAt: string;
}

/**
 * What a browser host provides: real pages with CDP access. The Electron host backs pages with WebContentsViews;
 * the test host launches a standalone Chromium. Everything above this interface is shared.
 */
export interface BrowserHost {
  /** Creates a new page and returns its CDP transport. */
  createPage(): Promise<{ hostPageId: string; transport: CdpTransport }>;
  closePage(hostPageId: string): Promise<void>;
  /** Directs downloads for all pages into `dir`, reporting progress. */
  setDownloadHandler(
    dir: string,
    onDownload: (d: Omit<DownloadInfo, "tabId"> & { hostPageId: string }) => void,
  ): Promise<void>;
  /** Pages opened by the site itself (window.open, target=_blank). */
  onPopup(listener: (page: { hostPageId: string; transport: CdpTransport }) => void): void;
  /** Shows the given page in the UI, if the host has one. */
  activate?(hostPageId: string): Promise<void>;
  /**
   * Draws the agent's cursor over the visible page and resolves when it has arrived (immediately when nothing is
   * drawn, e.g. the page is hidden or the user is in control).
   */
  showPointer?(p: PointerAction): Promise<void>;
  /** Blocks or unblocks user input to the visible page. */
  setUserInputEnabled?(enabled: boolean): Promise<void>;
  clearData(): Promise<void>;
  dispose(): Promise<void>;
}

export interface SessionOptions {
  host: BrowserHost;
  downloadDir: string;
  guard?: RequestGuard;
  timeoutMs?: number;
}

export type SessionEvent =
  | { type: "tabs"; tabs: { id: string; title: string; url: string; active: boolean }[] }
  | { type: "navigated"; tabId: string; url: string }
  | { type: "controller"; controller: Controller }
  | { type: "download"; download: DownloadInfo }
  | { type: "dialog"; tabId: string; dialog: DialogEntry }
  | { type: "pointer"; tabId: string; pointer: PointerAction };

/**
 * One authoritative browser session per run, shared by the agent and the user. The controller decides who may
 * act: while the user controls, agent actions are rejected and user input reaches the page.
 */
export class BrowserSession {
  private readonly tabs = new Map<string, BrowserTab & { hostPageId: string }>();
  private activeTabId: string | undefined;
  private tabCounter = 0;
  private guard: RequestGuard | undefined;
  readonly downloads: DownloadInfo[] = [];
  private downloadWaiters: ((d: DownloadInfo) => void)[] = [];
  private listeners = new Set<(e: SessionEvent) => void>();
  controller: Controller = "ai";

  constructor(private readonly options: SessionOptions) {
    this.guard = options.guard;
  }

  async start(): Promise<BrowserTab> {
    mkdirSync(this.options.downloadDir, { recursive: true });
    await this.options.host.setDownloadHandler(this.options.downloadDir, (d) => this.onDownload(d));
    this.options.host.onPopup((page) => {
      void this.adopt(page, true);
    });
    const page = await this.options.host.createPage();
    return this.adopt(page, true);
  }

  on(listener: (e: SessionEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: SessionEvent) {
    for (const l of this.listeners) l(e);
  }

  private emitTabs() {
    this.emit({ type: "tabs", tabs: this.tabList() });
  }

  tabList() {
    return [...this.tabs.values()].map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: t.id === this.activeTabId,
    }));
  }

  private async adopt(page: { hostPageId: string; transport: CdpTransport }, activate: boolean) {
    const id = `tab-${++this.tabCounter}`;
    const tab = Object.assign(
      new BrowserTab({
        id,
        transport: page.transport,
        guard: this.guard,
        defaultTimeoutMs: this.options.timeoutMs,
        // Only the tab on screen draws the cursor; background tabs act without waiting.
        presentPointer: this.options.host.showPointer
          ? async (p) => {
              if (this.activeTabId === id) await this.options.host.showPointer?.(p);
            }
          : undefined,
      }),
      {
        hostPageId: page.hostPageId,
      },
    );
    await tab.init();
    tab.onDialog((dialog) => this.emit({ type: "dialog", tabId: id, dialog }));
    tab.onPointer((pointer) => this.emit({ type: "pointer", tabId: id, pointer }));
    tab.onNavigate((url) => {
      this.emit({ type: "navigated", tabId: id, url });
      this.emitTabs();
    });
    page.transport.onClose(() => {
      this.tabs.delete(id);
      if (this.activeTabId === id) this.activeTabId = [...this.tabs.keys()].at(-1);
      this.emitTabs();
    });
    this.tabs.set(id, tab);
    if (activate) await this.switchTab(id);
    else this.emitTabs();
    return tab;
  }

  private onDownload(d: Omit<DownloadInfo, "tabId"> & { hostPageId: string }) {
    const tab = [...this.tabs.values()].find((t) => t.hostPageId === d.hostPageId);
    const existing = this.downloads.find((x) => x.id === d.id);
    const info: DownloadInfo = { ...d, tabId: tab?.id ?? this.activeTabId ?? "unknown" };
    if (existing) Object.assign(existing, info);
    else this.downloads.push(info);
    const record = existing ?? info;
    this.emit({ type: "download", download: record });
    if (record.state !== "in_progress") for (const w of this.downloadWaiters.splice(0)) w(record);
  }

  async setGuard(guard: RequestGuard | undefined) {
    this.guard = guard;
    await Promise.all([...this.tabs.values()].map((t) => t.setGuard(guard)));
  }

  get active(): BrowserTab {
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (!tab) throw new ActionError("no open tab", "target_closed");
    return tab;
  }

  /** The active tab, but only for agent use: rejects while the user is in control. */
  forAgent(): BrowserTab {
    if (this.controller !== "ai") throw new ActionError("the user is controlling the browser", "blocked");
    return this.active;
  }

  tab(id: string) {
    const t = this.tabs.get(id);
    if (!t) throw new ActionError(`unknown tab ${id}`, "invalid_argument");
    return t;
  }

  async newTab(url?: string) {
    const page = await this.options.host.createPage();
    const tab = await this.adopt(page, true);
    if (url) await tab.navigate(url);
    return tab;
  }

  async switchTab(id: string) {
    const tab = this.tab(id);
    this.activeTabId = id;
    await this.options.host.activate?.(tab.hostPageId);
    this.emitTabs();
    return tab;
  }

  async closeTab(id: string) {
    const tab = this.tab(id);
    if (this.tabs.size === 1) throw new ActionError("cannot close the last tab", "invalid_argument");
    this.tabs.delete(id);
    await this.options.host.closePage(tab.hostPageId);
    await tab.close();
    if (this.activeTabId === id) await this.switchTab([...this.tabs.keys()].at(-1)!);
    else this.emitTabs();
  }

  async setController(controller: Controller) {
    this.controller = controller;
    // A user in control gets the native file chooser; the agent sets files through CDP.
    await Promise.all([...this.tabs.values()].map((t) => t.setFileChooserInterception(controller === "ai")));
    await this.options.host.setUserInputEnabled?.(controller === "user");
    this.emit({ type: "controller", controller });
  }

  /** Waits for a download to finish, started by an action performed inside `trigger`. */
  async waitForDownload(trigger: () => Promise<unknown>, timeoutMs = 15_000): Promise<DownloadInfo> {
    const before = this.downloads.length;
    const done = new Promise<DownloadInfo>((resolve) => this.downloadWaiters.push(resolve));
    await trigger();
    const finished = this.downloads.slice(before).find((d) => d.state !== "in_progress");
    if (finished) return finished;
    const result = await Promise.race([done, new Promise<undefined>((r) => setTimeout(r, timeoutMs))]);
    if (!result) throw new ActionError("no download completed", "timeout");
    return result;
  }

  async observe(
    opts: { maxElements?: number } = {},
  ): Promise<Omit<BrowserObservation, "screenshotReference">> {
    const tab = this.active;
    const before = tab.eventSeq;
    const obs = await tab.observe(opts);
    return {
      ...obs,
      tabs: this.tabList(),
      blockedRequests: tab
        .blockedRequests(Math.max(0, before - 200))
        .slice(-10)
        .map((n) => ({ method: n.method, url: n.url, reason: n.blockedReason! })),
    };
  }

  async clearData() {
    await this.options.host.clearData();
  }

  async dispose() {
    for (const tab of this.tabs.values()) await tab.close().catch(() => undefined);
    this.tabs.clear();
    await this.options.host.dispose();
  }
}
