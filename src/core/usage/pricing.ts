/**
 * Token accounting & cost estimation.
 *
 * Providers report token usage per completion; OpenForge aggregates it
 * per session and turns it into an approximate price using a built-in
 * price list (USD per 1M tokens). Prices change over time, so the table
 * is only an estimate and can be overridden from config.
 */

export interface TokenUsage {
	inputTokens: number
	outputTokens: number
}

export interface UsageTotals extends TokenUsage {
	requests: number
	/** Estimated cost in USD; 0 for local models. */
	costUsd: number
}

export interface ModelPrice {
	/** USD per 1M input tokens. */
	input: number
	/** USD per 1M output tokens. */
	output: number
}

/** Prefix-matched price list (longest matching prefix wins). */
export const MODEL_PRICES: Record<string, ModelPrice> = {
	"gpt-4o-mini": { input: 0.15, output: 0.6 },
	"gpt-4o": { input: 2.5, output: 10 },
	"gpt-4.1-mini": { input: 0.4, output: 1.6 },
	"gpt-4.1": { input: 2, output: 8 },
	"o4-mini": { input: 1.1, output: 4.4 },
	"claude-3-5-haiku": { input: 0.8, output: 4 },
	"claude-3-5-sonnet": { input: 3, output: 15 },
	"claude-3-7-sonnet": { input: 3, output: 15 },
	"claude-sonnet-4": { input: 3, output: 15 },
	"claude-opus-4": { input: 15, output: 75 },
	"gemini-2.0-flash": { input: 0.1, output: 0.4 },
	"gemini-2.5-flash": { input: 0.3, output: 2.5 },
	"gemini-2.5-pro": { input: 1.25, output: 10 },
}

/** Local providers never cost money. */
const FREE_PROVIDERS = new Set(["ollama", "mock", "none"])

export function priceFor(
	provider: string,
	model: string,
	overrides: Record<string, ModelPrice> = {},
): ModelPrice | null {
	if (FREE_PROVIDERS.has(provider)) return null
	const table = { ...MODEL_PRICES, ...overrides }
	const key = Object.keys(table)
		.filter((k) => model.startsWith(k))
		.sort((a, b) => b.length - a.length)[0]
	return key ? table[key] : null
}

export function estimateCost(
	provider: string,
	model: string,
	usage: TokenUsage,
	overrides: Record<string, ModelPrice> = {},
): number {
	const price = priceFor(provider, model, overrides)
	if (!price) return 0
	return (
		(usage.inputTokens / 1_000_000) * price.input +
		(usage.outputTokens / 1_000_000) * price.output
	)
}

export function formatUsd(amount: number): string {
	if (amount === 0) return "$0.00"
	if (amount < 0.01) return `$${amount.toFixed(4)}`
	return `$${amount.toFixed(2)}`
}

/** Rough token estimate used for context-budget decisions (~4 chars/token). */
export function approximateTokens(text: string): number {
	return Math.ceil(text.length / 4)
}
