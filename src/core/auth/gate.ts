/**
 * Provider gate: which AI providers are available in each auth state.
 *
 * - Guest / signed out: local models only (Ollama) — nothing leaves the machine.
 * - Signed in:          all providers (OpenAI, Anthropic, Gemini, Ollama).
 */
import type { ProviderId } from "../config.js"
import { ProviderError } from "../types.js"
import type { AuthState } from "./service.js"

export const ALL_PROVIDERS: ProviderId[] = ["openai", "anthropic", "gemini", "ollama"]
export const GUEST_PROVIDERS: ProviderId[] = ["ollama"]

export function allowedProviders(state: AuthState): ProviderId[] {
	return state.status === "signed_in" ? ALL_PROVIDERS : GUEST_PROVIDERS
}

export function isProviderAllowed(state: AuthState, provider: ProviderId): boolean {
	return allowedProviders(state).includes(provider)
}

export function assertProviderAllowed(state: AuthState, provider: ProviderId): void {
	if (!isProviderAllowed(state, provider)) {
		throw new ProviderError(
			`Provider "${provider}" requires an account. Guest mode is limited to local models (Ollama). Sign in to use all providers.`,
		)
	}
}
