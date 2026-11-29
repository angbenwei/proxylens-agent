import { createAnthropicLlm } from "./anthropic.js";
import { createMockLlm } from "./mock.js";
import { createOpenAiLlm } from "./openai.js";
import type { Llm } from "./types.js";

export type LlmConfig = {
  provider?: "mock" | "anthropic" | "openai-compatible";
  anthropicApiKey?: string;
  anthropicModel?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  extraBody?: Record<string, unknown>;
  fetch?: typeof fetch;
  mockDelayMs?: number;
};

export function createLlm(config: LlmConfig = {}): Llm {
  const provider = config.provider ?? "mock";
  if (provider === "mock") return createMockLlm(config.mockDelayMs ?? 300);
  if (provider === "anthropic") {
    if (!config.anthropicApiKey) throw new Error("ANTHROPIC_API_KEY is required for LLM_PROVIDER=anthropic");
    return createAnthropicLlm({
      apiKey: config.anthropicApiKey,
      model: config.anthropicModel,
      fetch: config.fetch
    });
  }
  if (!config.baseUrl) throw new Error("LLM_BASE_URL is required for LLM_PROVIDER=openai-compatible");
  if (!config.apiKey) throw new Error("LLM_API_KEY is required for LLM_PROVIDER=openai-compatible");
  if (!config.model) throw new Error("LLM_MODEL is required for LLM_PROVIDER=openai-compatible");
  return createOpenAiLlm({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    extraBody: config.extraBody,
    fetch: config.fetch
  });
}
