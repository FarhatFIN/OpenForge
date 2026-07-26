/**
 * Anthropic Messages API provider.
 */
import { postJson, postSse, type HttpOptions } from "./http.js"
import { ProviderError } from "../types.js"
import {
	type ChatMessage,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
	type StreamCallbacks,
	type ToolCall,
} from "../types.js"

type AnthropicBlock =
	| { type: "text"; text: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	| { type: "tool_result"; tool_use_id: string; content: string }

interface AnthropicMessage {
	role: "user" | "assistant"
	content: AnthropicBlock[]
}

/**
 * Convert our neutral message log to Anthropic's format:
 * system goes into a dedicated field, tool results become user
 * messages with tool_result blocks (consecutive results are merged).
 */
function toAnthropic(messages: ChatMessage[]): {
	system: string
	messages: AnthropicMessage[]
} {
	let system = ""
	const output: AnthropicMessage[] = []
	for (const message of messages) {
		if (message.role === "system") {
			system += (system ? "\n\n" : "") + message.content
			continue
		}
		if (message.role === "tool") {
			const block: AnthropicBlock = {
				type: "tool_result",
				tool_use_id: message.toolCallId ?? "",
				content: message.content,
			}
			const last = output[output.length - 1]
			if (last?.role === "user" && last.content[0]?.type === "tool_result") {
				last.content.push(block)
			} else {
				output.push({ role: "user", content: [block] })
			}
			continue
		}
		if (message.role === "assistant") {
			const blocks: AnthropicBlock[] = []
			if (message.content) blocks.push({ type: "text", text: message.content })
			for (const call of message.toolCalls ?? []) {
				blocks.push({
					type: "tool_use",
					id: call.id,
					name: call.name,
					input: call.arguments,
				})
			}
			if (blocks.length) output.push({ role: "assistant", content: blocks })
			continue
		}
		output.push({ role: "user", content: [{ type: "text", text: message.content }] })
	}
	return { system, messages: output }
}

export class AnthropicProvider implements Provider {
	readonly id = "anthropic"

	constructor(
		private readonly apiKey: string,
		readonly model: string,
		private readonly baseUrl = "https://api.anthropic.com",
		private readonly http: HttpOptions = {},
	) {}

	/** Request body shared by the buffered and the streaming path. */
	private buildBody(request: CompletionRequest): Record<string, unknown> {
		const { system, messages } = toAnthropic(request.messages)
		const body: Record<string, unknown> = {
			model: this.model,
			max_tokens: request.maxTokens ?? 8192,
			temperature: request.temperature ?? 0.2,
			messages,
		}
		// The API rejects an empty system field, so only send it when set.
		if (system) body.system = system
		if (request.tools.length) {
			body.tools = request.tools.map((t) => ({
				name: t.name,
				description: t.description,
				input_schema: t.parameters,
			}))
		}
		return body
	}

	/**
	 * Token-by-token variant. Anthropic delivers tool arguments as a sequence of
	 * `input_json_delta` fragments, so each tool call's JSON is accumulated as a
	 * string and parsed once the block closes.
	 */
	async stream(
		request: CompletionRequest,
		callbacks: StreamCallbacks,
	): Promise<CompletionResponse> {
		const body = { ...this.buildBody(request), stream: true }
		let content = ""
		let stopReason = ""
		let inputTokens = 0
		let outputTokens = 0
		const toolCalls: ToolCall[] = []
		/** Partial tool_use blocks, keyed by content-block index. */
		const partial = new Map<number, { id: string; name: string; json: string }>()

		await postSse(
			"Anthropic",
			`${this.baseUrl}/v1/messages`,
			{ "x-api-key": this.apiKey, "anthropic-version": "2023-06-01" },
			body,
			(data) => {
				let event: Record<string, any>
				try {
					event = JSON.parse(data)
				} catch {
					return
				}
				switch (event.type) {
					case "message_start":
						inputTokens = event.message?.usage?.input_tokens ?? 0
						outputTokens = event.message?.usage?.output_tokens ?? 0
						break
					case "content_block_start":
						if (event.content_block?.type === "tool_use") {
							partial.set(event.index, {
								id: event.content_block.id ?? "",
								name: event.content_block.name ?? "",
								json: "",
							})
							callbacks.onToolCallStart?.(event.content_block.name ?? "")
						}
						break
					case "content_block_delta": {
						const delta = event.delta ?? {}
						if (delta.type === "text_delta" && delta.text) {
							content += delta.text
							callbacks.onText?.(delta.text)
						} else if (delta.type === "input_json_delta") {
							const block = partial.get(event.index)
							if (block) block.json += delta.partial_json ?? ""
						}
						break
					}
					case "content_block_stop": {
						const block = partial.get(event.index)
						if (!block) break
						partial.delete(event.index)
						let args: Record<string, unknown> = {}
						if (block.json.trim()) {
							try {
								args = JSON.parse(block.json) as Record<string, unknown>
							} catch {
								// Malformed arguments must not kill the run: the tool layer
								// reports the problem back to the model, which can retry.
								args = { __malformed_arguments: block.json.slice(0, 500) }
							}
						}
						toolCalls.push({ id: block.id, name: block.name, arguments: args })
						break
					}
					case "message_delta":
						if (event.delta?.stop_reason) stopReason = event.delta.stop_reason
						if (event.usage?.output_tokens !== undefined)
							outputTokens = event.usage.output_tokens
						break
					case "error":
						throw new ProviderError(
							`Anthropic stream error: ${event.error?.message ?? "unknown"}`,
						)
				}
			},
			{ ...this.http, ...(request.signal ? { signal: request.signal } : {}) },
		)

		return {
			content,
			toolCalls,
			finishReason:
				toolCalls.length > 0 ? "tool_calls" : stopReason === "max_tokens" ? "length" : "stop",
			usage: { inputTokens, outputTokens },
		}
	}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		const body = this.buildBody(request)

		const data = await postJson<{
			content: Array<
				| { type: "text"; text: string }
				| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
			>
			stop_reason: string
			usage?: { input_tokens: number; output_tokens: number }
		}>(
			"Anthropic",
			`${this.baseUrl}/v1/messages`,
			{
				"x-api-key": this.apiKey,
				"anthropic-version": "2023-06-01",
			},
			body,
			{ ...this.http, ...(request.signal ? { signal: request.signal } : {}) },
		)
		let content = ""
		const toolCalls: ToolCall[] = []
		for (const block of data.content ?? []) {
			if (block.type === "text") content += block.text
			else if (block.type === "tool_use")
				toolCalls.push({ id: block.id, name: block.name, arguments: block.input ?? {} })
		}
		return {
			content,
			toolCalls,
			finishReason:
				toolCalls.length > 0
					? "tool_calls"
					: data.stop_reason === "max_tokens"
						? "length"
						: "stop",
			usage: data.usage
				? {
						inputTokens: data.usage.input_tokens,
						outputTokens: data.usage.output_tokens,
					}
				: undefined,
		}
	}
}
