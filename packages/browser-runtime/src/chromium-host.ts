import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketCdpTransport } from "./cdp";
import type { BrowserHost, DownloadInfo } from "./session";

/** Finds a Chromium for tests: CHROMIUM_PATH, then the Playwright cache, then system Chrome. */
export function findChromium(): string | undefined {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const caches = [join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright")];
  for (const cache of caches) {
    if (!existsSync(cache)) continue;
    const dirs = readdirSync(cache)
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const sub of readdirSync(join(cache, d))) {
        const bin = join(cache, d, sub, "chrome-headless-shell");
        if (existsSync(bin)) return bin;
      }
    }
  }
  for (const p of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ])
    if (existsSync(p)) return p;
  return undefined;
}

/**
 * Standalone headless Chromium host for integration tests of the runtime outside Electron. The desktop app never
 * uses this; it uses the Electron host with WebContentsViews.
 */
export class ChromiumTestHost implements BrowserHost {
  private proc: ChildProcess | undefined;
  private browser: WebSocketCdpTransport | undefined;
  private port = 0;
  private readonly userDataDir = mkdtempSync(join(tmpdir(), "sqa-chromium-"));
  private popupListener: ((p: { hostPageId: string; transport: WebSocketCdpTransport }) => void) | undefined;
  private readonly created = new Set<string>();
  private readonly adopted = new Set<string>();

  static async launch(executable = findChromium()): Promise<ChromiumTestHost> {
    if (!executable) throw new Error("no Chromium found; set CHROMIUM_PATH");
    const host = new ChromiumTestHost();
    await host.start(executable);
    return host;
  }

  private async start(executable: string) {
    this.proc = spawn(executable, [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,800",
      "about:blank",
    ]);
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("chromium did not start")), 15_000);
      this.proc!.stderr!.on("data", (d: Buffer) => {
        buf += d.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
    });
    this.port = Number(new URL(wsUrl).port);
    this.browser = await WebSocketCdpTransport.connect(wsUrl);
    await this.browser.send("Target.setDiscoverTargets", { discover: true });
    this.browser.onEvent((method, params) => {
      if (method !== "Target.targetCreated") return;
      const info = (params as { targetInfo: { targetId: string; type: string; openerId?: string } })
        .targetInfo;
      if (
        info.type !== "page" ||
        !info.openerId ||
        this.created.has(info.targetId) ||
        this.adopted.has(info.targetId)
      )
        return;
      this.adopted.add(info.targetId);
      void this.connectPage(info.targetId).then((transport) =>
        this.popupListener?.({ hostPageId: info.targetId, transport }),
      );
    });
  }

  private async connectPage(targetId: string) {
    return WebSocketCdpTransport.connect(`ws://127.0.0.1:${this.port}/devtools/page/${targetId}`);
  }

  async createPage() {
    const { targetId } = await this.browser!.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    this.created.add(targetId);
    return { hostPageId: targetId, transport: await this.connectPage(targetId) };
  }

  async closePage(hostPageId: string) {
    await this.browser!.send("Target.closeTarget", { targetId: hostPageId }).catch(() => undefined);
  }

  async setDownloadHandler(
    dir: string,
    onDownload: (d: Omit<DownloadInfo, "tabId"> & { hostPageId: string }) => void,
  ) {
    await this.browser!.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: dir,
      eventsEnabled: true,
    });
    const pending = new Map<string, Omit<DownloadInfo, "tabId"> & { hostPageId: string }>();
    this.browser!.onEvent((method, params) => {
      if (method === "Browser.downloadWillBegin") {
        const p = params as { frameId: string; guid: string; url: string; suggestedFilename: string };
        const d = {
          id: p.guid,
          hostPageId: p.frameId,
          url: p.url,
          suggestedFilename: p.suggestedFilename,
          path: join(dir, p.guid),
          state: "in_progress" as const,
          mimeType: "application/octet-stream",
          totalBytes: 0,
          startedAt: new Date().toISOString(),
        };
        pending.set(p.guid, d);
        onDownload(d);
      } else if (method === "Browser.downloadProgress") {
        const p = params as { guid: string; state: string; totalBytes: number; receivedBytes: number };
        const d = pending.get(p.guid);
        if (!d || p.state === "inProgress") return;
        d.state = p.state === "completed" ? "completed" : "cancelled";
        d.totalBytes = existsSync(d.path) ? statSync(d.path).size : p.receivedBytes;
        onDownload({ ...d });
      }
    });
  }

  onPopup(listener: (p: { hostPageId: string; transport: WebSocketCdpTransport }) => void) {
    this.popupListener = listener;
  }

  async clearData() {
    await this.browser!.send("Storage.clearCookies").catch(() => undefined);
  }

  async dispose() {
    await this.browser?.close().catch(() => undefined);
    this.proc?.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 100));
    rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
