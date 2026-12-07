import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// AppService imports Electron; resolving a target needs none of it.
vi.mock("electron", () => ({
  BrowserWindow: class {},
  Notification: class {},
  WebContentsView: class {},
  session: { fromPartition: () => ({}) },
}));
const { AppService } = await import("../src/main/app-service");

let dir: string;
let app: InstanceType<typeof AppService>;
const cipher = {
  encrypt: async (s: string) => Buffer.from(s),
  decrypt: async (b: Buffer) => b.toString(),
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sqa-resolve-"));
  app = new AppService(dir, cipher, {} as never, () => undefined, "test");
  await app.init();
});
afterEach(() => {
  (app as unknown as { storage: { close(): void } }).storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("resolveEnvironment", () => {
  it("allows every host the goal names, and starts at the first", async () => {
    const env = await app.resolveEnvironment(
      "prj_default",
      "QA the dashboard at http://a.localhost/admin and the shop at http://shop1.b.localhost.",
    );
    expect(env.baseUrl).toBe("http://a.localhost/admin");
    expect(env.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost"]);
    expect(env.kind).toBe("local");
  });

  it("reads hosts from attached brief files too", async () => {
    const env = await app.resolveEnvironment("prj_default", "test the attached brief at http://a.localhost", [
      "Storefront: http://shop1.b.localhost/cart",
    ]);
    expect(env.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost"]);
  });

  it("re-pointing the project's environment merges the hosts instead of replacing them", async () => {
    const first = await app.resolveEnvironment("prj_default", "test http://a.localhost");
    const next = await app.resolveEnvironment("prj_default", "now test http://shop1.b.localhost/x");
    expect(next.id).toBe(first.id);
    expect(next.baseUrl).toBe("http://shop1.b.localhost/x");
    expect(next.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost"]);
    // A production host among them makes the environment production-like.
    const prod = await app.resolveEnvironment("prj_default", "and https://shop.example.com");
    expect(prod.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost", "shop.example.com"]);
    expect(prod.kind).toBe("unknown");
    expect(prod.allowedDomains).not.toContain("*");
  });
});
