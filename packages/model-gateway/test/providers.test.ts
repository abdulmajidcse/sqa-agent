import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentRequest } from "@sqa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createProvider,
  listModels,
  PROVIDER_PRESETS,
  type ProviderConfig,
  suggestedModels,
  toLangChainMessages,
} from "../src";

let server: Server;
let base: string;
let lastHeaders: IncomingMessage["headers"] = {};
let reply: (path: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    lastHeaders = req.headers;
    const r = reply(req.url ?? "");
    res.writeHead(r.status, { "content-type": "application/json", "x-request-id": "req_test_1" });
    res.end(JSON.stringify(r.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const request: AgentRequest = {
  requestId: "r1",
  runId: "run1",
  system: "SYSTEM",
  maxOutputTokens: 1000,
  tools: [
    {
      name: "browser_click",
      description: "click",
      inputSchema: { type: "object", properties: { elementId: { type: "string" } } },
    },
  ],
  messages: [
    { role: "user", content: "Test login" },
    { role: "assistant", toolCalls: [{ id: "c1", name: "browser_click", arguments: { elementId: "e1" } }] },
    { role: "tool", results: [{ callId: "c1", name: "browser_click", ok: true, output: { clicked: true } }] },
  ],
  context: {
    goal: "Test login",
    targetUrl: "http://x",
    environment: { name: "L", kind: "local", effectiveKind: "local" },
    scope: "standard",
    agentState: "EXECUTING",
    policySummary: [],
    secretRefs: ["password"],
    fixtures: [],
    plan: { suites: [], cases: [] },
    discoveries: [],
    knowledge: [],
    stepCount: 1,
    remainingSteps: 99,
  },
};

const cfg = (type: ProviderConfig["type"], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: "p",
  displayName: "p",
  type,
  baseUrl: base,
  model: "m-1",
  apiKeyRef: null,
  customHeaders: { "x-gateway": "omniroute" },
  timeoutMs: 5000,
  maxRetries: 0,
  capabilityOverrides: {},
  ...extra,
});

describe("provider history is append-only", () => {
  it("replays each message's frozen run state, so a turn's request starts with the previous one", () => {
    const history: AgentRequest["messages"] = [
      { role: "user", content: "Test login", context: "STATE-1" },
      { role: "assistant", toolCalls: [{ id: "c1", name: "browser_click", arguments: { elementId: "e1" } }] },
      { role: "tool", results: [{ callId: "c1", name: "browser_click", ok: true, output: {} }] },
    ];
    const ser = (r: AgentRequest) =>
      toLangChainMessages(r, { cache: true }).map((m) => JSON.stringify(m.content));
    // Without a frozen state, the newest message gets the current one, carrying the cache breakpoint.
    expect(ser({ ...request, messages: history }).at(-1)).toMatch(/Goal: Test login.*cache_control/);
    // The runtime freezes the state onto the newest message before sending, and the next turn appends to it.
    history[2] = { ...history[2]!, context: "STATE-2" } as AgentRequest["messages"][number];
    const first = ser({ ...request, messages: history });
    expect(first[1]).toContain("STATE-1");
    history.push(
      { role: "assistant", toolCalls: [{ id: "c2", name: "browser_inspect", arguments: {} }] },
      {
        role: "tool",
        results: [{ callId: "c2", name: "browser_inspect", ok: true, output: {} }],
        context: "STATE-3",
      },
    );
    const later = ser({ ...request, messages: history, context: { ...request.context, stepCount: 50 } });
    // Everything sent before is identical except the moved breakpoint, so it is read from the cache.
    const strip = (x: string) => x.replace(/,"cache_control":\{"type":"ephemeral"\}/g, "");
    expect(later.slice(0, first.length).map(strip)).toEqual(first.map(strip));
    expect(later.at(-1)).toMatch(/STATE-3.*cache_control/);
    expect(later.filter((c) => c.includes("cache_control"))).toHaveLength(2);
  });

  it("sends the run state once per turn, not a second copy after the history", () => {
    const msgs = toLangChainMessages(request, { cache: true });
    expect(msgs.filter((m) => JSON.stringify(m.content).includes("<run_state>"))).toHaveLength(1);
  });
});

describe("attachments", () => {
  const withFiles: AgentRequest["messages"] = [
    {
      role: "user",
      content: "Check the page against @Spec",
      attachments: [
        { kind: "image", name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=" },
        { kind: "text", name: "Spec (v1)", mediaType: "text/markdown", text: "Login needs 2FA." },
      ],
    },
  ];
  it("sends images and file text before the message", () => {
    const [, first] = toLangChainMessages({ ...request, messages: withFiles });
    expect((first!.content as unknown[]).slice(0, 3)).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "text", text: '<attachment name="Spec (v1)">\nLogin needs 2FA.\n</attachment>' },
      { type: "text", text: "Check the page against @Spec" },
    ]);
  });
  it("repeats only the start of a long goal in the run state", () => {
    const goal = `Test this plan:\n${"step ".repeat(5000)}`;
    const msgs = toLangChainMessages({
      ...request,
      messages: [{ role: "user", content: goal }],
      context: { ...request.context, goal },
    });
    const state = JSON.stringify((msgs[1]!.content as unknown[]).at(-1));
    expect(state.length).toBeLessThan(goal.length);
    expect(state).toContain("full goal in the first message");
  });
});

describe("mock provider", () => {
  it("follows the same protocol and starts by opening the target", async () => {
    const r = await createProvider(cfg("mock"), undefined).createResponse({
      ...request,
      messages: [{ role: "user", content: "Test login" }],
    });
    expect(r).toMatchObject({
      type: "tool_calls",
      calls: [{ name: "browser_open", arguments: { url: "http://x" } }],
    });
  });
});

describe("model listing for the picker", () => {
  it("offers Anthropic providers only the four Claude models, without asking the gateway", async () => {
    let calls = 0;
    reply = () => {
      calls++;
      return { status: 200, body: { data: [{ type: "model", id: "anthropic/minimax/minimax-m4[1m]" }] } };
    };
    const r = await listModels("anthropic", base, "AKEY");
    expect(r.source).toBe("suggested");
    expect(r.error).toBeUndefined();
    expect(r.models.map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
    expect(calls).toBe(0);
  });

  it("returns each model once when an OpenAI-style gateway repeats ids", async () => {
    reply = () => ({ status: 200, body: { data: [{ id: "x" }, { id: "x" }, { id: "y" }] } });
    const o = await listModels("openrouter", `${base}/v1`, "OKEY");
    expect(o.models.map((m) => m.id)).toEqual(["x", "y"]);
  });

  it("reads GET /models for OpenAI-style providers", async () => {
    reply = (path) =>
      path === "/v1/models"
        ? { status: 200, body: { data: [{ id: "b-model" }, { id: "a-model" }, { nope: 1 }] } }
        : { status: 404, body: {} };
    const r = await listModels("openrouter", `${base}/v1`, "OKEY");
    expect(r).toEqual({
      source: "provider",
      models: [
        { id: "a-model", label: "a-model" },
        { id: "b-model", label: "b-model" },
      ],
    });
    expect(lastHeaders.authorization).toBe("Bearer OKEY");
  });

  it("falls back to suggestions with the reason when the provider can't list models", async () => {
    reply = () => ({ status: 401, body: { error: { message: "bad key" } } });
    // An OpenAI-compatible gateway at another address gets no guesses.
    const o = await listModels("openai", `${base}/v1`, undefined);
    expect(o).toMatchObject({ source: "suggested", models: [], error: "models endpoint returned 401" });
    expect(suggestedModels("openai").map((m) => m.id)).toContain("gpt-6.2-astra");
  });

  it("suggests real model ids per provider when nothing can be listed", () => {
    expect(suggestedModels("anthropic").map((m) => m.id)).toEqual(
      expect.arrayContaining([
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        "claude-fable-5-2",
      ]),
    );
    const router = suggestedModels("openrouter").map((m) => m.id);
    expect(router).toContain("anthropic/claude-opus-5.5");
    expect(router).toContain("openai/gpt-6.2-astra");
    expect(suggestedModels("openai", "http://127.0.0.1:8000/v1")).toEqual([]);
  });

  it("defaults OmniRoute to auto and suggests it when the gateway can't list", async () => {
    expect(PROVIDER_PRESETS.find((p) => p.type === "omniroute")?.model).toBe("auto");
    const listing = await listModels("omniroute", "http://127.0.0.1:9/v1", undefined, 2_000);
    expect(listing.source).toBe("suggested");
    expect(listing.models.map((m) => m.id)).toEqual(["auto"]);
  });

  it("offers Anthropic, OpenAI, OpenRouter and OmniRoute by name only, never the mock", () => {
    expect(PROVIDER_PRESETS.map((p) => p.label)).toEqual(["Anthropic", "OpenAI", "OpenRouter", "OmniRoute"]);
    expect(JSON.stringify(PROVIDER_PRESETS)).not.toMatch(/langchain/i);
    expect(PROVIDER_PRESETS.every((p) => p.model)).toBe(true);
  });
});
