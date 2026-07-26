/**
 * Anthropic Messages API provider.
 */
import { postJson, type HttpOptions } from "./http.js"
import {
	type ChatMessage,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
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

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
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
