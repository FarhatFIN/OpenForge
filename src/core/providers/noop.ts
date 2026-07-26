/**
 * NoopProvider: a real provider implementation used when OpenForge needs an
 * engine but must never talk to a model (e.g. `openforge audit`, `stats`,
 * `sessions`, `undo`).
 *
 * The CLI used to inline an ad-hoc object literal with `id: "none"` for this;
 * that stub silently returned an empty completion and was easy to mistake for a
 * configured provider. This is the shared, explicit replacement.
 */
import {
	ProviderError,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
} from "../types.js"

export class NoopProvider implements Provider {
	readonly id = "none"
	readonly model = "none"

	/** Number of completion attempts, useful in tests. */
	attempts = 0

	constructor(private readonly strict = false) {}

	async complete(_request: CompletionRequest): Promise<CompletionResponse> {
		this.attempts += 1
		if (this.strict)
			throw new ProviderError(
				"No model provider is configured for this command; it is read-only.",
			)
		return { content: "", toolCalls: [], finishReason: "stop" }
	}
}
