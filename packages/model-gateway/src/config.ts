import type { ModelCapabilities } from "@sqa/shared";
import { z } from "zod";

export const PROVIDER_TYPES = [
  "mock",
  "anthropic",
  "anthropic_compatible",
  "openai_responses",
  "openai_compatible",
] as const;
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
 * Providers the user can add. They are plain configurations, not separate code paths. The mock provider is not
 * offered: it exists for tests and is only available when the app runs with `SQA_ENABLE_MOCK=1`.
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
    note: "Anthropic Messages API",
  },
  {
    label: "OpenAI",
    type: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6.2-astra",
    note: "OpenAI Responses API",
  },
  {
    label: "OpenRouter",
    type: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-opus-5.5",
    note: "Many models through one key",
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
    fileInput: true,
    streaming: true,
    parallelToolCalls: true,
    promptCaching: true,
    maxContextTokens: 1_000_000,
  },
  anthropic_compatible: {
    toolCalling: true,
    structuredOutput: false,
    vision: true,
    imageInput: true,
    fileInput: false,
    streaming: true,
    parallelToolCalls: true,
    promptCaching: false,
    maxContextTokens: 200_000,
  },
  openai_responses: {
    toolCalling: true,
    structuredOutput: true,
    vision: true,
    imageInput: true,
    fileInput: true,
    streaming: true,
    parallelToolCalls: true,
    promptCaching: true,
    maxContextTokens: 400_000,
  },
  openai_compatible: {
    toolCalling: true,
    structuredOutput: false,
    vision: false,
    imageInput: false,
    fileInput: false,
    streaming: true,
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
