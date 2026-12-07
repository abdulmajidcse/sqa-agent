import type { ProviderType } from "./config";

export interface ModelOption {
  id: string;
  label: string;
}

export interface ModelListing {
  models: ModelOption[];
  /** "provider" when the endpoint answered; "suggested" when only the built-in list is shown. */
  source: "provider" | "suggested";
  /** Why the provider's own list could not be read, when it could not. */
  error?: string;
}

/** The Claude models Claude Code offers, in its menu's order (Opus is its default). */
const CLAUDE: ModelOption[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5 · Best for everyday, complex tasks (recommended)" },
  { id: "claude-fable-5-2", label: "Fable 5.2 · Most capable for your hardest and longest-running tasks" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5 · Efficient for routine tasks" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5 · Fastest for quick answers" },
];

/** OpenAI API model ids (checked against developers.openai.com/api/docs/models, 2026-12-03). */
const OPENAI: ModelOption[] = [
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
  { id: "gpt-6-astra", label: "GPT-6 Astra" },
  { id: "gpt-6-luna", label: "GPT-6 Luna" },
  { id: "gpt-5.5", label: "GPT-5.5" },
];

/** OpenRouter slugs (checked against openrouter.ai/api/v1/models, 2026-12-03). All support tool calling. */
const OPENROUTER: ModelOption[] = [
  { id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5" },
  { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5" },
  { id: "anthropic/claude-fable-5.2", label: "Claude Fable 5.2" },
  { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra" },
  { id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  { id: "x-ai/grok-4.7", label: "Grok 4.7" },
  { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
];

const MAX_MODELS = 1000;

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/** Shown when a provider can't list its models (no key yet, network error, gateway without a models endpoint). */
export function suggestedModels(type: ProviderType, baseUrl?: string | null): ModelOption[] {
  switch (type) {
    case "mock":
      return [{ id: "mock-sqa-1", label: "Deterministic mock" }];
    case "anthropic":
      return CLAUDE;
    case "openai":
      // An OpenAI-compatible gateway at another address gets no guesses.
      return !baseUrl || /(^|\.)openai\.com$/.test(hostOf(baseUrl)) ? OPENAI : [];
    case "openrouter":
      return OPENROUTER;
    case "omniroute":
      // The gateway routes whatever the user configured; its /models lists them. "auto" lets it choose.
      return [{ id: "auto", label: "Auto (gateway picks)" }];
  }
}

/**
 * Lists the models a provider offers, for the model picker. Anthropic providers get the fixed Claude list; OpenAI,
 * OpenRouter and OmniRoute use `GET /models`. Failures fall back to the suggested list, so the user can still pick or type a name.
 */
export async function listModels(
  type: ProviderType,
  baseUrl: string | null | undefined,
  apiKey: string | undefined,
  timeoutMs = 15_000,
): Promise<ModelListing> {
  const suggested = suggestedModels(type, baseUrl);
  // Anthropic providers offer the fixed Claude list: gateways speaking the Anthropic API list every model they route
  // (GPT, MiniMax, …), and the Models API also returns retired models.
  if (type === "mock" || type === "anthropic") return { models: suggested, source: "suggested" };
  try {
    const models = await openAiModels(
      baseUrl ??
        (type === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : type === "omniroute"
            ? "http://localhost:20128/v1"
            : null),
      apiKey,
      timeoutMs,
    );
    if (!models.length)
      return { models: suggested, source: "suggested", error: "the provider listed no models" };
    return { models, source: "provider" };
  } catch (error) {
    return { models: suggested, source: "suggested", error: (error as Error).message };
  }
}

async function openAiModels(
  baseUrl: string | null | undefined,
  apiKey: string | undefined,
  timeoutMs: number,
) {
  const base = (baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await fetch(`${base}/models`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`models endpoint returned ${res.status}`);
  const json = (await res.json()) as { data?: { id?: unknown }[] };
  const ids = (json.data ?? [])
    .map((m) => (typeof m.id === "string" ? m.id : null))
    .filter((id): id is string => !!id);
  return [...new Set(ids)]
    .slice(0, MAX_MODELS)
    .sort()
    .map((id) => ({ id, label: id }));
}
