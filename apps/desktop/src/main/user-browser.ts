import { type BaseWindow, session as electronSession, type Rectangle, WebContentsView } from "electron";
import { addressToUrl } from "./address";

export interface UserTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the last load failed, if it did. */
  error?: string;
}

const isWeb = (url: string) => /^https?:\/\//i.test(url) || url === "about:blank";

/**
 * The browser the user drives themselves when no run is on screen: tabs, an address bar and history, like a normal
 * browser. Pages are untrusted views with the same settings as run views (sandboxed, no preload, no Node, no
 * permissions) in the project's partition, so a sign-in done here carries over to the next run. The agent never
 * drives these views: there is no debugger attached and no tool reaches them.
 */
export class UserBrowser {
  private readonly tabs = new Map<string, { view: WebContentsView; error?: string }>();
  private order: string[] = [];
  private activeId: string | undefined;
  private counter = 0;
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  private visible = false;

  constructor(
    private readonly o: {
      window: BaseWindow;
      partition: string;
      onChange: (tabs: UserTab[]) => void;
    },
  ) {
    const s = electronSession.fromPartition(o.partition);
    s.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
    s.setPermissionCheckHandler(() => false);
    s.setDevicePermissionHandler(() => false);
  }

  /** The address of the active tab, if it shows a web page. */
  get activeUrl(): string | undefined {
    const wc = this.activeId ? this.tabs.get(this.activeId)?.view.webContents : undefined;
    const url = wc && !wc.isDestroyed() ? wc.getURL() : "";
    return /^https?:/i.test(url) ? url : undefined;
  }

  list(): UserTab[] {
    return this.order.flatMap((id) => {
      const t = this.tabs.get(id);
      if (!t || t.view.webContents.isDestroyed()) return [];
      const wc = t.view.webContents;
      return [
        {
          id,
          title: !wc.getURL() || wc.getURL() === "about:blank" ? "New tab" : wc.getTitle() || wc.getURL(),
          url: wc.getURL() || "about:blank",
          active: id === this.activeId,
          loading: wc.isLoading(),
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
          ...(t.error ? { error: t.error } : {}),
        },
      ];
    });
  }

  private emit() {
    this.o.onChange(this.list());
  }

  newTab(url?: string) {
    const view = new WebContentsView({
      webPreferences: {
        partition: this.o.partition,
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
    const id = `utab-${++this.counter}`;
    const wc = view.webContents;
    // Links that open a window become tabs, as in a browser; nothing but web pages opens.
    wc.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//i.test(target)) queueMicrotask(() => this.newTab(target));
      return { action: "deny" };
    });
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.on("will-navigate", (e, target) => {
      if (!isWeb(target)) e.preventDefault();
    });
    wc.on("did-start-navigation", (_e, _url, _inPage, isMain) => {
      if (isMain && this.tabs.get(id)?.error) {
        delete this.tabs.get(id)!.error;
        this.layout();
      }
    });
    wc.on("did-fail-load", (_e, code, description, _url, isMain) => {
      // -3 is an aborted load (a new navigation replaced it).
      if (isMain && code !== -3) this.tabs.get(id)!.error = description;
      this.layout();
      this.emit();
    });
    for (const ev of [
      "did-navigate",
      "did-navigate-in-page",
      "page-title-updated",
      "did-start-loading",
      "did-stop-loading",
    ] as const)
      wc.on(ev as "did-navigate", () => this.emit());
    wc.once("destroyed", () => {
      this.tabs.delete(id);
      this.order = this.order.filter((x) => x !== id);
      if (this.activeId === id) this.activeId = this.order.at(-1);
      this.layout();
      this.emit();
    });
    view.setVisible(false);
    this.o.window.contentView.addChildView(view);
    this.tabs.set(id, { view });
    const at = this.activeId ? this.order.indexOf(this.activeId) + 1 : this.order.length;
    this.order.splice(at, 0, id);
    this.activeId = id;
    this.layout();
    if (url) this.load(id, url);
    else void wc.loadURL("about:blank").catch(() => undefined);
    this.emit();
    return id;
  }

  private load(id: string, url: string) {
    const t = this.tabs.get(id);
    if (!t) return;
    delete t.error;
    this.layout();
    // Failures surface through did-fail-load; the promise only says the load did not finish.
    void t.view.webContents.loadURL(url).catch(() => undefined);
  }

  navigate(address: string) {
    const url = addressToUrl(address);
    if (!this.activeId) this.newTab(url);
    else this.load(this.activeId, url);
    this.emit();
  }

  switchTab(id: string) {
    if (!this.tabs.has(id)) throw new Error("unknown tab");
    this.activeId = id;
    this.layout();
    this.emit();
  }

  closeTab(id: string) {
    const t = this.tabs.get(id);
    if (!t) return;
    this.o.window.contentView.removeChildView(t.view);
    if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
  }

  history(action: "back" | "forward" | "reload" | "stop") {
    const wc = this.activeId ? this.tabs.get(this.activeId)?.view.webContents : undefined;
    if (!wc || wc.isDestroyed()) return;
    if (action === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === "reload") wc.reload();
    else if (action === "stop") wc.stop();
    this.emit();
  }

  setBounds(bounds: Rectangle, visible: boolean) {
    this.bounds = bounds;
    this.visible = visible;
    this.layout();
  }

  private layout() {
    for (const [id, t] of this.tabs) {
      // A failed load shows the app's error message instead of a blank page.
      const show = this.visible && id === this.activeId && this.bounds.width > 0 && !t.error;
      t.view.setVisible(show);
      if (show) t.view.setBounds(this.bounds);
    }
  }

  dispose() {
    for (const id of [...this.tabs.keys()]) this.closeTab(id);
  }
}
