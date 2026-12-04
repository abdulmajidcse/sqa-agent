import { join } from "node:path";
import type { BrowserHost, CdpTransport, DownloadInfo } from "@sqa/browser-runtime";
import { CdpError } from "@sqa/browser-runtime";
import {
  type BaseWindow,
  type DownloadItem,
  session as electronSession,
  type Rectangle,
  type Session,
  type WebContents,
  WebContentsView,
} from "electron";

/** CDP over Electron's in-process debugger. No remote debugging port is opened. */
class DebuggerTransport implements CdpTransport {
  private readonly listeners = new Set<(method: string, params: unknown) => void>();
  private readonly closeListeners: (() => void)[] = [];
  closed = false;

  constructor(private readonly wc: WebContents) {
    wc.debugger.attach("1.3");
    wc.debugger.on("message", (_e, method, params) => {
      for (const l of this.listeners) l(method, params);
    });
    wc.debugger.on("detach", () => this.markClosed());
    wc.once("destroyed", () => this.markClosed());
  }

  private markClosed() {
    if (this.closed) return;
    this.closed = true;
    for (const l of this.closeListeners.splice(0)) l();
  }

  async send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new CdpError(method, "target closed");
    try {
      return (await this.wc.debugger.sendCommand(method, params)) as T;
    } catch (error) {
      throw new CdpError(method, (error as Error).message);
    }
  }

  onEvent(listener: (method: string, params: unknown) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void) {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  async close() {
    if (!this.closed && this.wc.debugger.isAttached()) this.wc.debugger.detach();
    this.markClosed();
  }
}

export interface ElectronHostOptions {
  window: BaseWindow;
  /** `persist:project-<id>` for a persistent profile, or a non-persist name for an incognito run. */
  partition: string;
  /** Hosts the target may navigate its main frame to. Anything else is opened nowhere. */
  allowedHost: (host: string) => boolean;
  onBlockedNavigation?: (url: string) => void;
}

/**
 * Browser host for the desktop app: each page is an untrusted WebContentsView (sandboxed, no preload, no Node) in a
 * per-project session partition, driven through `webContents.debugger`. The agent and the user share the view.
 */
export class ElectronBrowserHost implements BrowserHost {
  private readonly pages = new Map<string, { view: WebContentsView; transport: DebuggerTransport }>();
  private readonly session: Session;
  private popupListener: ((p: { hostPageId: string; transport: CdpTransport }) => void) | undefined;
  private activeId: string | undefined;
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  private visible = true;
  private userInput = false;
  private counter = 0;
  private downloadListener: ((e: Electron.Event, item: DownloadItem, wc: WebContents) => void) | undefined;

  constructor(private readonly o: ElectronHostOptions) {
    this.session = electronSession.fromPartition(o.partition);
    // Targets get no device, notification, clipboard or media permissions.
    this.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
    this.session.setPermissionCheckHandler(() => false);
    this.session.setDevicePermissionHandler(() => false);
  }

  /** Untrusted target view. A popup adopts the WebContents Electron prepared for it but gets the same preferences. */
  private makeView(webContents?: WebContents) {
    return new WebContentsView({
      ...(webContents ? { webContents } : {}),
      webPreferences: {
        session: this.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
      },
    });
  }

  private register(view: WebContentsView) {
    const wc = view.webContents;
    const id = `page-${++this.counter}`;
    wc.on("will-navigate", (e, url) => this.guardNavigation(e, url));
    wc.on("will-redirect", (e, url) => this.guardNavigation(e, url));
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.setWindowOpenHandler(({ url }) => {
      if (!this.urlAllowed(url)) {
        this.o.onBlockedNavigation?.(url);
        return { action: "deny" };
      }
      // Popups become new tabs in the same session, never separate windows.
      return {
        action: "allow",
        createWindow: (options) => {
          // Electron passes the guest it created for the opener relationship; it is not in the public typings.
          const popup = this.makeView((options as { webContents?: WebContents }).webContents);
          const pid = this.register(popup);
          const transport = this.pages.get(pid)!.transport;
          queueMicrotask(() => this.popupListener?.({ hostPageId: pid, transport }));
          return popup.webContents;
        },
      };
    });
    wc.on("before-input-event", (e) => {
      // While the agent controls the browser, the user's keystrokes don't reach the page.
      if (!this.userInput) e.preventDefault();
    });
    const transport = new DebuggerTransport(wc);
    this.pages.set(id, { view, transport });
    view.setVisible(false);
    this.o.window.contentView.addChildView(view);
    wc.once("destroyed", () => this.pages.delete(id));
    return id;
  }

  private urlAllowed(url: string) {
    try {
      const u = new URL(url);
      if (u.protocol === "about:" || u.protocol === "data:" || u.protocol === "blob:") return true;
      return (u.protocol === "http:" || u.protocol === "https:") && this.o.allowedHost(u.hostname);
    } catch {
      return false;
    }
  }

  private guardNavigation(e: Electron.Event, url: string) {
    if (this.urlAllowed(url)) return;
    e.preventDefault();
    this.o.onBlockedNavigation?.(url);
  }

  async createPage() {
    const view = this.makeView();
    // A fresh WebContents has no renderer until it loads something; CDP commands would fail with "target closed".
    await view.webContents.loadURL("about:blank");
    const id = this.register(view);
    return { hostPageId: id, transport: this.pages.get(id)!.transport };
  }

  async closePage(hostPageId: string) {
    const p = this.pages.get(hostPageId);
    if (!p) return;
    this.pages.delete(hostPageId);
    await p.transport.close();
    this.o.window.contentView.removeChildView(p.view);
    if (!p.view.webContents.isDestroyed()) p.view.webContents.close();
  }

  async setDownloadHandler(
    dir: string,
    onDownload: (d: Omit<DownloadInfo, "tabId"> & { hostPageId: string }) => void,
  ) {
    if (this.downloadListener) this.session.off("will-download", this.downloadListener);
    this.downloadListener = (_e, item, wc) => {
      // Chats on the same project share the session partition; each host handles only its own pages' downloads.
      const hostPageId = [...this.pages.entries()].find(([, p]) => p.view.webContents === wc)?.[0];
      if (!hostPageId) return;
      const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // Quarantine: the file lands under an opaque name; it is never opened, only analysed.
      const path = join(dir, id);
      item.setSavePath(path);
      const base = {
        id,
        hostPageId,
        url: item.getURL(),
        suggestedFilename: item.getFilename(),
        path,
        mimeType: item.getMimeType() || "application/octet-stream",
        startedAt: new Date().toISOString(),
      };
      onDownload({ ...base, state: "in_progress", totalBytes: item.getTotalBytes() });
      item.once("done", (_ev, state) => {
        onDownload({
          ...base,
          state: state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "failed",
          totalBytes: item.getReceivedBytes(),
        });
      });
    };
    this.session.on("will-download", this.downloadListener);
  }

  onPopup(listener: (p: { hostPageId: string; transport: CdpTransport }) => void) {
    this.popupListener = listener;
  }

  async activate(hostPageId: string) {
    this.activeId = hostPageId;
    this.layout();
  }

  async setUserInputEnabled(enabled: boolean) {
    this.userInput = enabled;
    const active = this.activeId ? this.pages.get(this.activeId) : undefined;
    if (enabled) active?.view.webContents.focus();
  }

  /** Positions the active view inside the browser pane reported by the renderer. */
  setBounds(bounds: Rectangle, visible: boolean) {
    this.bounds = bounds;
    this.visible = visible;
    this.layout();
  }

  private layout() {
    for (const [id, p] of this.pages) {
      const show = this.visible && id === this.activeId && this.bounds.width > 0;
      p.view.setVisible(show);
      if (show) p.view.setBounds(this.bounds);
    }
  }

  async clearData() {
    await this.session.clearStorageData();
    await this.session.clearCache();
  }

  async dispose() {
    if (this.downloadListener) this.session.off("will-download", this.downloadListener);
    for (const id of [...this.pages.keys()]) await this.closePage(id);
  }
}
