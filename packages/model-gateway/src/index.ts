import type { ModelProvider } from "@sqa/shared";
import type { ProviderConfig } from "./config";
import { LangChainProvider } from "./langchain";
import { MockProvider } from "./mock";

export * from "./config";
export * from "./langchain";
export * from "./mock";
export * from "./models";
export * from "./normalize";
export * from "./prompt";
export * from "./transcribe";

/**
 * Builds a provider from configuration. Every real provider talks to its model through LangChain; the mock uses the
 * same protocol for tests. The API key is resolved by the caller from the credential store.
 */
export function createProvider(config: ProviderConfig, apiKey: string | undefined): ModelProvider {
  if (config.type === "mock") return new MockProvider(config.id);
  return new LangChainProvider(config, apiKey);
}
