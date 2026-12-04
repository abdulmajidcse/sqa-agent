import Anthropic from "@anthropic-ai/sdk";
import type {
  AgentContext,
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

/** Models that run the thinking-block prefix check and accept `thinking.block_binding`. */
const BINDING_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-2",
  "claude-mythos-5-1",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]);

/** Block types that can be replayed verbatim; anything else (e.g. a fallback boundary) uses the normalized form. */
const REPLAYABLE = new Set(["text", "thinking", "redacted_thinking", "tool_use"]);

/** Marks assistant turns whose original Anthropic content blocks are kept for verbatim replay. */
const ANTHROPIC_REPLAY = "anthropic-messages";

/** Models known to accept server-side refusal fallbacks with `fallbacks: "default"`. */
const FALLBACK_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
]);

/**
 * Anthropic Messages API, also used for Anthropic-compatible gateways (custom base URL). Gateways get the plain
 * request: no beta features, because a proxy may reject unknown fields.
 */
export class AnthropicProvider implements ModelProvider {
  readonly id: string;
  private readonly client: Anthropic;
  private readonly inflight = new Map<string, AbortController>();
  private readonly firstParty: boolean;

  constructor(
    private readonly config: ProviderConfig,
    apiKey: string | undefined,
  ) {
    this.id = config.id;
    this.firstParty = config.type === "anthropic" && !config.baseUrl;
    this.client = new Anthropic({
      apiKey: apiKey ?? null,
      baseURL: config.baseUrl ?? undefined,
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      defaultHeaders: config.customHeaders,
    });
  }

  async getCapabilities(): Promise<ModelCapabilities> {
    return capabilitiesFor(this.config);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    try {
      const r = await this.client.messages.create({
        model: this.config.model,
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
      });
      return { ok: true, latencyMs: Date.now() - started, model: r.model };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, error: toProviderError(error).message };
    }
  }

  createResponse(request: AgentRequest): Promise<AgentResponse> {
    return this.send(request);
  }

  continueResponse(request: AgentContinuation): Promise<AgentResponse> {
    return this.send(request);
  }

  async cancel(requestId: string) {
    this.inflight.get(requestId)?.abort();
  }

  private async send(request: AgentRequest): Promise<AgentResponse> {
    const controller = new AbortController();
    this.inflight.set(request.requestId, controller);
    request.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    const tools: Anthropic.Tool[] = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
    }));
    // Stable prefix first (tools, system) for prompt caching; run state goes last as a mid-turn user note.
    const messages = toAnthropicMessages(request.messages, request.context);
    const body = {
      model: this.config.model,
      max_tokens: request.maxOutputTokens,
      system: [
        { type: "text" as const, text: request.system, cache_control: { type: "ephemeral" as const } },
      ],
      tools,
      tool_choice: { type: "auto" as const },
      messages,
    };
    try {
      let message: Anthropic.Message | Anthropic.Beta.BetaMessage;
      if (this.firstParty) {
        const betas: string[] = [];
        if (FALLBACK_MODELS.has(this.config.model)) betas.push("server-side-fallback-2026-07-01");
        // Observation trimming edits older tool results. Models that bind thinking to the exact prefix would reject
        // the replayed blocks after such an edit; drop_block removes only the affected blocks instead.
        const binding = BINDING_MODELS.has(this.config.model);
        if (binding) betas.push("thinking-binding-controls-2026-08-01");
        message = await this.client.beta.messages
          .stream(
            {
              ...body,
              // Automatic caching moves a breakpoint along the growing conversation tail.
              cache_control: { type: "ephemeral" },
              ...(betas.length ? { betas: betas as Anthropic.Beta.AnthropicBeta[] } : {}),
              ...(FALLBACK_MODELS.has(this.config.model) ? { fallbacks: "default" as const } : {}),
              ...(binding
                ? {
                    thinking: {
                      type: "adaptive" as const,
                      block_binding: { prefix_mismatch_behavior: "drop_block" as const },
                    },
                  }
                : {}),
              messages: body.messages as Anthropic.Beta.BetaMessageParam[],
            },
            { signal: controller.signal },
          )
          .finalMessage();
      } else {
        // Gateways get no top-level automatic caching (a beta-era field a proxy may reject); an explicit breakpoint on
        // the newest block caches the conversation so far instead.
        const events = await this.client.messages.create(
          { ...body, messages: withTailBreakpoint(body.messages), stream: true },
          { signal: controller.signal },
        );
        message = await accumulateInOrder(events);
      }
      return toAgentResponse(message, this.firstParty);
    } catch (error) {
      throw toProviderError(error);
    } finally {
      this.inflight.delete(request.requestId);
    }
  }
}

/**
 * Builds the message list append-only: each user/tool turn carries the run state frozen when it was first sent, and
 * assistant turns replay the original content blocks (thinking with signatures included). Only the newest turn gets a
 * fresh render. The prefix therefore never changes, which keeps the prompt cache warm and thinking blocks valid.
 */
export function toAnthropicMessages(
  history: AgentMessage[],
  context: AgentContext,
): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const push = (role: "user" | "assistant", blocks: Anthropic.ContentBlockParam[]) => {
    const prev = out.at(-1);
    if (prev?.role === role && Array.isArray(prev.content)) prev.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  history.forEach((m, i) => {
    const newest = i === history.length - 1;
    if (m.role === "assistant") {
      if (m.replay?.format === ANTHROPIC_REPLAY) {
        push("assistant", m.replay.content as Anthropic.ContentBlockParam[]);
        return;
      }
      const content: Anthropic.ContentBlockParam[] = [];
      if (m.text) content.push({ type: "text", text: m.text });
      for (const c of m.toolCalls ?? [])
        content.push({
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: (c.arguments ?? {}) as Record<string, unknown>,
        });
      if (content.length) push("assistant", content);
      return;
    }
    const blocks: Anthropic.ContentBlockParam[] =
      m.role === "user"
        ? [
            // Images (and files) before the request, which is where Claude reads them best.
            ...(m.attachments ?? []).map(
              (a): Anthropic.ContentBlockParam =>
                a.kind === "image"
                  ? { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } }
                  : { type: "text", text: attachmentText(a) },
            ),
            { type: "text", text: m.content },
          ]
        : m.results.map((r) => ({
            type: "tool_result" as const,
            tool_use_id: r.callId,
            is_error: !r.ok,
            content: JSON.stringify(r.ok ? r.output : { error: r.error }),
          }));
    const state = runState(m.context, newest ? context : undefined);
    if (state) blocks.push({ type: "text", text: state });
    push("user", blocks);
  });
  if (out.at(-1)?.role !== "user") {
    const state = runState(undefined, context);
    if (state) push("user", [{ type: "text", text: state }]);
  }
  return out;
}

/** Copies the messages with a cache breakpoint on the last block of the last message. */
export function withTailBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content) || !last.content.length) return messages;
  const blocks: Anthropic.ContentBlockParam[] = [...last.content];
  const tail = blocks.at(-1)!;
  if (tail.type === "text" || tail.type === "tool_result")
    blocks[blocks.length - 1] = { ...tail, cache_control: { type: "ephemeral" } };
  return [...messages.slice(0, -1), { role: "user", content: blocks }];
}

/**
 * Builds the message from raw stream events in arrival order. Some gateways reuse one block `index` for every block,
 * which makes the SDK's index-based accumulator attach tool arguments to the wrong block; blocks never interleave, so
 * each delta belongs to the most recently started block.
 */
export async function accumulateInOrder(
  events: AsyncIterable<Anthropic.RawMessageStreamEvent>,
): Promise<Anthropic.Message> {
  let message: Anthropic.Message | undefined;
  const json = new Map<Anthropic.ContentBlock, string>();
  for await (const e of events) {
    if (e.type === "message_start") message = { ...e.message, content: [] };
    if (!message) continue;
    const current = message.content.at(-1);
    switch (e.type) {
      case "content_block_start":
        message.content.push({ ...e.content_block } as Anthropic.ContentBlock);
        break;
      case "content_block_delta":
        if (!current) break;
        if (e.delta.type === "text_delta" && current.type === "text") current.text += e.delta.text;
        else if (e.delta.type === "input_json_delta" && current.type === "tool_use")
          json.set(current, (json.get(current) ?? "") + e.delta.partial_json);
        else if (e.delta.type === "thinking_delta" && current.type === "thinking")
          current.thinking += e.delta.thinking;
        else if (e.delta.type === "signature_delta" && current.type === "thinking")
          current.signature = e.delta.signature;
        break;
      case "message_delta":
        message.stop_reason = e.delta.stop_reason;
        message.stop_sequence = e.delta.stop_sequence ?? null;
        message.usage = { ...message.usage, output_tokens: e.usage.output_tokens };
        break;
    }
  }
  if (!message) throw new ProviderError("the stream ended without a message", "server", true);
  for (const [block, raw] of json)
    if (block.type === "tool_use")
      try {
        block.input = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        // Left unparsed on purpose: the registry's validation rejects the marker and the model retries.
        block.input = { __invalid_json__: raw.slice(0, 200) };
      }
  return message;
}

function toAgentResponse(
  message: Anthropic.Message | Anthropic.Beta.BetaMessage,
  keepReplay: boolean,
): AgentResponse {
  const cacheRead = message.usage.cache_read_input_tokens ?? 0;
  const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
  const usage = {
    inputTokens: message.usage.input_tokens + cacheRead + cacheWrite,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
  // Gateways get the normalized form back: a proxy may not round-trip thinking signatures.
  const replay =
    keepReplay && message.content.every((b) => REPLAYABLE.has(b.type))
      ? { format: ANTHROPIC_REPLAY, content: message.content as unknown[] }
      : undefined;
  const meta = { providerRequestId: message.id, usage, replay };
  if (message.stop_reason === "refusal")
    return {
      type: "error",
      message: "The model declined this request (refusal).",
      retryable: false,
      ...meta,
    };
  if (message.stop_reason === "max_tokens" && !message.content.some((b) => b.type === "tool_use"))
    return {
      type: "error",
      message: "The model response was cut off by the output token limit.",
      retryable: true,
      ...meta,
    };
  const text = message.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  const calls: ToolCall[] = message.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, arguments: b.input }));
  // A tool_use block cut off by max_tokens may carry a truncated input; the registry's Zod validation rejects it.
  return fromToolCalls(text, calls, meta);
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.APIUserAbortError)
    return new ProviderError("request cancelled", "cancelled", false);
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError)
    return new ProviderError(`authentication failed: ${error.message}`, "auth", false, error.status);
  if (error instanceof Anthropic.RateLimitError)
    return new ProviderError(`rate limited: ${error.message}`, "rate_limit", true, error.status);
  if (
    error instanceof Anthropic.BadRequestError ||
    error instanceof Anthropic.NotFoundError ||
    error instanceof Anthropic.UnprocessableEntityError
  )
    return new ProviderError(`request rejected: ${error.message}`, "bad_request", false, error.status);
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new ProviderError("request timed out", "timeout", true);
  if (error instanceof Anthropic.APIConnectionError)
    return new ProviderError(`network error: ${error.message}`, "network", true);
  if (error instanceof Anthropic.InternalServerError)
    return new ProviderError(`server error: ${error.message}`, "server", true, error.status);
  if (error instanceof Anthropic.APIError)
    return new ProviderError(error.message, "server", (error.status ?? 500) >= 500, error.status);
  return new ProviderError((error as Error)?.message ?? String(error), "invalid_response", false);
}
