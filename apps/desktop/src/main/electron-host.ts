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
  /** The agent's cursor: a transparent view of the app's own, above the page. The page never sees it. */
  private cursor: WebContentsView | undefined;
  private cursorReady: Promise<unknown> | undefined;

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
    this.layout();
    const active = this.activeId ? this.pages.get(this.activeId) : undefined;
    if (enabled) active?.view.webContents.focus();
  }

  /**
   * Shows where the agent acts on the visible page (viewport CSS pixels): the cursor glides there (faster for short
   * hops) and the returned promise resolves when it has arrived, so the action happens under the cursor; a click
   * ripples, typing shows a caret badge. Hidden while the user controls the browser, so it never takes their clicks.
   * Points are clamped to the pane, and the cursor fades out when the agent stops acting.
   */
  async showPointer(p: { kind: "click" | "hover" | "type" | "scroll"; x: number; y: number }) {
    if (this.userInput || !this.visible || this.bounds.width <= 0) return;
    if (!this.cursor) {
      this.cursor = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
      });
      this.cursor.setBackgroundColor("#00000000");
      this.cursorReady = this.cursor.webContents.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(CURSOR_PAGE)}`,
      );
    }
    this.layout();
    await this.cursorReady;
    if (this.cursor.webContents.isDestroyed()) return;
    // Only clamped numbers and a fixed kind reach the cursor page.
    const clamp = (v: number, max: number) =>
      Math.round(Math.min(Math.max(Number(v) || 0, 0), Math.max(max - 1, 0)));
    const kind = ["click", "hover", "type", "scroll"].includes(p.kind) ? p.kind : "hover";
    await this.cursor.webContents
      .executeJavaScript(
        `move(${clamp(p.x, this.bounds.width)}, ${clamp(p.y, this.bounds.height)}, ${JSON.stringify(kind)})`,
      )
      .catch(() => undefined);
  }

  /** Positions the active view inside the browser pane reported by the renderer. */
  setBounds(bounds: Rectangle, visible: boolean) {
    this.bounds = bounds;
    this.visible = visible;
    this.layout();
  }

  private layout() {
    let shown = false;
    for (const [id, p] of this.pages) {
      const show = this.visible && id === this.activeId && this.bounds.width > 0;
      p.view.setVisible(show);
      if (show) p.view.setBounds(this.bounds);
      shown ||= show;
    }
    if (this.cursor) {
      const show = shown && !this.userInput;
      // Adding an existing child moves it to the top, above pages opened since.
      if (show) this.o.window.contentView.addChildView(this.cursor);
      this.cursor.setVisible(show);
      if (show) this.cursor.setBounds(this.bounds);
    }
  }

  async clearData() {
    await this.session.clearStorageData();
    await this.session.clearCache();
  }

  async dispose() {
    if (this.downloadListener) this.session.off("will-download", this.downloadListener);
    for (const id of [...this.pages.keys()]) await this.closePage(id);
    if (this.cursor) {
      this.o.window.contentView.removeChildView(this.cursor);
      if (!this.cursor.webContents.isDestroyed()) this.cursor.webContents.close();
      this.cursor = undefined;
    }
  }
}

/**
 * The cursor overlay: an arrow that glides to each action and resolves `move` when it arrives (the glide takes
 * 120-380 ms by distance), a ripple for clicks, a caret badge for typing, a wheel badge for scrolling. It fades out
 * after a few idle seconds and fades in at the next action from where it was.
 */
const CURSOR_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;pointer-events:none}
#c{position:absolute;left:0;top:0;width:26px;height:26px;transform:translate(-40px,-40px);transition-property:transform,opacity;transition-timing-function:cubic-bezier(.2,.8,.2,1),ease;transition-duration:.3s,.25s;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));will-change:transform;opacity:0}
#c.press svg{transform:scale(.86)}
svg{transition:transform .12s;transform-origin:4px 3px}
#b{position:absolute;left:18px;top:18px;padding:1px 6px;border-radius:8px;background:#4f46e5;color:#fff;font:600 10px system-ui;white-space:nowrap;opacity:0;transition:opacity .2s}
.r{position:absolute;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;border:2px solid #4f46e5;background:rgba(79,70,229,.25);animation:r .55s ease-out forwards}
@keyframes r{to{transform:scale(3.2);opacity:0}}
@media (prefers-reduced-motion: reduce){#c{transition-duration:0s,.15s}.r{animation-duration:.01s}}
</style></head><body><div id="c"><svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2.5l15 8.6-6.6 1.7 3.9 6.9-2.6 1.5-3.9-6.9-4.8 4.6z" fill="#fff" stroke="#111827" stroke-width="1.4" stroke-linejoin="round"/></svg><div id="b"></div></div><script>
const c=document.getElementById("c"),b=document.getElementById("b");const L={click:"",hover:"",type:"Typing",scroll:"Scrolling"};
const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;let px=null,py=null,badge,idle;
function ripple(x,y){const r=document.createElement("div");r.className="r";r.style.left=x+"px";r.style.top=y+"px";document.body.appendChild(r);setTimeout(()=>r.remove(),600)}
function move(x,y,k){
  const d=px===null?0:Math.hypot(x-px,y-py);const ms=reduce||px===null?0:Math.round(Math.min(380,Math.max(120,d*0.6)));
  if(px===null){c.style.transitionDuration="0s,.25s";c.style.transform="translate("+(x-4)+"px,"+(y-3)+"px)";c.getBoundingClientRect()}
  c.style.transitionDuration=ms/1000+"s,.25s";c.style.opacity=1;c.style.transform="translate("+(x-4)+"px,"+(y-3)+"px)";px=x;py=y;
  b.textContent=L[k]||"";b.style.opacity=L[k]?1:0;clearTimeout(badge);badge=setTimeout(()=>{b.style.opacity=0},1400);
  clearTimeout(idle);idle=setTimeout(()=>{c.style.opacity=0},4000);
  return new Promise((done)=>setTimeout(()=>{if(k==="click"||k==="type"){c.classList.add("press");ripple(x,y);setTimeout(()=>c.classList.remove("press"),120)}done(true)},ms));
}
</script></body></html>`;
