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
import { fromToolCalls, parseArguments } from "./normalize";
import { attachmentText, renderContext } from "./prompt";

type Json = Record<string, unknown>;

/** Shared HTTP plumbing: timeouts, retries with backoff for retryable statuses, typed errors. */
async function postJson(
  config: ProviderConfig,
  apiKey: string | undefined,
  path: string,
  body: Json,
  signal?: AbortSignal,
): Promise<{ json: Json; requestId?: string }> {
  const base = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  let attempt = 0;
  for (;;) {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...config.customHeaders,
        },
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new ProviderError("request cancelled", "cancelled", false);
      const timedOut = timeout.aborted;
      const err = new ProviderError(
        timedOut ? "request timed out" : `network error: ${(error as Error).message}`,
        timedOut ? "timeout" : "network",
        true,
      );
      if (attempt++ < config.maxRetries) {
        await backoff(attempt);
        continue;
      }
      throw err;
    }
    const requestId = res.headers.get("x-request-id") ?? undefined;
    if (res.ok) return { json: (await res.json()) as Json, requestId };
    const text = (await res.text()).slice(0, 500);
    const retryable = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
    if (retryable && attempt++ < config.maxRetries) {
      await backoff(attempt, res.headers.get("retry-after"));
      continue;
    }
    const kind =
      res.status === 401 || res.status === 403
        ? "auth"
        : res.status === 429
          ? "rate_limit"
          : res.status >= 500
            ? "server"
            : "bad_request";
    throw new ProviderError(`HTTP ${res.status}: ${text}`, kind, retryable, res.status);
  }
}

function backoff(attempt: number, retryAfter?: string | null) {
  const s = Number(retryAfter);
  const ms = Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 30_000) : Math.min(500 * 2 ** attempt, 8_000);
  return new Promise((r) => setTimeout(r, ms));
}

abstract class OpenAIBase implements ModelProvider {
  readonly id: string;
  private readonly inflight = new Map<string, AbortController>();
  constructor(
    protected readonly config: ProviderConfig,
    protected readonly apiKey: string | undefined,
  ) {
    this.id = config.id;
  }
  async getCapabilities(): Promise<ModelCapabilities> {
    return capabilitiesFor(this.config);
  }
  protected abstract call(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse>;
  abstract testConnection(): Promise<ConnectionTestResult>;
  async createResponse(request: AgentRequest) {
    return this.run(request);
  }
  async continueResponse(request: AgentContinuation) {
    return this.run(request);
  }
  async cancel(requestId: string) {
    this.inflight.get(requestId)?.abort();
  }
  private async run(request: AgentRequest) {
    const controller = new AbortController();
    request.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    this.inflight.set(request.requestId, controller);
    try {
      return await this.call(request, controller.signal);
    } finally {
      this.inflight.delete(request.requestId);
    }
  }
}

/** OpenAI Responses API (`POST /responses`), stateless: the full transcript is sent each turn. */
export class OpenAIResponsesProvider extends OpenAIBase {
  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    try {
      const { json } = await postJson(this.config, this.apiKey, "/responses", {
        model: this.config.model,
        input: "Reply with the single word: ok",
        max_output_tokens: 16,
      });
      return { ok: true, latencyMs: Date.now() - started, model: String(json.model ?? this.config.model) };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, error: (error as Error).message };
    }
  }

  protected async call(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse> {
    const input: Json[] = [];
    for (const m of request.messages) {
      if (m.role === "user")
        input.push({
          role: "user",
          content: m.attachments?.length
            ? [
                ...m.attachments.map((a) =>
                  a.kind === "image"
                    ? { type: "input_image", image_url: `data:${a.mediaType};base64,${a.data}` }
                    : { type: "input_text", text: attachmentText(a) },
                ),
                { type: "input_text", text: m.content },
              ]
            : m.content,
        });
      else if (m.role === "assistant") {
        if (m.text) input.push({ role: "assistant", content: m.text });
        for (const c of m.toolCalls ?? [])
          input.push({
            type: "function_call",
            call_id: c.id,
            name: c.name,
            arguments: JSON.stringify(c.arguments ?? {}),
          });
      } else
        for (const r of m.results)
          input.push({
            type: "function_call_output",
            call_id: r.callId,
            output: JSON.stringify(r.ok ? r.output : { error: r.error }),
          });
    }
    input.push({ role: "user", content: `<run_state>\n${renderContext(request.context)}\n</run_state>` });
    const { json, requestId } = await postJson(
      this.config,
      this.apiKey,
      "/responses",
      {
        model: this.config.model,
        instructions: request.system,
        input,
        tools: request.tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
          strict: false,
        })),
        tool_choice: "auto",
        max_output_tokens: request.maxOutputTokens,
        store: false,
      },
      signal,
    );
    const output = (json.output ?? []) as Json[];
    const calls: ToolCall[] = output
      .filter((o) => o.type === "function_call")
      .map((o) => ({
        id: String(o.call_id ?? o.id),
        name: String(o.name),
        arguments: parseArguments(o.arguments as string),
      }));
    const text = output
      .filter((o) => o.type === "message")
      .flatMap((o) => (o.content as Json[]) ?? [])
      .filter((c) => c.type === "output_text")
      .map((c) => String(c.text))
      .join("\n")
      .trim();
    const usage = json.usage as { input_tokens?: number; output_tokens?: number } | undefined;
    if (json.status === "incomplete" && calls.length === 0)
      return {
        type: "error",
        message: `response incomplete: ${JSON.stringify(json.incomplete_details ?? {})}`,
        retryable: true,
        providerRequestId: requestId,
      };
    return fromToolCalls(text, calls, {
      providerRequestId: requestId ?? String(json.id ?? ""),
      usage: { inputTokens: usage?.input_tokens ?? 0, outputTokens: usage?.output_tokens ?? 0 },
    });
  }
}

/** OpenAI-compatible Chat Completions (`POST /chat/completions`): OpenRouter, OmniRoute, vLLM, LM Studio… */
export class OpenAICompatibleProvider extends OpenAIBase {
  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    try {
      const { json } = await postJson(this.config, this.apiKey, "/chat/completions", {
        model: this.config.model,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
        max_tokens: 16,
      });
      return { ok: true, latencyMs: Date.now() - started, model: String(json.model ?? this.config.model) };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, error: (error as Error).message };
    }
  }

  protected async call(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse> {
    const messages: Json[] = [
      { role: "system", content: request.system },
      ...toChatMessages(request.messages),
    ];
    messages.push({ role: "user", content: `<run_state>\n${renderContext(request.context)}\n</run_state>` });
    const { json, requestId } = await postJson(
      this.config,
      this.apiKey,
      "/chat/completions",
      {
        model: this.config.model,
        messages,
        tools: request.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        })),
        tool_choice: "auto",
        max_tokens: request.maxOutputTokens,
      },
      signal,
    );
    const choice = ((json.choices as Json[]) ?? [])[0];
    if (!choice) throw new ProviderError("response had no choices", "invalid_response", true);
    const msg = (choice.message ?? {}) as {
      content?: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
    const calls: ToolCall[] = (msg.tool_calls ?? []).map((c) => ({
      id: c.id,
      name: c.function.name,
      arguments: parseArguments(c.function.arguments),
    }));
    const usage = json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    if (choice.finish_reason === "length" && calls.length === 0)
      return {
        type: "error",
        message: "response cut off by the output token limit",
        retryable: true,
        providerRequestId: requestId,
      };
    return fromToolCalls((msg.content ?? "").trim(), calls, {
      providerRequestId: requestId ?? String(json.id ?? ""),
      usage: { inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 },
    });
  }
}

function toChatMessages(history: AgentMessage[]): Json[] {
  const out: Json[] = [];
  for (const m of history) {
    if (m.role === "user")
      out.push({
        role: "user",
        content: m.attachments?.length
          ? [
              ...m.attachments.map((a) =>
                a.kind === "image"
                  ? { type: "image_url", image_url: { url: `data:${a.mediaType};base64,${a.data}` } }
                  : { type: "text", text: attachmentText(a) },
              ),
              { type: "text", text: m.content },
            ]
          : m.content,
      });
    else if (m.role === "assistant")
      out.push({
        role: "assistant",
        content: m.text ?? null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
              })),
            }
          : {}),
      });
    else
      for (const r of m.results)
        out.push({
          role: "tool",
          tool_call_id: r.callId,
          content: JSON.stringify(r.ok ? r.output : { error: r.error }),
        });
  }
  return out;
}
