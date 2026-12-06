import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { decideRequest } from "@sqa/policy-engine";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BrowserSession, ChromiumTestHost } from "../src";

let demo: RunningDemo;
let dir: string;
let session: BrowserSession;

beforeAll(async () => {
  demo = await startDemoTarget({ otp: true });
});
afterAll(async () => {
  await demo.close();
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sqa-rt-"));
  session = new BrowserSession({
    host: await ChromiumTestHost.launch(),
    downloadDir: join(dir, "downloads"),
    timeoutMs: 4000,
  });
  await session.start();
});
afterEach(async () => {
  await session.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const byName = (obs: Awaited<ReturnType<BrowserSession["observe"]>>, name: string) => {
  const el = obs.elements.find((e) => e.name.toLowerCase() === name.toLowerCase());
  if (!el) throw new Error(`no element named ${name}; have ${obs.elements.map((e) => e.name).join(" | ")}`);
  return el;
};

async function login(code?: (email: string) => string) {
  const tab = session.forAgent();
  await tab.navigate(`${demo.url}/login`);
  let obs = await session.observe();
  await tab.fill(byName(obs, "Email").id, "qa.user@example.test");
  await tab.fill(byName(obs, "Password").id, "Correct-Horse-9");
  await tab.click(byName(obs, "Sign in").id);
  obs = await session.observe();
  expect(obs.url).toContain("/verify");
  const otp = code ? code("qa.user@example.test") : demo.state.lastOtp.get("qa.user@example.test")!;
  await tab.fill(byName(obs, "Verification code").id, otp);
  await tab.click(byName(obs, "Verify").id);
  return session.observe();
}

describe("browser runtime against the demo target", () => {
  it("observes the login form semantically and redacts password values", async () => {
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/login`);
    let obs = await session.observe();
    expect(obs.title).toContain("Sign in");
    expect(obs.forms).toHaveLength(1);
    expect(obs.forms[0]).toMatchObject({ method: "POST", hasPassword: true });
    const pw = byName(obs, "Password");
    expect(pw).toMatchObject({ role: "textbox", inputType: "password", sensitive: true });
    await tab.fill(pw.id, "hunter2-secret");
    obs = await session.observe();
    expect(JSON.stringify(obs)).not.toContain("hunter2-secret");
    expect(byName(obs, "Password").value).toBe("[REDACTED]");
  });

  it("shows a validation error for invalid credentials", async () => {
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/login`);
    const obs = await session.observe();
    await tab.fill(byName(obs, "Email").id, "qa.user@example.test");
    await tab.fill(byName(obs, "Password").id, "wrong");
    await tab.click(byName(obs, "Sign in").id);
    expect(await tab.textPresent("Invalid email or password")).toBe(true);
  });

  it("reports where the agent types and clicks, for the cursor drawn over the page", async () => {
    const pointers: { kind: string; x: number; y: number }[] = [];
    session.on((e) => {
      if (e.type === "pointer") pointers.push(e.pointer);
    });
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/login`);
    const obs = await session.observe();
    await tab.fill(byName(obs, "Email").id, "qa.user@example.test");
    await tab.click(byName(obs, "Sign in").id);
    expect(pointers.map((p) => p.kind)).toEqual(["type", "click"]);
    // The point is the element's centre in the viewport, which is where the click event lands.
    for (const p of pointers) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.y).toBeGreaterThan(0);
    }
    expect(pointers[1]!.y).toBeGreaterThan(pointers[0]!.y);
  });

  it("completes login with OTP and captures the dashboard console error and failed request", async () => {
    const obs = await login();
    expect(obs.url).toContain("/dashboard");
    await session.active.waitForText("Recent activity is unavailable");
    const after = await session.observe();
    const all = [...obs.consoleErrors, ...after.consoleErrors].map((c) => c.text).join("\n");
    expect(all).toContain("Analytics widget failed to initialise");
    const failed = session.active.failedRequests();
    expect(failed.some((f) => f.url.endsWith("/api/widgets/recent-activity") && f.status === 503)).toBe(true);
  });

  it("re-resolves after navigation: stale element ids fail clearly", async () => {
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/login`);
    const obs = await session.observe();
    await tab.navigate(`${demo.url}/login?error=invalid`);
    await expect(tab.click(byName(obs, "Sign in").id)).rejects.toThrow(/no longer on the page/);
  });

  it("uploads a file through a file input and creates an order", async () => {
    await login();
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/orders/new`);
    const obs = await session.observe();
    const file = join(dir, "po.csv");
    writeFileSync(file, "sku,qty\nA1,2\n");
    await tab.fill(byName(obs, "Customer name").id, "QA-AUTO Test Buyer");
    await tab.fill(byName(obs, "Item count").id, "2");
    await tab.fill(byName(obs, "Order total (USD)").id, "19.99");
    await tab.setFiles(byName(obs, "Purchase order (PDF, PNG or CSV, max 2 MB)").id, [file]);
    await tab.click(byName(obs, "Create order").id);
    expect(await tab.textPresent("Order ORD-1006 created")).toBe(true);
    expect(demo.state.orders.at(-1)).toMatchObject({
      customer: "QA-AUTO Test Buyer",
      attachment: { name: "po.csv" },
    });
  });

  it("captures a download into the quarantine directory", async () => {
    await login();
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/orders`);
    const obs = await session.observe();
    const d = await session.waitForDownload(() => tab.click(byName(obs, "Export CSV").id));
    expect(d.state).toBe("completed");
    expect(d.suggestedFilename).toBe("orders-export.csv");
    expect(readFileSync(d.path, "utf8")).toContain("ORD-1001");
  });

  it("blocks unapproved mutations at the network layer in production mode", async () => {
    const host = new URL(demo.url).hostname;
    let window = { mutation: false, login: false };
    await session.setGuard((req) =>
      decideRequest(req, {
        environment: "production",
        allowedDomains: [host],
        mutationWindowOpen: window.mutation,
        loginWindowOpen: window.login,
      }),
    );
    window = { mutation: false, login: true };
    await login();
    window = { mutation: false, login: false };
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/orders/ORD-1001`);
    const obs = await session.observe();
    await tab.click(byName(obs, "Mark as Confirmed").id);
    expect(demo.state.orders[0]!.status).toBe("Pending");
    const blocked = session.active.blockedRequests();
    expect(blocked.some((b) => b.method === "POST" && b.url.endsWith("/orders/ORD-1001/status"))).toBe(true);
  });

  it("never opens the OS print dialog: print() is recorded, and a confirm is dismissed", async () => {
    await login();
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/orders/ORD-1001`);
    let obs = await session.observe();
    await tab.click(byName(obs, "Print receipt").id);
    await tab.click(byName(obs, "Archive order").id);
    obs = await session.observe();
    expect(obs.dialogs).toEqual([
      expect.objectContaining({
        type: "print",
        handled: "suppressed",
        message: expect.stringContaining("Order ORD-1001"),
      }),
      expect.objectContaining({ type: "confirm", handled: "dismissed", message: "Archive this order?" }),
    ]);
    expect(obs.visibleText.join("\n")).toContain("Archive cancelled.");
  });

  it("rejects agent actions while the user is in control", async () => {
    await session.setController("user");
    expect(() => session.forAgent()).toThrow(/user is controlling/);
    await session.setController("ai");
    expect(session.forAgent()).toBeDefined();
  });

  it("opens and switches tabs", async () => {
    await session.newTab(`${demo.url}/login`);
    expect(session.tabList()).toHaveLength(2);
    const first = session.tabList()[0]!.id;
    await session.switchTab(first);
    expect(session.tabList().find((t) => t.active)?.id).toBe(first);
    const shot = await session.active.screenshot();
    expect(shot.png.subarray(1, 4).toString()).toBe("PNG");
  });
});

describe("quality checks", () => {
  it("runs axe-core in the isolated world and finds the controlled defect, invisible to the page", async () => {
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/help`);
    const audit = await session.active.accessibilityAudit();
    expect(audit.url).toContain("/help");
    expect(audit.violations.map((v) => v.id)).toContain("image-alt");
    // The page's own world never sees axe.
    const pageSees = await session.active.raw<{ result: { value: string } }>("Runtime.evaluate", {
      expression: "typeof window.axe",
      returnByValue: true,
    });
    expect(pageSees.result.value).toBe("undefined");
  });

  it("reports navigation timings and applies a viewport", async () => {
    const tab = session.forAgent();
    await tab.navigate(`${demo.url}/login`);
    const t = await session.active.performanceTiming();
    expect(t?.ttfbMs).toBeGreaterThanOrEqual(0);
    expect(t?.loadMs).toBeGreaterThan(0);
    await session.active.setViewport({ width: 390, height: 844, mobile: true });
    const w = await session.active.raw<{ result: { value: number } }>("Runtime.evaluate", {
      expression: "innerWidth",
      returnByValue: true,
    });
    expect(w.result.value).toBe(390);
    await session.active.setViewport(null);
  });
});
