import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { AgentRequest } from "@sqa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  canTranscribe,
  createProvider,
  LangChainProvider,
  langChainModel,
  listModels,
  type ProviderConfig,
  suggestedModels,
  TRACING_ENV,
  toLangChainMessages,
} from "../src";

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
    { role: "tool", results: [{ callId: "c1", name: "browser_click", ok: false, error: "not visible" }] },
  ],
  context: {
    goal: "Test login",
    targetUrl: "http://x",
    environment: { name: "L", kind: "local", effectiveKind: "local" },
    scope: "standard",
    agentState: "EXECUTING",
    policySummary: [],
    secretRefs: [],
    fixtures: [],
    plan: { suites: [], cases: [] },
    discoveries: [],
    knowledge: [],
    stepCount: 1,
    remainingSteps: 99,
  },
};

const cfg = (type: ProviderConfig["type"], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: "lc",
  displayName: "LangChain",
  type,
  baseUrl: null,
  model: "m-1",
  apiKeyRef: null,
  customHeaders: {},
  timeoutMs: 10_000,
  maxRetries: 0,
  capabilityOverrides: {},
  ...extra,
});

/** A LangChain chat model that answers with a fixed message and records what it was sent. */
class Scripted extends FakeListChatModel {
  sent: BaseMessage[][] = [];
  bound: unknown[] = [];
  constructor(private readonly reply: AIMessage) {
    super({ responses: [""] });
  }
  override bindTools(tools: unknown[]) {
    this.bound = tools;
    return this as never;
  }
  override async invoke(messages: BaseMessage[]) {
    this.sent.push(messages);
    return this.reply as never;
  }
}

const scripted = (reply: AIMessage) => {
  const model = new Scripted(reply);
  return { model, factory: () => model };
};

describe("LangChain provider", () => {
  it("sends the transcript as LangChain messages with the run state last", () => {
    const msgs = toLangChainMessages(request);
    // The results go back as tool messages; the run state follows them as the newest user message.
    expect(msgs.map((m) => m.type)).toEqual(["system", "human", "ai", "tool", "human"]);
    expect((msgs[2] as AIMessage).tool_calls).toMatchObject([
      { id: "c1", name: "browser_click", args: { elementId: "e1" } },
    ]);
    expect(msgs[3]!.content).toBe(JSON.stringify({ error: "not visible" }));
    expect(JSON.stringify(msgs[4]!.content)).toMatch(/<run_state>\\nGoal: Test login/);
    // Without caching, no block carries a breakpoint.
    expect(JSON.stringify(msgs)).not.toContain("cache_control");
  });

  it("normalizes tool calls (with or without ids) and usage, and binds the run's tool schemas", async () => {
    const { model, factory } = scripted(
      new AIMessage({
        content: "Clicking.",
        tool_calls: [
          { id: "t1", name: "browser_click", args: { elementId: "e2" }, type: "tool_call" },
          { id: "", name: "browser_inspect", args: {}, type: "tool_call" },
        ],
        usage_metadata: {
          input_tokens: 120,
          output_tokens: 7,
          total_tokens: 127,
          input_token_details: { cache_read: 100 },
        },
      }),
    );
    const r = await new LangChainProvider(cfg("openai"), "K", factory).createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      text: "Clicking.",
      calls: [
        { id: "t1", name: "browser_click", arguments: { elementId: "e2" } },
        { id: "lc-r1-1", name: "browser_inspect", arguments: {} },
      ],
      usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 100 },
    });
    expect(model.bound).toEqual([
      {
        type: "function",
        function: { name: "browser_click", description: "click", parameters: request.tools[0]!.inputSchema },
      },
    ]);
  });

  it("marks malformed tool arguments so the registry rejects them", async () => {
    const { factory } = scripted(
      new AIMessage({
        content: "",
        invalid_tool_calls: [
          {
            id: "bad",
            name: "browser_click",
            args: "{elementId:",
            error: "bad json",
            type: "invalid_tool_call",
          },
        ],
      }),
    );
    const r = await new LangChainProvider(cfg("openai"), "K", factory).createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      calls: [{ id: "bad", name: "browser_click", arguments: { __invalid_json__: "{elementId:" } }],
    });
  });

  it("turns a text-only reply into an assistant message", async () => {
    const { factory } = scripted(new AIMessage("All done."));
    const r = await new LangChainProvider(cfg("openai"), "K", factory).createResponse(request);
    expect(r).toMatchObject({ type: "assistant_message", text: "All done." });
  });

  it("switches LangSmith tracing off, so transcripts go only to the model provider", () => {
    for (const name of TRACING_ENV) process.env[name] = "true";
    new LangChainProvider(cfg("openai"), "K", scripted(new AIMessage("x")).factory);
    for (const name of TRACING_ENV) expect(process.env[name]).toBeUndefined();
  });

  it("never lets LANGSMITH_GATEWAY reroute a provider without a base URL", () => {
    process.env.LANGSMITH_GATEWAY = "true";
    try {
      const anthropic = langChainModel(cfg("anthropic"), "k")(10) as unknown as { apiUrl?: string };
      expect(anthropic.apiUrl).toBe("https://api.anthropic.com");
      const router = langChainModel(cfg("openrouter"), "k")(10) as unknown as {
        clientConfig?: { baseURL?: string };
      };
      expect(router.clientConfig?.baseURL).toBe("https://openrouter.ai/api/v1");
      const omni = langChainModel(cfg("omniroute"), "k")(10) as unknown as {
        clientConfig?: { baseURL?: string };
      };
      expect(omni.clientConfig?.baseURL).toBe("http://localhost:20128/v1");
    } finally {
      delete process.env.LANGSMITH_GATEWAY;
    }
  });
});

/** One fake server stands in for the Anthropic, OpenAI and OpenRouter APIs the LangChain SDK clients call. */
let server: Server;
let base: string;
let seen: { path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }[] = [];
let status = 200;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const path = req.url ?? "";
    seen.push({ path, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    const json = (body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "request-id": "req_1" });
      res.end(JSON.stringify(status === 200 ? body : { error: { type: "error", message: "nope" } }));
    };
    if (path.endsWith("/v1/messages"))
      return json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [
          { type: "text", text: "Clicking." },
          { type: "tool_use", id: "toolu_1", name: "browser_click", input: { elementId: "e9" } },
        ],
        stop_reason: "tool_use",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 40,
        },
      });
    if (path.endsWith("/responses"))
      return json({
        id: "resp_1",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "gpt-6.2-astra",
        output: [
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "browser_click",
            arguments: '{"elementId":"e9"}',
            status: "completed",
          },
        ],
        usage: {
          input_tokens: 300,
          output_tokens: 6,
          total_tokens: 306,
          input_tokens_details: { cached_tokens: 250 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
    if (path.endsWith("/chat/completions"))
      return json({
        id: "chat_1",
        object: "chat.completion",
        created: 1,
        model: "anthropic/claude-opus-5.5",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_2",
                  type: "function",
                  function: { name: "browser_click", arguments: '{"elementId":"e9"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 4, total_tokens: 204 },
      });
    if (path.endsWith("/models"))
      return json({ data: [{ id: "openai/gpt-6.2-astra" }, { id: "x-ai/grok-4.7" }] });
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen = [];
  status = 200;
});

describe("Anthropic through LangChain (ChatAnthropic)", () => {
  it("sends tools, a cached system prompt and the run state, and maps the tool call and cache usage", async () => {
    const provider = createProvider(
      cfg("anthropic", {
        baseUrl: base,
        model: "claude-opus-5-5",
        customHeaders: { "x-team": "qa" },
      }),
      "sk-ant-test",
    );
    const r = await provider.createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      text: "Clicking.",
      calls: [{ id: "toolu_1", name: "browser_click", arguments: { elementId: "e9" } }],
      // LangChain reports input including cache reads and writes, like the native adapter.
      usage: { inputTokens: 950, outputTokens: 5, cacheReadTokens: 900, cacheWriteTokens: 40 },
    });
    const call = seen.find((s) => s.path.endsWith("/v1/messages"))!;
    expect(call.headers.authorization ?? call.headers["x-api-key"]).toMatch(/sk-ant-test/);
    expect(call.headers["x-team"]).toBe("qa");
    const body = call.body as {
      model: string;
      max_tokens: number;
      system: { text: string; cache_control?: unknown }[];
      tools: { name: string; input_schema: unknown }[];
      messages: { role: string; content: { type: string; cache_control?: unknown; is_error?: boolean }[] }[];
    };
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.max_tokens).toBe(1000);
    expect(body.system).toEqual([{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }]);
    expect(body.tools[0]).toMatchObject({
      name: "browser_click",
      input_schema: request.tools[0]!.inputSchema,
    });
    // The failed tool result goes back as an error, and the newest block (the run state) carries the cache breakpoint.
    const blocks = body.messages.flatMap((m) => m.content);
    expect(blocks.find((b) => b.type === "tool_result")).toMatchObject({ is_error: true });
    expect(blocks.at(-1)).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
    expect(body.messages.at(-1)!.role).toBe("user");
  });

  it("reports an auth failure as an auth error, without retrying", async () => {
    status = 401;
    const provider = createProvider(cfg("anthropic", { baseUrl: base }), "bad");
    await expect(provider.createResponse(request)).rejects.toMatchObject({ kind: "auth", retryable: false });
    expect(seen).toHaveLength(1);
  });
});

describe("OpenAI through LangChain (ChatOpenAI, Responses API)", () => {
  it("calls the Responses API with the run's tools and maps the call and cached tokens", async () => {
    const provider = createProvider(
      cfg("openai", { baseUrl: `${base}/v1`, model: "gpt-6.2-astra" }),
      "sk-oa",
    );
    const r = await provider.createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      calls: [{ id: "call_1", name: "browser_click", arguments: { elementId: "e9" } }],
      usage: { inputTokens: 300, outputTokens: 6, cacheReadTokens: 250 },
    });
    const call = seen.find((s) => s.path.endsWith("/v1/responses"))!;
    expect(call.headers.authorization).toBe("Bearer sk-oa");
    const body = call.body as {
      model: string;
      tools: { name: string }[];
      input: { type?: string; role?: string }[];
    };
    expect(body.model).toBe("gpt-6.2-astra");
    expect(body.tools.map((t) => t.name)).toEqual(["browser_click"]);
    // The earlier call and its result are replayed as Responses items.
    expect(body.input.some((i) => i.type === "function_call")).toBe(true);
    expect(body.input.some((i) => i.type === "function_call_output")).toBe(true);
    expect(JSON.stringify(body)).not.toContain("cache_control");
  });
});

describe("OpenRouter through LangChain (ChatOpenAI, Chat Completions)", () => {
  it("calls chat completions at the OpenRouter base URL and maps the call", async () => {
    const provider = createProvider(
      cfg("openrouter", { baseUrl: `${base}/api/v1`, model: "anthropic/claude-opus-5.5" }),
      "sk-or",
    );
    const r = await provider.createResponse(request);
    expect(r).toMatchObject({
      type: "tool_calls",
      calls: [{ id: "call_2", name: "browser_click", arguments: { elementId: "e9" } }],
      usage: { inputTokens: 200, outputTokens: 4 },
    });
    const call = seen.find((s) => s.path.endsWith("/api/v1/chat/completions"))!;
    expect(call.headers.authorization).toBe("Bearer sk-or");
    const body = call.body as { model: string; messages: { role: string }[]; tools: unknown[] };
    expect(body.model).toBe("anthropic/claude-opus-5.5");
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(body.tools).toHaveLength(1);
  });

  it("lists models like the native providers, and can transcribe", async () => {
    expect(await listModels("openrouter", `${base}/api/v1`, "sk-or")).toEqual({
      source: "provider",
      models: [
        { id: "openai/gpt-6.2-astra", label: "openai/gpt-6.2-astra" },
        { id: "x-ai/grok-4.7", label: "x-ai/grok-4.7" },
      ],
    });
    expect((await listModels("anthropic", base, "k")).models).toEqual(suggestedModels("anthropic"));
    expect(canTranscribe("openai")).toBe(true);
    expect(canTranscribe("anthropic")).toBe(false);
  });
});
