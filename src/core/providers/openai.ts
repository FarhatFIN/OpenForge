/**
 * OpenAI Chat Completions provider (also works with any OpenAI-compatible
 * endpoint via a custom baseUrl).
 */
import { postJson, type HttpOptions } from "./http.js"
import {
	ProviderError,
	type ChatMessage,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
	type ToolCall,
} from "../types.js"

interface OpenAIToolCall {
	id: string
	type: "function"
	function: { name: string; arguments: string }
}

function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
	return messages.map((m) => {
		if (m.role === "tool") {
			return { role: "tool", tool_call_id: m.toolCallId, content: m.content }
		}
		if (m.role === "assistant" && m.toolCalls?.length) {
			return {
				role: "assistant",
				content: m.content || null,
				tool_calls: m.toolCalls.map(
					(c): OpenAIToolCall => ({
						id: c.id,
						type: "function",
						function: { name: c.name, arguments: JSON.stringify(c.arguments) },
					}),
				),
			}
		}
		return { role: m.role, content: m.content }
	})
}

export function parseToolArguments(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw || "{}")
		return typeof parsed === "object" && parsed !== null
			? (parsed as Record<string, unknown>)
			: {}
	} catch {
		return { _raw: raw }
	}
}

export class OpenAIProvider implements Provider {
	readonly id = "openai"

	constructor(
		private readonly apiKey: string,
		readonly model: string,
		private readonly baseUrl = "https://api.openai.com/v1",
		private readonly http: HttpOptions = {},
	) {}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		const body: Record<string, unknown> = {
			model: this.model,
			messages: toOpenAIMessages(request.messages),
			temperature: request.temperature ?? 0.2,
		}
		if (request.maxTokens) body.max_tokens = request.maxTokens
		if (request.tools.length) {
			body.tools = request.tools.map((t) => ({
				type: "function",
				function: {
					name: t.name,
					description: t.description,
					parameters: t.parameters,
				},
			}))
		}

		const data = await postJson<{
			choices: Array<{
				message: { content: string | null; tool_calls?: OpenAIToolCall[] }
				finish_reason: string
			}>
			usage?: { prompt_tokens: number; completion_tokens: number }
		}>(
			"OpenAI",
			`${this.baseUrl}/chat/completions`,
			{ authorization: `Bearer ${this.apiKey}` },
			body,
			{ ...this.http, ...(request.signal ? { signal: request.signal } : {}) },
		)
		const choice = data.choices?.[0]
		if (!choice) throw new ProviderError("OpenAI returned no choices.")
		const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).map((c) => ({
			id: c.id,
			name: c.function.name,
			arguments: parseToolArguments(c.function.arguments),
		}))
		return {
			content: choice.message.content ?? "",
			toolCalls,
			finishReason:
				toolCalls.length > 0
					? "tool_calls"
					: choice.finish_reason === "length"
						? "length"
						: "stop",
			usage: data.usage
				? {
						inputTokens: data.usage.prompt_tokens,
						outputTokens: data.usage.completion_tokens,
					}
				: undefined,
		}
	}
}
