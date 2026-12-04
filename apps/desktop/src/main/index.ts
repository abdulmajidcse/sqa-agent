import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, BaseWindow, nativeTheme, safeStorage, WebContentsView } from "electron";
import { AppService, safeStorageCipher } from "./app-service";
import { registerIpc } from "./ipc-handlers";

// Tests and multiple instances may point at their own data directory.
if (process.env.SQA_DATA_DIR) app.setPath("userData", process.env.SQA_DATA_DIR);
app.enableSandbox();

let service: AppService | undefined;
let ui: WebContentsView | undefined;

async function createWindow() {
  const win = new BaseWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: "SQA Agent Desktop",
    // macOS takes the icon from the app bundle; elsewhere the window needs it.
    ...(process.platform !== "darwin" ? { icon: windowIcon() } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0f1014" : "#f6f7f9",
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 14 } }
      : {}),
    show: false,
  });
  ui = new WebContentsView({
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.contentView.addChildView(ui);
  const fit = () => {
    const [width, height] = win.getContentSize();
    ui?.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
  };
  fit();
  win.on("resize", fit);

  const wc = ui.webContents;
  // The app UI never navigates or opens windows.
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  // The app window may use the microphone for dictation, and nothing else. Target views and the user's browser use
  // their own partitions, where every permission stays denied.
  wc.session.setPermissionRequestHandler((w, permission, cb, details) => {
    const types = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
    cb(w === wc && permission === "media" && types.length > 0 && types.every((t) => t === "audio"));
  });
  wc.session.setPermissionCheckHandler(
    (w, permission, _origin, details) =>
      w === wc && permission === "media" && (!details.mediaType || details.mediaType === "audio"),
  );

  service = new AppService(
    app.getPath("userData"),
    safeStorageCipher(safeStorage),
    win,
    (channel, payload) => {
      if (!wc.isDestroyed()) wc.send(channel, payload);
    },
    app.getVersion(),
  );
  await service.init();
  registerIpc(service, () => (wc.isDestroyed() ? undefined : wc));

  if (process.env.ELECTRON_RENDERER_URL) await wc.loadURL(process.env.ELECTRON_RENDERER_URL);
  else await wc.loadFile(join(import.meta.dirname, "../renderer/index.html"));
  win.show();
  win.on("closed", () => {
    void service?.dispose();
    service = undefined;
  });
}

// The renderer's CSP is a meta tag added to the production build (electron.vite.config.ts).
app.whenReady().then(createWindow);

app.on("web-contents-created", (_e, contents) => {
  contents.on("will-attach-webview", (e) => e.preventDefault());
});

app.on("window-all-closed", () => app.quit());

function windowIcon() {
  const file = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(import.meta.dirname, "../../build/icon.png");
  return existsSync(file) ? file : undefined;
}
