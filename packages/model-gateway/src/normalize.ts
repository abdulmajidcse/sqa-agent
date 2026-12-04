import type { AgentResponse, ToolCall } from "@sqa/shared";

/** Turns the model's tool calls into a normalized response. Text-only turns become assistant messages. */
export function fromToolCalls(
  text: string,
  calls: ToolCall[],
  meta: { providerRequestId?: string; usage?: { inputTokens: number; outputTokens: number } },
): AgentResponse {
  if (calls.length > 0)
    return { type: "tool_calls", text: text || undefined, calls: calls.slice(0, 20), ...meta };
  return { type: "assistant_message", text: text || "(no output)", ...meta };
}

/** Parses tool-call argument JSON. Malformed JSON becomes an error marker the tool registry will reject. */
export function parseArguments(raw: string | undefined | null): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { __invalid_json__: raw.slice(0, 200) };
  }
}
