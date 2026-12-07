import type { BrowserObservation } from "@sqa/shared";
import axe from "axe-core";
import type { CdpTransport } from "./cdp";
import { parseKeyCombo } from "./keys";
import { ISOLATED_WORLD, PAGE_AGENT_SOURCE } from "./page-agent";

/** axe-core's fixed, published source; run only in the isolated world, never in the page's world. */
const loadAxe = () => axe.source;

export interface AccessibilityViolation {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  nodes: { target: string; html: string; summary: string }[];
}

export class ActionError extends Error {
  constructor(
    message: string,
    readonly code:
      | "element_not_found"
      | "not_actionable"
      | "timeout"
      | "navigation_failed"
      | "invalid_argument"
      | "target_closed"
      | "blocked",
  ) {
    super(message);
  }
}

export interface ConsoleEntry {
  seq: number;
  at: string;
  level: string;
  text: string;
  url?: string;
}
export interface NetworkEntry {
  seq: number;
  requestId: string;
  at: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  mimeType?: string;
  error?: string;
  durationMs?: number;
  encodedBytes?: number;
  blockedReason?: string;
  finished: boolean;
}
/** An agent action at a point of the viewport, for the cursor the app draws over the page. */
export interface PointerAction {
  kind: "click" | "hover" | "type" | "scroll";
  x: number;
  y: number;
}

export interface DialogEntry {
  at: string;
  type: string;
  message: string;
  handled: "accepted" | "dismissed" | "suppressed";
}

/** CDP binding the print stub reports through; the page could call it too, which only records a print attempt. */
const PRINT_BINDING = "__sqaPrintRequested";
/** Binding in the isolated world only: the page agent reports short-lived messages through it. */
const TRANSIENT_BINDING = "__sqaTransient";
const TRANSIENT_LIMIT = 200;

/** A short-lived message (toast, status or alert region) as it appeared, kept after it is gone. */
export interface TransientMessage {
  at: string;
  /** The tab's event sequence when it appeared, comparable with `eventSeq`. */
  seq: number;
  text: string;
  role: string;
  url: string;
}
/**
 * `window.print()` opens the operating system's print dialog, which no CDP command can close: every action would hang
 * behind it. The app replaces it in every frame before page scripts run; the attempt is recorded as a dialog.
 */
const PRINT_STUB = `(() => { const report = globalThis.${PRINT_BINDING}; if (typeof report !== "function") return; delete globalThis.${PRINT_BINDING}; window.print = function print() { try { report(document.title || location.href); } catch {} }; })();`;

export type RequestGuard = (req: { method: string; url: string; resourceType: string }) => {
  block: boolean;
  reason: string;
};

export interface TabOptions {
  id: string;
  transport: CdpTransport;
  /** Called on each paused request when a guard is installed. Production environments install one. */
  guard?: RequestGuard;
  defaultTimeoutMs?: number;
  /**
   * Draws the agent's cursor at a point and resolves once it has arrived, so the click or keystroke lands where the
   * user sees the cursor. Omitted (tests, headless), actions don't wait.
   */
  presentPointer?: (p: PointerAction) => Promise<void>;
}

/** Longest an action waits for the cursor to arrive. */
const POINTER_WAIT_MS = 400;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One browser page driven over CDP. Owns waiting, actionability and input; it knows nothing about tools, models
 * or policy except the request guard it is given.
 */
export class BrowserTab {
  readonly id: string;
  private readonly cdp: CdpTransport;
  private readonly timeoutMs: number;
  private guard: RequestGuard | undefined;
  private mainFrameId = "";
  private isolatedContextId: number | undefined;
  private contextWaiters: (() => void)[] = [];
  private loadWaiters: (() => void)[] = [];
  /** requestId → CDP monotonic start timestamp and wall-clock start, for settle(). */
  private inflight = new Map<string, { ts: number; wall: number }>();
  private seq = 0;
  private lastObservedSeq = 0;
  readonly console: ConsoleEntry[] = [];
  readonly pageErrors: ConsoleEntry[] = [];
  /** Event sequence of the latest click, hover, typing, scroll or navigation: "since the last action". */
  lastActionSeq = 0;
  /** Short-lived messages seen on this tab, oldest first (bounded). */
  readonly transientMessages: TransientMessage[] = [];
  readonly network: NetworkEntry[] = [];
  private readonly networkById = new Map<string, NetworkEntry>();
  readonly dialogs: DialogEntry[] = [];
  private pendingFileChooser: { backendNodeId: number; mode: string } | undefined;
  private fileChooserWaiters: ((v: { backendNodeId: number; mode: string }) => void)[] = [];
  url = "about:blank";
  title = "";
  closed = false;
  private readonly navListeners = new Set<(url: string) => void>();
  private readonly dialogListeners = new Set<(d: DialogEntry) => void>();
  private readonly pointerListeners = new Set<(p: PointerAction) => void>();
  private readonly presentPointer?: (p: PointerAction) => Promise<void>;

  constructor(options: TabOptions) {
    this.id = options.id;
    this.cdp = options.transport;
    this.guard = options.guard;
    this.timeoutMs = options.defaultTimeoutMs ?? 10_000;
    this.presentPointer = options.presentPointer;
    this.cdp.onEvent((method, params) => this.onEvent(method, params));
    this.cdp.onClose(() => {
      this.closed = true;
    });
  }

  async init(): Promise<void> {
    await Promise.all([
      this.cdp.send("Page.enable"),
      this.cdp.send("Runtime.enable"),
      this.cdp.send("Network.enable", { maxPostDataSize: 0 }),
      this.cdp.send("Log.enable"),
      this.cdp.send("DOM.enable"),
    ]);
    // Before the page agent, so every isolated world it runs in has the binding.
    await this.cdp
      .send("Runtime.addBinding", { name: TRANSIENT_BINDING, executionContextName: ISOLATED_WORLD })
      .catch(() => undefined);
    await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PAGE_AGENT_SOURCE,
      worldName: ISOLATED_WORLD,
    });
    await this.cdp.send("Runtime.addBinding", { name: PRINT_BINDING });
    await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRINT_STUB,
      runImmediately: true,
    });
    await this.cdp.send("Runtime.evaluate", { expression: PRINT_STUB }).catch(() => undefined);
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => undefined);
    const tree = await this.cdp.send<{ frameTree: { frame: { id: string; url: string } } }>(
      "Page.getFrameTree",
    );
    this.mainFrameId = tree.frameTree.frame.id;
    this.url = tree.frameTree.frame.url;
    await this.ensureIsolatedWorld();
    if (this.guard) await this.setGuard(this.guard);
  }

  /** Install or remove the request guard. With a guard every request pauses until the guard decides. */
  async setGuard(guard: RequestGuard | undefined) {
    this.guard = guard;
    if (guard)
      await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    else await this.cdp.send("Fetch.disable").catch(() => undefined);
  }

  /** Called for each dialog the page opened (already closed automatically) and each suppressed print. */
  onDialog(listener: (d: DialogEntry) => void) {
    this.dialogListeners.add(listener);
    return () => this.dialogListeners.delete(listener);
  }

  private pushDialog(d: DialogEntry) {
    this.dialogs.push(d);
    if (this.dialogs.length > 50) this.dialogs.splice(0, this.dialogs.length - 50);
    for (const l of this.dialogListeners) l(d);
  }

  /** Where the agent acts, in viewport CSS pixels: shown to the user as the agent's cursor. Never sent to the page. */
  onPointer(listener: (p: PointerAction) => void) {
    this.pointerListeners.add(listener);
    return () => this.pointerListeners.delete(listener);
  }

  /** Announces where the agent acts and, when a cursor is drawn, waits (bounded) until it is there. */
  private async point(kind: PointerAction["kind"], box: Box) {
    this.lastActionSeq = this.nextSeq();
    const p = { kind, x: box.x + box.width / 2, y: box.y + box.height / 2 };
    for (const l of this.pointerListeners) l(p);
    if (this.presentPointer)
      await Promise.race([this.presentPointer(p).catch(() => undefined), sleep(POINTER_WAIT_MS)]);
    return p;
  }

  onNavigate(listener: (url: string) => void) {
    this.navListeners.add(listener);
    return () => this.navListeners.delete(listener);
  }

  private nextSeq() {
    return ++this.seq;
  }

  // biome-ignore lint/suspicious/noExplicitAny: CDP event payloads are narrowed per case below.
  private onEvent(method: string, p: any) {
    const now = new Date().toISOString();
    switch (method) {
      case "Runtime.executionContextCreated": {
        const ctx = (p as { context: { id: number; name: string; auxData?: { frameId?: string } } }).context;
        if (ctx.name === ISOLATED_WORLD && ctx.auxData?.frameId === this.mainFrameId) {
          this.isolatedContextId = ctx.id;
          for (const w of this.contextWaiters.splice(0)) w();
        }
        break;
      }
      case "Runtime.executionContextDestroyed": {
        if ((p as { executionContextId: number }).executionContextId === this.isolatedContextId)
          this.isolatedContextId = undefined;
        break;
      }
      case "Runtime.executionContextsCleared":
        this.isolatedContextId = undefined;
        break;
      case "Page.frameNavigated": {
        const frame = (p as { frame: { id: string; url: string; parentId?: string } }).frame;
        if (!frame.parentId) {
          // Requests of the previous document never report completion once it is gone.
          this.inflight.clear();
          this.mainFrameId = frame.id;
          this.url = frame.url;
          for (const l of this.navListeners) l(frame.url);
        }
        break;
      }
      case "Page.navigatedWithinDocument": {
        const e = p as { frameId: string; url: string };
        if (e.frameId === this.mainFrameId) {
          this.url = e.url;
          for (const l of this.navListeners) l(e.url);
        }
        break;
      }
      case "Page.loadEventFired":
        for (const w of this.loadWaiters.splice(0)) w();
        break;
      case "Runtime.consoleAPICalled": {
        const e = p as {
          type: string;
          args: { value?: unknown; description?: string }[];
          stackTrace?: { callFrames: { url: string }[] };
        };
        if (e.type === "error" || e.type === "assert" || e.type === "warning") {
          const text = e.args
            .map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? "")))
            .join(" ");
          this.console.push({
            seq: this.nextSeq(),
            at: now,
            level: e.type,
            text,
            url: e.stackTrace?.callFrames[0]?.url,
          });
        }
        break;
      }
      case "Runtime.exceptionThrown": {
        const d = (
          p as { exceptionDetails: { text: string; url?: string; exception?: { description?: string } } }
        ).exceptionDetails;
        this.pageErrors.push({
          seq: this.nextSeq(),
          at: now,
          level: "error",
          text: d.exception?.description ?? d.text,
          url: d.url,
        });
        break;
      }
      case "Log.entryAdded": {
        const e = (p as { entry: { level: string; text: string; url?: string; source: string } }).entry;
        if (e.level === "error" && e.source !== "network")
          this.console.push({ seq: this.nextSeq(), at: now, level: "error", text: e.text, url: e.url });
        break;
      }
      case "Network.requestWillBeSent": {
        const e = p as {
          requestId: string;
          request: { method: string; url: string };
          type?: string;
          timestamp: number;
          redirectResponse?: { status: number };
        };
        if (e.request.url.startsWith("data:")) break;
        const redirected = this.networkById.get(e.requestId);
        if (redirected && e.redirectResponse) {
          redirected.status = e.redirectResponse.status;
          redirected.finished = true;
        }
        const entry: NetworkEntry = {
          seq: this.nextSeq(),
          requestId: e.requestId,
          at: now,
          method: e.request.method,
          url: e.request.url,
          resourceType: e.type ?? "Other",
          finished: false,
        };
        this.networkById.set(e.requestId, entry);
        this.network.push(entry);
        if (this.network.length > 1000) this.network.splice(0, this.network.length - 1000);
        this.inflight.set(e.requestId, {
          ts:
            redirected && e.redirectResponse
              ? (this.inflight.get(e.requestId)?.ts ?? e.timestamp)
              : e.timestamp,
          wall: Date.now(),
        });
        break;
      }
      case "Network.responseReceived": {
        const e = p as { requestId: string; response: { status: number; mimeType: string } };
        const entry = this.networkById.get(e.requestId);
        if (entry) {
          entry.status = e.response.status;
          entry.mimeType = e.response.mimeType;
        }
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const e = p as {
          requestId: string;
          timestamp: number;
          errorText?: string;
          encodedDataLength?: number;
          blockedReason?: string;
        };
        const entry = this.networkById.get(e.requestId);
        const started = this.inflight.get(e.requestId);
        this.inflight.delete(e.requestId);
        if (entry) {
          entry.finished = true;
          if (started !== undefined) entry.durationMs = Math.round((e.timestamp - started.ts) * 1000);
          if (e.encodedDataLength !== undefined) entry.encodedBytes = e.encodedDataLength;
          if (method === "Network.loadingFailed" && !entry.blockedReason)
            entry.error = e.errorText ?? "failed";
        }
        break;
      }
      case "Fetch.requestPaused": {
        const e = p as {
          requestId: string;
          networkId?: string;
          request: { method: string; url: string };
          resourceType: string;
        };
        const verdict = this.guard?.({
          method: e.request.method,
          url: e.request.url,
          resourceType: e.resourceType,
        }) ?? {
          block: false,
          reason: "",
        };
        if (verdict.block) {
          const entry = e.networkId ? this.networkById.get(e.networkId) : undefined;
          if (entry) entry.blockedReason = verdict.reason;
          else
            this.network.push({
              seq: this.nextSeq(),
              requestId: e.requestId,
              at: now,
              method: e.request.method,
              url: e.request.url,
              resourceType: e.resourceType,
              blockedReason: verdict.reason,
              finished: true,
            });
          void this.cdp
            .send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" })
            .catch(() => undefined);
        } else {
          void this.cdp.send("Fetch.continueRequest", { requestId: e.requestId }).catch(() => undefined);
        }
        break;
      }
      case "Page.javascriptDialogOpening": {
        const e = p as { type: string; message: string };
        // alert/beforeunload are acknowledged; confirm/prompt are dismissed so a dialog never approves an action.
        const accept = e.type === "alert" || e.type === "beforeunload";
        this.pushDialog({
          at: now,
          type: e.type,
          message: e.message,
          handled: accept ? "accepted" : "dismissed",
        });
        void this.cdp.send("Page.handleJavaScriptDialog", { accept }).catch(() => undefined);
        break;
      }
      case "Runtime.bindingCalled": {
        const e = p as { name: string; payload: string };
        if (e.name === TRANSIENT_BINDING) {
          this.recordTransient(e.payload, now);
          break;
        }
        if (e.name !== PRINT_BINDING) break;
        this.pushDialog({
          at: now,
          type: "print",
          message: `The page asked to print (${e.payload.slice(0, 200)}); the system print dialog is not available, so it was not opened.`,
          handled: "suppressed",
        });
        break;
      }
      case "Page.fileChooserOpened": {
        const e = p as { backendNodeId: number; mode: string };
        const waiter = this.fileChooserWaiters.shift();
        if (waiter) waiter(e);
        else this.pendingFileChooser = e;
        break;
      }
    }
  }

  private recordTransient(payload: string, at: string) {
    try {
      const m = JSON.parse(payload) as { text?: unknown; role?: unknown };
      if (typeof m.text !== "string" || !m.text) return;
      this.transientMessages.push({
        at,
        seq: this.nextSeq(),
        text: m.text.slice(0, 300),
        role: typeof m.role === "string" ? m.role.slice(0, 40) : "",
        url: this.url,
      });
      if (this.transientMessages.length > TRANSIENT_LIMIT)
        this.transientMessages.splice(0, this.transientMessages.length - TRANSIENT_LIMIT);
    } catch {}
  }

  /** Whether a short-lived message containing `text` (case-insensitive) appeared after event sequence `sinceSeq`. */
  messageAppeared(text: string, sinceSeq = 0): TransientMessage | undefined {
    const needle = text.replace(/\s+/g, " ").trim().toLowerCase();
    return this.transientMessages.find((m) => m.seq > sinceSeq && m.text.toLowerCase().includes(needle));
  }

  /** Polls `check` until it holds or `timeoutMs` passes; true when it held. */
  async waitUntil(check: () => Promise<boolean>, timeoutMs: number, intervalMs = 150): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check().catch(() => false)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(intervalMs);
    }
  }

  private async ensureIsolatedWorld(timeoutMs = this.timeoutMs): Promise<number> {
    if (this.isolatedContextId !== undefined) return this.isolatedContextId;
    // Documents created before the script was registered (e.g. about:blank) need the world created explicitly.
    const created = await this.cdp
      .send<{ executionContextId: number }>("Page.createIsolatedWorld", {
        frameId: this.mainFrameId,
        worldName: ISOLATED_WORLD,
      })
      .catch(() => undefined);
    if (created && this.isolatedContextId === undefined) {
      await this.cdp.send("Runtime.evaluate", {
        expression: PAGE_AGENT_SOURCE,
        contextId: created.executionContextId,
      });
      this.isolatedContextId = created.executionContextId;
    }
    if (this.isolatedContextId !== undefined) return this.isolatedContextId;
    await Promise.race([
      new Promise<void>((r) => this.contextWaiters.push(r)),
      sleep(timeoutMs).then(() => {
        throw new ActionError("page did not become ready", "timeout");
      }),
    ]);
    return this.isolatedContextId!;
  }

  /** Calls a method of the fixed page agent. Arguments are JSON-encoded, never interpolated as code. */
  private async agent<T>(method: string, ...args: unknown[]): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const contextId = await this.ensureIsolatedWorld();
      const expression = `window.__sqa[${JSON.stringify(method)}](...${JSON.stringify(args)})`;
      try {
        const r = await this.cdp.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
          "Runtime.evaluate",
          {
            expression,
            contextId,
            returnByValue: true,
            awaitPromise: true,
          },
        );
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
        return r.result.value as T;
      } catch (error) {
        // Context destroyed by navigation mid-call: wait for the new document and retry the read.
        if (/context|Cannot find|destroyed/i.test((error as Error).message)) {
          this.isolatedContextId = undefined;
          await sleep(100);
          continue;
        }
        throw error;
      }
    }
    throw new ActionError("page kept navigating", "timeout");
  }

  private async objectIdFor(elementId: string): Promise<string> {
    const contextId = await this.ensureIsolatedWorld();
    const r = await this.cdp.send<{ result: { objectId?: string; subtype?: string } }>("Runtime.evaluate", {
      expression: `window.__sqa.element(${JSON.stringify(elementId)})`,
      contextId,
    });
    if (!r.result.objectId || r.result.subtype === "null")
      throw new ActionError(`element ${elementId} is no longer on the page`, "element_not_found");
    return r.result.objectId;
  }

  // ---------- navigation and waiting ----------

  async navigate(url: string): Promise<void> {
    this.lastActionSeq = this.nextSeq();
    const loaded = this.waitForLoad();
    const r = await this.cdp.send<{ errorText?: string }>("Page.navigate", { url });
    if (r.errorText) throw new ActionError(`navigation failed: ${r.errorText}`, "navigation_failed");
    await loaded;
    await this.settle();
  }

  private waitForLoad(timeoutMs = 15_000): Promise<void> {
    return Promise.race([new Promise<void>((r) => this.loadWaiters.push(r)), sleep(timeoutMs)]);
  }

  /** Waits for the page to go quiet: document ready, no requests in flight for `idleMs`, bounded by `maxMs`. */
  async settle(idleMs = 250, maxMs = 5_000): Promise<void> {
    const deadline = Date.now() + maxMs;
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      await sleep(50);
      // Requests open for more than 2s (long polling, streaming) do not hold the page busy.
      const now = Date.now();
      const busy = [...this.inflight.values()].some((r) => now - r.wall < 2_000);
      if (busy) {
        quietSince = Date.now();
        continue;
      }
      if (Date.now() - quietSince >= idleMs) {
        const state = await this.agent<string>("readyState").catch(() => "loading");
        if (state === "complete" || state === "interactive") return;
      }
    }
  }

  private async history(delta: number) {
    const h = await this.cdp.send<{ currentIndex: number; entries: { id: number }[] }>(
      "Page.getNavigationHistory",
    );
    const target = h.entries[h.currentIndex + delta];
    if (!target) throw new ActionError(delta < 0 ? "no previous page" : "no next page", "navigation_failed");
    const loaded = this.waitForLoad();
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId: target.id });
    await loaded;
    await this.settle();
  }
  back() {
    return this.history(-1);
  }
  forward() {
    return this.history(1);
  }
  async reload() {
    const loaded = this.waitForLoad();
    await this.cdp.send("Page.reload");
    await loaded;
    await this.settle();
  }

  async waitForText(text: string, timeoutMs = this.timeoutMs): Promise<boolean> {
    return this.waitUntil(() => this.agent<boolean>("textPresent", text), timeoutMs);
  }

  async waitForUrl(substring: string, timeoutMs = this.timeoutMs): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.url.includes(substring)) return true;
      await sleep(100);
    }
    return false;
  }

  // ---------- observation ----------

  async observe(
    opts: { maxElements?: number; maxTextLines?: number } = {},
  ): Promise<Omit<BrowserObservation, "tabs" | "screenshotReference" | "blockedRequests">> {
    await this.settle(150, 3_000);
    const raw = await this.agent<
      Omit<
        BrowserObservation,
        | "tabs"
        | "dialogs"
        | "consoleErrors"
        | "pageErrors"
        | "failedRequests"
        | "screenshotReference"
        | "blockedRequests"
      >
    >("observe", opts);
    const since = this.lastObservedSeq;
    this.lastObservedSeq = this.seq;
    this.url = raw.url;
    this.title = raw.title;
    return {
      ...raw,
      dialogs: this.dialogs.slice(-5),
      consoleErrors: this.console
        .filter((c) => c.seq > since && c.level !== "warning")
        .map((c) => ({ kind: "console", text: c.text, url: c.url })),
      pageErrors: this.pageErrors
        .filter((c) => c.seq > since)
        .map((c) => ({ kind: "exception", text: c.text, url: c.url })),
      failedRequests: this.failedRequests()
        .filter((n) => n.seq > since)
        .map((n) => ({ method: n.method, url: n.url, status: n.status, error: n.error })),
    };
  }

  failedRequests(): NetworkEntry[] {
    return this.network.filter(
      (n) => !n.blockedReason && (n.error !== undefined || (n.status !== undefined && n.status >= 400)),
    );
  }

  blockedRequests(sinceSeq = 0): NetworkEntry[] {
    return this.network.filter((n) => n.blockedReason && n.seq > sinceSeq);
  }

  get eventSeq() {
    return this.seq;
  }

  describe(elementId: string) {
    return this.agent<{
      role: string;
      name: string;
      tag: string;
      inputType?: string;
      sensitive: boolean;
      submitsForm: { method: string; action: string } | null;
      authForm: boolean;
      href?: string;
    } | null>("describe", elementId);
  }

  async textPresent(text: string) {
    return this.agent<boolean>("textPresent", text);
  }

  async elementText(elementId: string) {
    return this.agent<string | null>("elementText", elementId);
  }

  async fieldState(elementId: string) {
    return this.agent<{ value: string; checked: boolean; focused: boolean } | null>("fieldState", elementId);
  }

  // ---------- actions ----------

  /** Scrolls the element into view and polls until it is actionable. Returns its viewport box. */
  private async actionable(
    elementId: string,
    needs: { visible?: boolean; enabled?: boolean; editable?: boolean; hitTest?: boolean },
    timeoutMs = this.timeoutMs,
  ): Promise<Box> {
    const deadline = Date.now() + timeoutMs;
    let last = "unknown";
    let previous: Box | undefined;
    while (Date.now() < deadline) {
      const exists = await this.agent<unknown>("describe", elementId);
      if (exists === null)
        throw new ActionError(
          `element ${elementId} is no longer on the page; inspect again`,
          "element_not_found",
        );
      await this.agent("scrollIntoView", elementId);
      const r = await this.agent<{ ok: boolean; reason?: string; box?: Box }>(
        "actionability",
        elementId,
        needs,
      );
      if (r.ok && r.box) {
        // Stable: same box on two consecutive checks (not animating).
        if (previous && Math.abs(previous.x - r.box.x) < 1 && Math.abs(previous.y - r.box.y) < 1)
          return r.box;
        previous = r.box;
        await sleep(40);
        continue;
      }
      last = r.reason ?? "not actionable";
      previous = undefined;
      await sleep(100);
    }
    throw new ActionError(
      `element ${elementId} is not actionable: ${last}`,
      last === "detached" ? "element_not_found" : "not_actionable",
    );
  }

  private async mouse(type: string, x: number, y: number, extra: Record<string, unknown> = {}) {
    await this.cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  }

  async click(elementId: string, opts: { clickCount?: number; button?: "left" | "right" } = {}) {
    const box = await this.actionable(elementId, { visible: true, enabled: true, hitTest: true });
    const { x, y } = await this.point("click", box);
    const button = opts.button ?? "left";
    await this.mouse("mouseMoved", x, y);
    for (let i = 1; i <= (opts.clickCount ?? 1); i++) {
      await this.mouse("mousePressed", x, y, { button, clickCount: i, buttons: 1 });
      await this.mouse("mouseReleased", x, y, { button, clickCount: i, buttons: 0 });
    }
    await this.afterAction();
    return { x, y };
  }

  async hover(elementId: string) {
    const box = await this.actionable(elementId, { visible: true, hitTest: true });
    const { x, y } = await this.point("hover", box);
    await this.mouse("mouseMoved", x, y);
    await sleep(150);
    return { x, y };
  }

  /** Replaces the field's value with `text`. The caller is responsible for keeping secrets out of logs. */
  async fill(elementId: string, text: string) {
    const d = await this.describe(elementId);
    if (!d)
      throw new ActionError(
        `element ${elementId} is no longer on the page; inspect again`,
        "element_not_found",
      );
    if (d.tag === "input" && ["checkbox", "radio", "file", "submit", "button"].includes(d.inputType ?? ""))
      throw new ActionError(
        `element ${elementId} is a ${d.inputType} input and cannot be filled`,
        "invalid_argument",
      );
    await this.point(
      "type",
      await this.actionable(elementId, { visible: true, enabled: true, editable: true }),
    );
    await this.agent("focus", elementId);
    await this.agent("clearValue", elementId);
    if (text.length > 0) await this.cdp.send("Input.insertText", { text });
    const state = await this.fieldState(elementId);
    if (state && state.value !== text && d.inputType !== "number")
      throw new ActionError(`field ${elementId} did not accept the value`, "not_actionable");
    return { valueLength: text.length };
  }

  async select(elementId: string, values: string[]) {
    await this.point("click", await this.actionable(elementId, { visible: true, enabled: true }));
    const r = await this.agent<{ ok: boolean; reason?: string; selected?: string[]; options?: string[] }>(
      "selectOption",
      elementId,
      values,
    );
    if (!r.ok)
      throw new ActionError(
        `${r.reason}; available options: ${(r.options ?? []).join(", ")}`,
        "invalid_argument",
      );
    await this.afterAction();
    return { selected: r.selected ?? [] };
  }

  async setChecked(elementId: string, checked: boolean) {
    const state = await this.fieldState(elementId);
    if (!state) throw new ActionError(`element ${elementId} is no longer on the page`, "element_not_found");
    if (state.checked !== checked) await this.click(elementId);
    const after = await this.fieldState(elementId);
    if (after?.checked !== checked)
      throw new ActionError(
        `element ${elementId} did not become ${checked ? "checked" : "unchecked"}`,
        "not_actionable",
      );
    return { checked };
  }

  async press(combo: string, elementId?: string) {
    let parsed: ReturnType<typeof parseKeyCombo>;
    try {
      parsed = parseKeyCombo(combo);
    } catch (error) {
      throw new ActionError((error as Error).message, "invalid_argument");
    }
    if (elementId) {
      await this.point("type", await this.actionable(elementId, { visible: true, enabled: true }));
      await this.agent("focus", elementId);
    } else this.lastActionSeq = this.nextSeq();
    const { def, modifiers } = parsed;
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers };
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: def.text ? "keyDown" : "rawKeyDown",
      ...base,
      text: def.text,
      unmodifiedText: def.text,
    });
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await this.afterAction();
  }

  async scroll(direction: "up" | "down" | "top" | "bottom", amount = 600) {
    const metrics = await this.cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
      "Page.getLayoutMetrics",
    );
    const x = metrics.cssLayoutViewport.clientWidth / 2;
    const y = metrics.cssLayoutViewport.clientHeight / 2;
    const deltaY =
      direction === "down" ? amount : direction === "up" ? -amount : direction === "bottom" ? 1e6 : -1e6;
    await this.point("scroll", { x, y, width: 0, height: 0 });
    await this.mouse("mouseWheel", x, y, { deltaX: 0, deltaY });
    await sleep(200);
  }

  /** Short wait for consequences of an input: a navigation it started, and the network going quiet. */
  private async afterAction() {
    await sleep(80);
    await this.settle(200, 8_000);
  }

  // ---------- files ----------

  async isFileInput(elementId: string) {
    return this.agent<boolean>("isFileInput", elementId);
  }

  async fileInputInfo(elementId: string) {
    const inputId = await this.agent<string | null>("nearestFileInput", elementId);
    if (!inputId) return null;
    const info = await this.agent<{ accept: string; multiple: boolean } | null>("fileInputAccept", inputId);
    return info ? { inputId, ...info } : null;
  }

  /**
   * Sets files on a file input (including hidden ones). If `elementId` is not itself a file input, clicks it and
   * answers the file chooser it opens, falling back to the nearest file input in the same form.
   */
  async setFiles(elementId: string, paths: string[]) {
    if (await this.isFileInput(elementId)) {
      const objectId = await this.objectIdFor(elementId);
      await this.cdp.send("DOM.setFileInputFiles", { files: paths, objectId });
    } else {
      this.pendingFileChooser = undefined;
      const chooser = new Promise<{ backendNodeId: number; mode: string }>((resolve) =>
        this.fileChooserWaiters.push(resolve),
      );
      await this.click(elementId);
      const opened =
        this.pendingFileChooser ?? (await Promise.race([chooser, sleep(2_000).then(() => undefined)]));
      this.fileChooserWaiters = [];
      if (opened) {
        await this.cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: opened.backendNodeId });
      } else {
        const info = await this.fileInputInfo(elementId);
        if (!info)
          throw new ActionError(
            `element ${elementId} did not open a file chooser and has no nearby file input`,
            "invalid_argument",
          );
        await this.cdp.send("DOM.setFileInputFiles", {
          files: paths,
          objectId: await this.objectIdFor(info.inputId),
        });
      }
    }
    await this.afterAction();
  }

  // ---------- capture and viewport ----------

  /** PNG of the viewport. Sensitive fields are blurred for the capture unless `mask` is false. */
  async screenshot(
    opts: { fullPage?: boolean; mask?: boolean } = {},
  ): Promise<{ png: Buffer; maskedFields: number }> {
    const mask = opts.mask !== false;
    const maskedFields = mask ? await this.agent<number>("maskSensitive", true).catch(() => 0) : 0;
    try {
      const r = await this.cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: opts.fullPage === true,
      });
      return { png: Buffer.from(r.data, "base64"), maskedFields };
    } finally {
      if (maskedFields > 0) await this.agent("maskSensitive", false).catch(() => undefined);
    }
  }

  async setFileChooserInterception(enabled: boolean) {
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled }).catch(() => undefined);
  }

  async setViewport(
    v: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number } | null,
  ) {
    if (!v) await this.cdp.send("Emulation.clearDeviceMetricsOverride");
    else
      await this.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: v.width,
        height: v.height,
        deviceScaleFactor: v.deviceScaleFactor ?? 1,
        mobile: v.mobile ?? false,
      });
  }

  async performanceTiming() {
    const contextId = await this.ensureIsolatedWorld();
    const r = await this.cdp.send<{ result: { value: unknown } }>("Runtime.evaluate", {
      expression:
        "(() => { const n = performance.getEntriesByType('navigation')[0]; const p = performance.getEntriesByType('paint'); return n ? { ttfbMs: n.responseStart, domContentLoadedMs: n.domContentLoadedEventEnd, loadMs: n.loadEventEnd, transferBytes: n.transferSize, firstContentfulPaintMs: (p.find(e => e.name === 'first-contentful-paint') || {}).startTime ?? null } : null })()",
      contextId,
      returnByValue: true,
    });
    return r.result.value as Record<string, number | null> | null;
  }

  /**
   * Runs axe-core (WCAG 2.x A/AA rules) against the current document from the isolated world, so the page cannot
   * see or tamper with it. Element HTML is truncated; callers redact before storing.
   */
  async accessibilityAudit(): Promise<{ url: string; violations: AccessibilityViolation[]; passes: number }> {
    const contextId = await this.ensureIsolatedWorld();
    const installed = await this.cdp.send<{ result: { value?: boolean } }>("Runtime.evaluate", {
      expression: "typeof window.axe === 'object'",
      contextId,
      returnByValue: true,
    });
    if (!installed.result.value)
      await this.cdp.send("Runtime.evaluate", { expression: loadAxe(), contextId });
    const r = await this.cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text: string } }>(
      "Runtime.evaluate",
      {
        expression: `axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] }).then(r => ({ url: location.href, passes: r.passes.length, violations: r.violations.map(v => ({ id: v.id, impact: v.impact ?? null, help: v.help, helpUrl: v.helpUrl, nodes: v.nodes.slice(0, 10).map(n => ({ target: n.target.join(" "), html: n.html.slice(0, 300), summary: (n.failureSummary || "").slice(0, 500) })) })) }))`,
        contextId,
        returnByValue: true,
        awaitPromise: true,
      },
    );
    if (r.exceptionDetails)
      throw new ActionError(`accessibility audit failed: ${r.exceptionDetails.text}`, "timeout");
    return r.result.value as { url: string; violations: AccessibilityViolation[]; passes: number };
  }

  async clearStorage(origin: string) {
    await this.cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }).catch(() => undefined);
  }

  async raw<T>(method: string, params?: Record<string, unknown>) {
    return this.cdp.send<T>(method, params);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.close().catch(() => undefined);
  }
}
