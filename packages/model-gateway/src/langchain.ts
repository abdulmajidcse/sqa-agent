import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  type MessageContent,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import type {
  AgentContinuation,
  AgentMessage,
  AgentRequest,
  AgentResponse,
  ConnectionTestResult,
  ModelCapabilities,
  ModelProvider,
  ToolCall,
} from "@sqa/shared";
import { capabilitiesFor, type ProviderConfig, ProviderError } from "./config";
import { fromToolCalls } from "./normalize";
import { attachmentText, runState } from "./prompt";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
export const OMNIROUTE_URL = "http://localhost:20128/v1";
const ANTHROPIC_URL = "https://api.anthropic.com";

/** A LangChain chat model for a saved provider, sized for one request's output budget. */
const DEFAULT_URLS = {
  openai: "https://api.openai.com/v1",
  openrouter: OPENROUTER_URL,
  omniroute: OMNIROUTE_URL,
} as const;

export type ChatModelFactory = (maxOutputTokens: number) => BaseChatModel;

/**
 * The LangChain integration for a saved provider: `ChatAnthropic` for Anthropic (or an Anthropic-compatible gateway),
 * `ChatOpenAI` on the Responses API for OpenAI, and `ChatOpenAI` on Chat Completions for OpenRouter and
 * OmniRoute. The SDK clients
 * do their own retries and timeouts, configured from the provider.
 */
export function langChainModel(config: ProviderConfig, apiKey: string | undefined): ChatModelFactory {
  const common = { model: config.model, maxRetries: config.maxRetries };
  switch (config.type) {
    case "anthropic":
      return (maxTokens) =>
        new ChatAnthropic({
          ...common,
          maxTokens,
          // A missing key fails at request time (as an auth error), not when the provider is built.
          apiKey: apiKey ?? "",
          // Always explicit: without a base URL LangChain would route through LangSmith's gateway when
          // LANGSMITH_GATEWAY is set.
          anthropicApiUrl: config.baseUrl ?? ANTHROPIC_URL,
          clientOptions: { timeout: config.timeoutMs, defaultHeaders: config.customHeaders },
        });
    case "openai":
    case "openrouter":
    case "omniroute": {
      const baseURL = config.baseUrl ?? DEFAULT_URLS[config.type];
      return (maxTokens) =>
        new ChatOpenAI({
          ...common,
          maxTokens,
          apiKey: apiKey ?? "",
          useResponsesApi: config.type === "openai",
          timeout: config.timeoutMs,
          configuration: {
            baseURL,
            defaultHeaders: config.customHeaders,
          },
        });
    }
    default:
      throw new ProviderError(`${config.type} is not a LangChain provider`, "bad_request", false);
  }
}

/**
 * Runs a LangChain chat model as a ModelProvider. LangChain only talks to the model: the app's runtime still owns the
 * loop, so every tool call the model makes comes back here as a normalized call that the registry validates and the
 * policy engine permits. Tools are bound from the run's JSON schemas; LangChain never executes them. LangSmith tracing
 * is switched off (`TRACING_ENV`), so transcripts go only to the model provider.
 *
 * `chatModel` lets tests pass any `BaseChatModel` that supports `bindTools`.
 */
export class LangChainProvider implements ModelProvider {
  readonly id: string;
  private readonly model: ChatModelFactory;
  private readonly inflight = new Map<string, AbortController>();

  constructor(
    private readonly config: ProviderConfig,
    apiKey: string | undefined,
    chatModel?: ChatModelFactory,
  ) {
    this.id = config.id;
    this.model = chatModel ?? langChainModel(config, apiKey);
    disableTracing();
  }

  async getCapabilities(): Promise<ModelCapabilities> {
    return capabilitiesFor(this.config);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    try {
      await this.model(16).invoke([new HumanMessage("Reply with the single word: ok")], {
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      return { ok: true, latencyMs: Date.now() - started, model: this.config.model };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, error: toProviderError(error).message };
    }
  }

  createResponse(request: AgentRequest) {
    return this.send(request);
  }

  continueResponse(request: AgentContinuation) {
    return this.send(request);
  }

  async cancel(requestId: string) {
    this.inflight.get(requestId)?.abort();
  }

  private async send(request: AgentRequest): Promise<AgentResponse> {
    const controller = new AbortController();
    request.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    this.inflight.set(request.requestId, controller);
    try {
      const model = this.model(request.maxOutputTokens);
      if (!model.bindTools) throw new ProviderError("this model cannot call tools", "bad_request", false);
      const bound = model.bindTools(
        request.tools.map((t) => ({
          type: "function" as const,
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        })),
      );
      const anthropic = this.config.type === "anthropic";
      const reply = (await bound.invoke(toLangChainMessages(request, { cache: anthropic }), {
        signal: controller.signal,
      })) as AIMessage;
      const calls: ToolCall[] = (reply.tool_calls ?? []).map((c, i) => ({
        // Some models return calls without ids; the runtime needs one per call to pair results.
        id: c.id || `lc-${request.requestId}-${i}`,
        name: c.name,
        arguments: c.args ?? {},
      }));
      for (const bad of reply.invalid_tool_calls ?? [])
        calls.push({
          id: bad.id || `lc-${request.requestId}-bad-${calls.length}`,
          name: bad.name ?? "unknown",
          // Malformed arguments become an error marker the registry rejects, as for the HTTP adapters.
          arguments: { __invalid_json__: String(bad.args ?? "").slice(0, 200) },
        });
      const usage = reply.usage_metadata;
      const cacheRead = usage?.input_token_details?.cache_read;
      const cacheWrite = usage?.input_token_details?.cache_creation;
      return fromToolCalls(textOf(reply.content).trim(), calls, {
        providerRequestId: reply.id,
        usage: {
          inputTokens: usage?.input_tokens ?? 0,
          outputTokens: usage?.output_tokens ?? 0,
          ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
        },
      });
    } catch (error) {
      if (request.signal?.aborted) throw new ProviderError("request cancelled", "cancelled", false);
      throw toProviderError(error);
    } finally {
      this.inflight.delete(request.requestId);
    }
  }
}

/**
 * LangChain turns on LangSmith tracing (which uploads every prompt and reply) when one of these variables is "true".
 * Transcripts can hold page content and redacted run state that must stay on this machine, so a LangChain provider
 * clears them for the process before it sends anything.
 */
export const TRACING_ENV = [
  "LANGSMITH_TRACING_V2",
  "LANGCHAIN_TRACING_V2",
  "LANGSMITH_TRACING",
  "LANGCHAIN_TRACING",
] as const;

function disableTracing() {
  for (const name of TRACING_ENV) delete process.env[name];
}

/**
 * The transcript as LangChain messages. History is append-only, like the run itself: each user or tool message carries
 * the run state frozen onto it when it was first sent (`context`), and only a message without one (the newest) gets
 * the current state. So every turn's request starts with the previous turn's request, byte for byte.
 *
 * With `cache` (Anthropic), the system prompt and the newest block carry cache breakpoints: the tools, system prompt
 * and everything sent before are read from the prompt cache, and only the new turn is written.
 */
export function toLangChainMessages(request: AgentRequest, opts: { cache?: boolean } = {}): BaseMessage[] {
  const anthropic = !!opts.cache;
  const out: BaseMessage[] = [
    new SystemMessage({
      content: [{ type: "text", text: request.system, ...(anthropic ? EPHEMERAL : {}) }],
    }),
  ];
  const history = request.messages;
  history.forEach((m, i) => {
    const newest = i === history.length - 1;
    out.push(
      ...toMessages(
        m,
        anthropic,
        runState(m.role === "assistant" ? undefined : m.context, newest ? request.context : undefined),
      ),
    );
  });
  // A transcript ending with the model's own turn (it should not) still gets the run state as a user message.
  if (history.at(-1)?.role === "assistant" || !history.length)
    out.push(new HumanMessage({ content: [{ type: "text", text: runState(undefined, request.context)! }] }));
  if (anthropic) markTail(out.at(-1)!);
  return out;
}

const EPHEMERAL = { cache_control: { type: "ephemeral" as const } };

/** Puts a cache breakpoint on the last content block of a message. */
function markTail(message: BaseMessage) {
  if (!Array.isArray(message.content) || !message.content.length) return;
  const blocks = [...message.content] as Record<string, unknown>[];
  blocks[blocks.length - 1] = { ...blocks.at(-1)!, ...EPHEMERAL };
  message.content = blocks as MessageContent as never;
}

function toMessages(m: AgentMessage, anthropic: boolean, state: string | undefined): BaseMessage[] {
  const stateBlock = state ? [{ type: "text" as const, text: state }] : [];
  if (m.role === "user")
    return [
      new HumanMessage({
        content: [
          ...(m.attachments ?? []).map((a) =>
            a.kind === "image"
              ? { type: "image_url" as const, image_url: { url: `data:${a.mediaType};base64,${a.data}` } }
              : { type: "text" as const, text: attachmentText(a) },
          ),
          { type: "text" as const, text: m.content },
          ...stateBlock,
        ],
      }),
    ];
  if (m.role === "assistant")
    return [
      new AIMessage({
        content: m.text ?? "",
        tool_calls: (m.toolCalls ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          args: (c.arguments ?? {}) as Record<string, unknown>,
          type: "tool_call" as const,
        })),
      }),
    ];
  // ChatAnthropic drops a ToolMessage's error status; native tool_result blocks keep `is_error`, so a failed call
  // still reads as a failure to the model. The run state rides in the same user message, after the results.
  if (anthropic)
    return [
      new HumanMessage({
        content: [
          ...m.results.map((r) => ({
            type: "tool_result",
            tool_use_id: r.callId,
            is_error: !r.ok,
            content: JSON.stringify(r.ok ? r.output : { error: r.error }),
          })),
          ...stateBlock,
        ],
      }),
    ];
  // OpenAI-style APIs need each result as its own tool message; the state follows as a user message.
  return [
    ...m.results.map(
      (r) =>
        new ToolMessage({
          tool_call_id: r.callId,
          name: r.name,
          content: JSON.stringify(r.ok ? r.output : { error: r.error }),
          status: r.ok ? "success" : "error",
        }),
    ),
    ...(state ? [new HumanMessage({ content: stateBlock })] : []),
  ];
}

function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .map((c) => (c.type === "text" && typeof (c as { text?: unknown }).text === "string" ? c.text : ""))
    .join("");
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const e = error as Error & { status?: number; status_code?: number; name?: string };
  const status = e.status ?? e.status_code;
  // LangChain appends its own troubleshooting link; the UI never mentions LangChain.
  let message = (e.message || String(error)).replace(/\s*Troubleshooting URL:.*$/s, "").trim();
  // A gateway (OmniRoute) accepted our key but has no working upstream account for the model's route.
  if (/no active credentials for provider/i.test(message))
    message +=
      " — the gateway accepted the API key, but the upstream provider this model routes to has no active account; add or enable one in the gateway, or pick another model.";
  if (e.name === "AbortError" || e.name === "TimeoutError" || /timed? ?out/i.test(e.name ?? ""))
    return new ProviderError("request timed out", "timeout", true);
  if (status === 401 || status === 403) return new ProviderError(message, "auth", false, status);
  if (status === 429) return new ProviderError(message, "rate_limit", true, status);
  if (status && status >= 500) return new ProviderError(message, "server", true, status);
  if (status) return new ProviderError(message, "bad_request", false, status);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|connection error|network/i.test(message))
    return new ProviderError(`network error: ${message}`, "network", true);
  return new ProviderError(message, "invalid_response", true);
}
