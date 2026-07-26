import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_CONFIG } from "../src/core/config.js"
import { createProvider } from "../src/core/providers/index.js"
import { parseToolArguments } from "../src/core/providers/openai.js"
import { ProviderError } from "../src/core/types.js"

test("factory builds each provider from config", () => {
	const base = { ...DEFAULT_CONFIG, apiKeys: { openai: "k", anthropic: "k", gemini: "k" } }
	assert.equal(createProvider({ ...base, provider: "openai", model: "gpt-4o-mini" }).id, "openai")
	assert.equal(
		createProvider({ ...base, provider: "anthropic", model: "claude-3-5-sonnet-latest" }).id,
		"anthropic",
	)
	assert.equal(createProvider({ ...base, provider: "gemini", model: "gemini-2.0-flash" }).id, "gemini")
	assert.equal(createProvider({ ...base, provider: "ollama", model: "llama3" }).id, "ollama")
})

test("factory demands an API key for hosted providers", () => {
	assert.throws(
		() => createProvider({ ...DEFAULT_CONFIG, provider: "openai", apiKeys: {} }),
		ProviderError,
	)
	assert.throws(
		() => createProvider({ ...DEFAULT_CONFIG, provider: "anthropic", apiKeys: {} }),
		ProviderError,
	)
	// Ollama needs no key.
	assert.equal(
		createProvider({ ...DEFAULT_CONFIG, provider: "ollama", apiKeys: {} }).id,
		"ollama",
	)
})

test("malformed tool-call JSON degrades gracefully", () => {
	assert.deepEqual(parseToolArguments('{"path":"a.ts"}'), { path: "a.ts" })
	assert.deepEqual(parseToolArguments(""), {})
	assert.deepEqual(parseToolArguments("not-json"), { _raw: "not-json" })
})
