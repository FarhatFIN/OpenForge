/**
 * MockProvider: a deterministic, scripted provider used by the test
 * suite (and useful for offline demos). It replays a fixed sequence of
 * completion responses.
 */
import {
	ProviderError,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
} from "../types.js"

export class MockProvider implements Provider {
	readonly id = "mock"
	readonly model = "mock-model"
	readonly requests: CompletionRequest[] = []
	private cursor = 0

	constructor(private readonly script: CompletionResponse[]) {}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		this.requests.push(request)
		const response = this.script[this.cursor]
		if (!response) {
			throw new ProviderError(
				`MockProvider script exhausted after ${this.cursor} calls.`,
			)
		}
		this.cursor += 1
		return response
	}
}
