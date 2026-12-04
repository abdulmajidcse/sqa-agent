import { describe, expect, it } from "vitest";
import {
  classifyEnvironment,
  classifyUrl,
  decide,
  decideRequest,
  effectiveRisk,
  guardActive,
  labelIntent,
  resolveMode,
} from "../src";

describe("environment classification", () => {
  it.each([
    ["http://localhost:3000", "local"],
    ["http://127.0.0.1:4010/login", "local"],
    ["http://192.168.1.20", "local"],
    ["https://app.staging.example.com", "staging"],
    ["https://uat-portal.example.com", "staging"],
    ["https://sandbox.example.com", "test"],
    ["https://shop.example.com", "unknown"],
    ["not a url", "unknown"],
  ])("%s → %s", (url, kind) => {
    expect(classifyUrl(url).kind).toBe(kind);
  });

  it("treats unknown as production", () => {
    expect(classifyEnvironment("https://shop.example.com").effective).toBe("production");
  });

  it("does not let a declaration loosen a public host", () => {
    const c = classifyEnvironment("https://shop.example.com", "local");
    expect(c.effective).toBe("production");
  });

  it("lets a declaration tighten", () => {
    expect(classifyEnvironment("https://app.staging.example.com", "production").effective).toBe("production");
    expect(classifyEnvironment("http://localhost:3000", "staging").effective).toBe("staging");
  });
});

describe("label intent", () => {
  it.each([
    ["Delete order", "destructive"],
    ["Refund payment", "destructive"],
    ["Send to courier", "destructive"],
    ["Mark as Packed", "mutating"],
    ["Save", "mutating"],
    ["Sign in", "neutral"],
    ["Search", "neutral"],
    ["View details", "neutral"],
    [undefined, "neutral"],
  ])("%s → %s", (label, intent) => {
    expect(labelIntent(label)).toBe(intent);
  });

  it("raises a click on a POST form to mutate", () => {
    expect(
      effectiveRisk({ tool: "browser_click", risk: "read", submitsForm: { method: "post", action: "/x" } }),
    ).toBe("mutate");
  });
});

describe("policy decisions", () => {
  const prod = { environment: "production" as const, allowedDomains: ["shop.example.com"] };
  const local = { environment: "local" as const, allowedDomains: ["localhost"] };

  it("allows reads in production", () => {
    expect(
      decide({ tool: "browser_inspect", risk: "read", targetHost: "shop.example.com" }, prod).decision,
    ).toBe("allow");
  });
  it("asks before a state change in production", () => {
    const d = decide(
      { tool: "browser_click", risk: "read", targetLabel: "Mark as Packed", targetHost: "shop.example.com" },
      prod,
    );
    expect(d.decision).toBe("require_approval");
  });
  it("denies destructive actions on production data", () => {
    expect(decide({ tool: "browser_click", risk: "read", targetLabel: "Delete order" }, prod).decision).toBe(
      "deny",
    );
  });
  it("asks for destructive actions on owned test records", () => {
    expect(
      decide(
        { tool: "browser_click", risk: "read", targetLabel: "Delete order", ownedTestRecord: true },
        prod,
      ).decision,
    ).toBe("require_approval");
  });
  it("asks before uploads and downloads in production", () => {
    expect(decide({ tool: "file_upload", risk: "upload" }, prod).decision).toBe("require_approval");
    expect(decide({ tool: "file_wait_for_download", risk: "download" }, prod).decision).toBe(
      "require_approval",
    );
  });
  it("denies navigation outside allowed domains", () => {
    expect(
      decide({ tool: "browser_open", risk: "read", targetHost: "evil.example.net" }, prod).decision,
    ).toBe("deny");
  });
  it("allows mutations locally but asks for destructive ones", () => {
    expect(decide({ tool: "browser_click", risk: "read", targetLabel: "Save" }, local).decision).toBe(
      "allow",
    );
    expect(decide({ tool: "browser_click", risk: "read", targetLabel: "Delete" }, local).decision).toBe(
      "require_approval",
    );
  });
  it("respects disabled tools", () => {
    expect(
      decide({ tool: "browser_click", risk: "read" }, { ...local, disabledTools: ["browser_click"] })
        .decision,
    ).toBe("deny");
  });
});

describe("network guard", () => {
  const base = {
    environment: "production" as const,
    allowedDomains: ["shop.example.com"],
    loginWindowOpen: false,
  };
  it("blocks unapproved POST in production", () => {
    expect(
      decideRequest(
        { method: "POST", url: "https://shop.example.com/api/orders" },
        { ...base, mutationWindowOpen: false },
      ).block,
    ).toBe(true);
  });
  it("lets GET through", () => {
    expect(
      decideRequest(
        { method: "GET", url: "https://shop.example.com/api/orders" },
        { ...base, mutationWindowOpen: false },
      ).block,
    ).toBe(false);
  });
  it("allows POST inside an approved window", () => {
    expect(
      decideRequest(
        { method: "POST", url: "https://shop.example.com/api/orders" },
        { ...base, mutationWindowOpen: true },
      ).block,
    ).toBe(false);
  });
  it("still blocks POST to other hosts inside a window", () => {
    expect(
      decideRequest(
        { method: "POST", url: "https://tracker.example.net/c" },
        { ...base, mutationWindowOpen: true },
      ).block,
    ).toBe(true);
  });
  it("lets the user's own submissions through while they hold control, but not to other hosts", () => {
    expect(
      decideRequest(
        { method: "POST", url: "https://shop.example.com/verify" },
        { ...base, mutationWindowOpen: false, userInControl: true },
      ).block,
    ).toBe(false);
    expect(
      decideRequest(
        { method: "POST", url: "https://tracker.example.net/c" },
        { ...base, mutationWindowOpen: false, userInControl: true },
      ).block,
    ).toBe(true);
  });
  it("does not interfere outside production", () => {
    expect(
      decideRequest(
        { method: "DELETE", url: "http://localhost/x" },
        { ...base, environment: "local", mutationWindowOpen: false },
      ).block,
    ).toBe(false);
  });
});

describe("action modes chosen by the user", () => {
  const at = (environment: "local" | "production", mode: "read_only" | "ask" | "full") => ({
    environment,
    allowedDomains: ["app.example.com"],
    mode,
  });
  const save = { tool: "browser_click", risk: "read" as const, targetLabel: "Save" };
  const del = { tool: "browser_click", risk: "read" as const, targetLabel: "Delete order" };
  const typing = { tool: "browser_fill", risk: "input" as const };

  it("read-only denies changes and deletions even locally, but allows typing and signing in", () => {
    expect(decide(save, at("local", "read_only")).decision).toBe("deny");
    expect(decide(del, at("local", "read_only")).decision).toBe("deny");
    expect(decide({ tool: "file_upload", risk: "upload" }, at("local", "read_only")).decision).toBe("deny");
    expect(decide(typing, at("local", "read_only")).decision).toBe("allow");
    expect(decide({ tool: "browser_click", risk: "auth" }, at("local", "read_only")).decision).toBe("allow");
    expect(
      decide({ tool: "file_wait_for_download", risk: "download" }, at("local", "read_only")).decision,
    ).toBe("require_approval");
  });

  it("ask needs approval for every change, also locally, and for deletions on production", () => {
    expect(decide(save, at("local", "ask")).decision).toBe("require_approval");
    expect(decide(del, at("production", "ask")).decision).toBe("require_approval");
    expect(decide(typing, at("production", "ask")).decision).toBe("allow");
  });

  it("full access runs changes without asking, also on production, but still asks before deleting", () => {
    expect(decide(save, at("production", "full")).decision).toBe("allow");
    expect(decide({ tool: "file_upload", risk: "upload" }, at("production", "full")).decision).toBe("allow");
    expect(decide(del, at("production", "full")).decision).toBe("require_approval");
  });

  it("never loosens the domain allow-list or disabled tools", () => {
    expect(
      decide({ tool: "browser_open", risk: "read", targetHost: "evil.example.net" }, at("local", "full"))
        .decision,
    ).toBe("deny");
    expect(decide(save, { ...at("local", "full"), disabledTools: ["browser_click"] }).decision).toBe("deny");
  });

  it("auto resolves from the environment", () => {
    expect(resolveMode("auto", "production")).toBe("read_only");
    expect(resolveMode(undefined, "unknown")).toBe("read_only");
    expect(resolveMode("auto", "local")).toBe("full");
    expect(resolveMode("ask", "local")).toBe("ask");
  });

  it("runs the network guard for read-only and ask everywhere, and never in full access", () => {
    expect(guardActive("read_only", "local")).toBe(true);
    expect(guardActive("ask", "local")).toBe(true);
    expect(guardActive("full", "production")).toBe(false);
    expect(guardActive("auto", "production")).toBe(true);
    expect(guardActive(undefined, "local")).toBe(false);
    const guard = { allowedDomains: ["localhost"], loginWindowOpen: false, mutationWindowOpen: false };
    expect(
      decideRequest(
        { method: "POST", url: "http://localhost/x" },
        { ...guard, environment: "local", mode: "read_only" },
      ).block,
    ).toBe(true);
    expect(
      decideRequest(
        { method: "POST", url: "https://app.example.com/x" },
        { ...guard, allowedDomains: ["app.example.com"], environment: "production", mode: "full" },
      ).block,
    ).toBe(false);
  });
});

describe("commands on the user's computer", () => {
  const cfg = (mode?: "autonomous" | "full" | "ask" | "read_only") => ({
    environment: "production" as const,
    allowedDomains: ["*"],
    ...(mode ? { mode } : {}),
  });
  it.each([
    ["autonomous", "allow"],
    ["full", "require_approval"],
    ["ask", "require_approval"],
    ["read_only", "deny"],
    [undefined, "require_approval"],
  ] as const)("in %s mode a command is %s", (mode, decision) => {
    expect(decide({ tool: "system_run_command", risk: "execute" }, cfg(mode)).decision).toBe(decision);
  });
  it('"*" allows any site for general chats', () => {
    expect(decide({ tool: "browser_open", risk: "read", targetHost: "example.org" }, cfg()).decision).toBe(
      "allow",
    );
  });
});
