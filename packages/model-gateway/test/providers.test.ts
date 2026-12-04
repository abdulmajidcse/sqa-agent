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
  toAnthropicMessages,
} from "../src";

let server: Server;
let base: string;
let lastBody: Record<string, unknown> = {};
let lastHeaders: IncomingMessage["headers"] = {};
let sse: string | undefined;
let reply: (path: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    lastBody = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    lastHeaders = req.headers;
    if (sse) {
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_test_1" });
      res.end(sse);
      return;
    }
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

describe("OpenAI-compatible normalization", () => {
  it("translates transcript and tool calls both ways", async () => {
    reply = () => ({
      status: 200,
      body: {
        id: "chat_1",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: "Inspecting",
              tool_calls: [
                {
                  id: "t9",
                  type: "function",
                  function: { name: "browser_inspect", arguments: '{"scope":"visible_page"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 8 },
      },
    });
    const r = await createProvider(cfg("openai_compatible"), "KEY").createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      text: "Inspecting",
      calls: [{ id: "t9", name: "browser_inspect", arguments: { scope: "visible_page" } }],
      usage: { inputTokens: 120, outputTokens: 8 },
    });
    const msgs = lastBody.messages as { role: string; tool_call_id?: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(msgs[3]!.tool_call_id).toBe("c1");
    expect(lastHeaders.authorization).toBe("Bearer KEY");
    expect(lastHeaders["x-gateway"]).toBe("omniroute");
    expect(JSON.stringify(lastBody)).not.toContain("KEY");
  });
  it("marks malformed argument JSON so validation rejects it", async () => {
    reply = () => ({
      status: 200,
      body: {
        choices: [
          { message: { tool_calls: [{ id: "t1", function: { name: "browser_click", arguments: "{bad" } }] } },
        ],
      },
    });
    const r = await createProvider(cfg("openai_compatible"), "K").createResponse(request);
    expect(
      r.type === "tool_calls" && (r.calls[0]!.arguments as Record<string, unknown>).__invalid_json__,
    ).toBeTruthy();
  });
  it("maps HTTP errors to typed provider errors", async () => {
    reply = () => ({ status: 401, body: { error: "bad key" } });
    await expect(createProvider(cfg("openai_compatible"), "K").createResponse(request)).rejects.toMatchObject(
      { kind: "auth", retryable: false },
    );
    reply = () => ({ status: 429, body: {} });
    await expect(createProvider(cfg("openai_compatible"), "K").createResponse(request)).rejects.toMatchObject(
      { kind: "rate_limit", retryable: true },
    );
  });
});

describe("OpenAI Responses normalization", () => {
  it("sends function_call items and parses function_call output", async () => {
    reply = () => ({
      status: 200,
      body: {
        id: "resp_1",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "ok" }] },
          { type: "function_call", call_id: "fc1", name: "browser_open", arguments: '{"url":"http://x"}' },
        ],
        usage: { input_tokens: 50, output_tokens: 5 },
      },
    });
    const r = await createProvider(cfg("openai_responses"), "K").createResponse(request);
    expect(r).toMatchObject({ type: "tool_calls", calls: [{ id: "fc1", name: "browser_open" }] });
    const input = lastBody.input as { type?: string; call_id?: string }[];
    expect(input.some((i) => i.type === "function_call" && i.call_id === "c1")).toBe(true);
    expect(input.some((i) => i.type === "function_call_output" && i.call_id === "c1")).toBe(true);
    expect(lastBody.instructions).toBe("SYSTEM");
    expect(lastBody.store).toBe(false);
  });
});

describe("Anthropic-compatible normalization", () => {
  it("streams tool_use blocks, sends tool_result blocks and the run state", async () => {
    const events = [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "m-1",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking" } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "tu1", name: "browser_inspect", input: {} },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"scope":"visible_page"}' },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ];
    sse = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    const r = await createProvider(cfg("anthropic_compatible"), "AKEY").createResponse(request);
    sse = undefined;
    expect(r).toMatchObject({
      type: "tool_calls",
      text: "Looking",
      calls: [{ id: "tu1", name: "browser_inspect", arguments: { scope: "visible_page" } }],
      providerRequestId: "msg_1",
    });
    const msgs = lastBody.messages as {
      role: string;
      content: { type: string; tool_use_id?: string; text?: string }[];
    }[];
    expect(msgs[1]!.content[0]).toMatchObject({ type: "tool_use", id: "c1" });
    expect(msgs[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
    expect(msgs[2]!.content.at(-1)!.text).toContain("<run_state>");
    expect(lastHeaders.authorization ?? lastHeaders["x-api-key"]).toMatch(/AKEY/);
    expect((msgs.at(-1)!.content.at(-1) as { cache_control?: unknown }).cache_control).toEqual({
      type: "ephemeral",
    });
    expect(lastBody.betas).toBeUndefined();
    expect(lastBody.fallbacks).toBeUndefined();
  });
  it("keeps arguments with their tool when a gateway reuses one block index", async () => {
    const start = (block: Record<string, unknown>) => ({
      type: "content_block_start",
      index: 0,
      content_block: block,
    });
    const json = (partial_json: string) => ({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json },
    });
    const stop = { type: "content_block_stop", index: 0 };
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_2",
          type: "message",
          role: "assistant",
          model: "m-1",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      start({ type: "text", text: "" }),
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Starting." } },
      stop,
      start({ type: "tool_use", id: "tu1", name: "browser_open", input: {} }),
      json('{"url": "http://x/"'),
      json("}"),
      stop,
      start({ type: "tool_use", id: "tu2", name: "browser_inspect", input: {} }),
      stop,
      start({ type: "tool_use", id: "tu3", name: "browser_click", input: {} }),
      json('{"elementId": "e7"}'),
      stop,
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ];
    sse = events.map((d) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    const r = await createProvider(cfg("anthropic_compatible"), "AKEY").createResponse(request);
    sse = undefined;
    expect(r).toMatchObject({
      type: "tool_calls",
      text: "Starting.",
      calls: [
        { id: "tu1", name: "browser_open", arguments: { url: "http://x/" } },
        { id: "tu2", name: "browser_inspect", arguments: {} },
        { id: "tu3", name: "browser_click", arguments: { elementId: "e7" } },
      ],
      usage: { inputTokens: 10, outputTokens: 9 },
    });
  });
  it("maps a refusal stop reason to a non-retryable error", async () => {
    sse = [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "msg_2",
            type: "message",
            role: "assistant",
            model: "m-1",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
      ],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ]
      .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
      .join("");
    const r = await createProvider(cfg("anthropic_compatible"), "AKEY").createResponse(request);
    sse = undefined;
    expect(r).toMatchObject({ type: "error", retryable: false });
  });
});

describe("Anthropic history is append-only", () => {
  it("replays frozen run state and original assistant blocks, rendering only the newest turn", () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig-1" };
    const tool = { type: "tool_use", id: "c1", name: "browser_click", input: { elementId: "e1" } };
    const history: AgentRequest["messages"] = [
      { role: "user", content: "Test login", context: "STATE-1" },
      {
        role: "assistant",
        toolCalls: [{ id: "c1", name: "browser_click", arguments: { elementId: "e1" } }],
        replay: { format: "anthropic-messages", content: [thinking, tool] },
      },
      { role: "tool", results: [{ callId: "c1", name: "browser_click", ok: true, output: {} }] },
    ];
    const first = toAnthropicMessages(history, request.context);
    expect(first[0]!.content).toEqual([
      { type: "text", text: "Test login" },
      { type: "text", text: "<run_state>\nSTATE-1\n</run_state>" },
    ]);
    expect(first[1]!.content).toEqual([thinking, tool]);
    expect(JSON.stringify(first[2]!.content)).toContain("Goal: Test login");
    // Once the newest turn's state is frozen, a later context change does not rewrite it.
    history[2] = { ...history[2]!, context: "STATE-2" } as AgentRequest["messages"][number];
    const later = toAnthropicMessages(history, { ...request.context, stepCount: 50 });
    expect(JSON.stringify(later[2]!.content)).toContain("STATE-2");
    expect(JSON.stringify(later.slice(0, 2))).toBe(JSON.stringify(first.slice(0, 2)));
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
  it("sends images and file text before the goal to Anthropic", () => {
    const [first] = toAnthropicMessages(withFiles, request.context);
    expect(first!.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
      { type: "text", text: '<attachment name="Spec (v1)">\nLogin needs 2FA.\n</attachment>' },
      { type: "text", text: "Check the page against @Spec" },
      expect.objectContaining({ type: "text" }),
    ]);
  });
  it("sends them as content parts to OpenAI-style providers", async () => {
    reply = () => ({ status: 200, body: { choices: [{ message: { content: "ok" } }] } });
    await createProvider(cfg("openai_compatible"), "K").createResponse({ ...request, messages: withFiles });
    const user = (lastBody.messages as { role: string; content: unknown }[])[1]!;
    expect(user.content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "text", text: '<attachment name="Spec (v1)">\nLogin needs 2FA.\n</attachment>' },
      { type: "text", text: "Check the page against @Spec" },
    ]);
    reply = () => ({ status: 200, body: { status: "completed", output: [] } });
    await createProvider(cfg("openai_responses"), "K").createResponse({ ...request, messages: withFiles });
    expect((lastBody.input as { content: unknown }[])[0]!.content).toEqual([
      { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
      { type: "input_text", text: '<attachment name="Spec (v1)">\nLogin needs 2FA.\n</attachment>' },
      { type: "input_text", text: "Check the page against @Spec" },
    ]);
  });
  it("repeats only the start of a long goal in the run state", () => {
    const goal = `Test this plan:\n${"step ".repeat(5000)}`;
    const msgs = toAnthropicMessages([{ role: "user", content: goal }], { ...request.context, goal });
    const state = JSON.stringify(msgs[0]!.content.at(-1));
    expect(state.length).toBeLessThan(goal.length);
    expect(state).toContain("full goal in the first message");
    expect(JSON.stringify(msgs[0]!.content[0])).toContain("step step");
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
    for (const type of ["anthropic", "anthropic_compatible"] as const) {
      const r = await listModels(type, base, "AKEY");
      expect(r.source).toBe("suggested");
      expect(r.error).toBeUndefined();
      expect(r.models.map((m) => m.id)).toEqual([
        "claude-opus-5-5",
        "claude-fable-5-2",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
      ]);
    }
    expect(calls).toBe(0);
  });

  it("returns each model once when an OpenAI-style gateway repeats ids", async () => {
    reply = () => ({ status: 200, body: { data: [{ id: "x" }, { id: "x" }, { id: "y" }] } });
    const o = await listModels("openai_compatible", `${base}/v1`, "OKEY");
    expect(o.models.map((m) => m.id)).toEqual(["x", "y"]);
  });

  it("reads GET /models for OpenAI-style providers", async () => {
    reply = (path) =>
      path === "/v1/models"
        ? { status: 200, body: { data: [{ id: "b-model" }, { id: "a-model" }, { nope: 1 }] } }
        : { status: 404, body: {} };
    const r = await listModels("openai_compatible", `${base}/v1`, "OKEY");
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
    const o = await listModels("openai_compatible", `${base}/v1`, undefined);
    expect(o).toMatchObject({ source: "suggested", models: [], error: "models endpoint returned 401" });
    const oa = await listModels("openai_responses", `${base}/v1`, undefined);
    expect(oa.source).toBe("suggested");
    expect(oa.models.map((m) => m.id)).toContain("gpt-6.2-astra");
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
    const router = suggestedModels("openai_compatible", "https://openrouter.ai/api/v1").map((m) => m.id);
    expect(router).toContain("anthropic/claude-opus-5.5");
    expect(router).toContain("openai/gpt-6.2-astra");
    // An unknown OpenAI-compatible gateway gets no guesses.
    expect(suggestedModels("openai_compatible", "http://127.0.0.1:8000/v1")).toEqual([]);
  });

  it("offers only Anthropic, OpenAI and OpenRouter as presets, never the mock", () => {
    expect(PROVIDER_PRESETS.map((p) => p.label)).toEqual(["Anthropic", "OpenAI", "OpenRouter"]);
    expect(PROVIDER_PRESETS.every((p) => p.model)).toBe(true);
  });
});
