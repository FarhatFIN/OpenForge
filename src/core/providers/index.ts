/**
 * Provider factory: builds the right Provider from user configuration.
 */
import type { OpenForgeConfig } from "../config.js"
import { DEFAULT_MODELS } from "../config.js"
import { ProviderError, type Provider } from "../types.js"
import { AnthropicProvider } from "./anthropic.js"
import { GeminiProvider } from "./gemini.js"
import { OllamaProvider } from "./ollama.js"
import { OpenAIProvider } from "./openai.js"

export function createProvider(config: OpenForgeConfig): Provider {
	const model = config.model || DEFAULT_MODELS[config.provider]
	switch (config.provider) {
		case "openai": {
			const key = config.apiKeys.openai
			if (!key)
				throw new ProviderError(
					"No OpenAI API key. Set it in Settings, ~/.openforge/config.json, or OPENAI_API_KEY.",
				)
			return new OpenAIProvider(key, model)
		}
		case "anthropic": {
			const key = config.apiKeys.anthropic
			if (!key)
				throw new ProviderError(
					"No Anthropic API key. Set it in Settings, ~/.openforge/config.json, or ANTHROPIC_API_KEY.",
				)
			return new AnthropicProvider(key, model)
		}
		case "gemini": {
			const key = config.apiKeys.gemini
			if (!key)
				throw new ProviderError(
					"No Gemini API key. Set it in Settings, ~/.openforge/config.json, or GEMINI_API_KEY.",
				)
			return new GeminiProvider(key, model)
		}
		case "ollama":
			return new OllamaProvider(model, config.ollamaBaseUrl)
		default:
			throw new ProviderError(`Unknown provider: ${String(config.provider)}`)
	}
}

export { OpenAIProvider } from "./openai.js"
export { AnthropicProvider } from "./anthropic.js"
export { GeminiProvider } from "./gemini.js"
export { OllamaProvider } from "./ollama.js"
export { MockProvider } from "./mock.js"
export { NoopProvider } from "./noop.js"
