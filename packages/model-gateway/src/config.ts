import type { ModelCapabilities } from "@sqa/shared";
import { z } from "zod";

export const PROVIDER_TYPES = ["mock", "anthropic", "openai", "openrouter", "omniroute"] as const;
export const ProviderType = z.enum(PROVIDER_TYPES);
export type ProviderType = z.infer<typeof ProviderType>;

export const ProviderConfig = z.object({
  id: z.string(),
  displayName: z.string().min(1).max(100),
  type: ProviderType,
  baseUrl: z.string().url().nullable().optional(),
  model: z.string().min(1).max(200),
  /** Key name in the credential store. Never the key itself. */
  apiKeyRef: z.string().nullable().optional(),
  customHeaders: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(900_000).default(120_000),
  maxRetries: z.number().int().min(0).max(5).default(2),
  capabilityOverrides: z.record(z.string(), z.unknown()).default({}),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

/**
 * Providers the user can add. Every one runs through LangChain (`LangChainProvider`); the UI names only the provider.
 * The mock provider is not offered: it exists for tests and is only available when the app runs with `SQA_ENABLE_MOCK=1`.
 */
export const PROVIDER_PRESETS: {
  label: string;
  type: ProviderType;
  baseUrl: string | null;
  model: string;
  note: string;
}[] = [
  {
    label: "Anthropic",
    type: "anthropic",
    baseUrl: null,
    model: "claude-opus-5-5",
    note: "Claude models, or an Anthropic-compatible gateway",
  },
  {
    label: "OpenAI",
    type: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6.2-astra",
    note: "GPT models through the Responses API",
  },
  {
    label: "OpenRouter",
    type: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-opus-5.5",
    note: "Many models through one key",
  },
  {
    label: "OmniRoute",
    type: "omniroute",
    baseUrl: "http://localhost:20128/v1",
    // OmniRoute's own routing picks the model; the user can name one instead.
    model: "auto",
    note: "Your OmniRoute gateway (OpenAI-compatible)",
  },
];

export const DEFAULT_CAPABILITIES: Record<ProviderType, ModelCapabilities> = {
  mock: {
    toolCalling: true,
    structuredOutput: true,
    vision: false,
    imageInput: false,
    fileInput: false,
    streaming: false,
    parallelToolCalls: true,
    promptCaching: false,
    maxContextTokens: 1_000_000,
  },
  anthropic: {
    toolCalling: true,
    structuredOutput: true,
    vision: true,
    imageInput: true,
    fileInput: false,
    streaming: false,
    parallelToolCalls: true,
    promptCaching: true,
    maxContextTokens: 1_000_000,
  },
  openai: {
    toolCalling: true,
    structuredOutput: true,
    vision: true,
    imageInput: true,
    fileInput: false,
    streaming: false,
    parallelToolCalls: true,
    promptCaching: true,
    maxContextTokens: 400_000,
  },
  openrouter: {
    toolCalling: true,
    structuredOutput: false,
    vision: false,
    imageInput: false,
    fileInput: false,
    streaming: false,
    parallelToolCalls: true,
    promptCaching: false,
    maxContextTokens: 128_000,
  },
  omniroute: {
    toolCalling: true,
    structuredOutput: false,
    vision: false,
    imageInput: false,
    fileInput: false,
    streaming: false,
    parallelToolCalls: true,
    promptCaching: false,
    maxContextTokens: 128_000,
  },
};

export function capabilitiesFor(config: ProviderConfig): ModelCapabilities {
  return {
    ...DEFAULT_CAPABILITIES[config.type],
    ...(config.capabilityOverrides as Partial<ModelCapabilities>),
  };
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "auth"
      | "rate_limit"
      | "timeout"
      | "network"
      | "bad_request"
      | "server"
      | "refusal"
      | "invalid_response"
      | "cancelled",
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}
