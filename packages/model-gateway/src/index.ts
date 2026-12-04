import type { ModelProvider } from "@sqa/shared";
import { AnthropicProvider } from "./anthropic";
import type { ProviderConfig } from "./config";
import { MockProvider } from "./mock";
import { OpenAICompatibleProvider, OpenAIResponsesProvider } from "./openai";

export * from "./anthropic";
export * from "./config";
export * from "./mock";
export * from "./models";
export * from "./normalize";
export * from "./openai";
export * from "./prompt";
export * from "./transcribe";

/** Builds a provider from configuration. The API key is resolved by the caller from the credential store. */
export function createProvider(config: ProviderConfig, apiKey: string | undefined): ModelProvider {
  switch (config.type) {
    case "mock":
      return new MockProvider(config.id);
    case "anthropic":
    case "anthropic_compatible":
      return new AnthropicProvider(config, apiKey);
    case "openai_responses":
      return new OpenAIResponsesProvider(config, apiKey);
    case "openai_compatible":
      return new OpenAICompatibleProvider(config, apiKey);
  }
}
