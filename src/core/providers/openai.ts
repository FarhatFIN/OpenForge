/**
 * OpenAI Chat Completions provider (also works with any OpenAI-compatible
 * endpoint via a custom baseUrl).
 */
import { postJson, postSse, type HttpOptions } from "./http.js"
import {
	ProviderError,
	type ChatMessage,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
	type StreamCallbacks,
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

	/** Request body shared by the buffered and the streaming path. */
	private buildBody(request: CompletionRequest): Record<string, unknown> {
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
		return body
	}

	/**
	 * Token-by-token variant. Tool calls arrive as fragments indexed by position;
	 * the name comes in the first fragment and the arguments accumulate as a
	 * partial JSON string across the rest.
	 */
	async stream(
		request: CompletionRequest,
		callbacks: StreamCallbacks,
	): Promise<CompletionResponse> {
		const body = {
			...this.buildBody(request),
			stream: true,
			// Without this the final chunk carries no token counts and the run
			// would be billed as if it were free.
			stream_options: { include_usage: true },
		}
		let content = ""
		let finishReason = ""
		let usage: { inputTokens: number; outputTokens: number } | undefined
		const partial = new Map<number, { id: string; name: string; args: string }>()

		await postSse(
			"OpenAI",
			`${this.baseUrl}/chat/completions`,
			{ authorization: `Bearer ${this.apiKey}` },
			body,
			(data) => {
				let event: Record<string, any>
				try {
					event = JSON.parse(data)
				} catch {
					return
				}
				if (event.usage)
					usage = {
						inputTokens: event.usage.prompt_tokens ?? 0,
						outputTokens: event.usage.completion_tokens ?? 0,
					}
				const choice = event.choices?.[0]
				if (!choice) return
				if (choice.finish_reason) finishReason = choice.finish_reason
				const delta = choice.delta ?? {}
				if (typeof delta.content === "string" && delta.content) {
					content += delta.content
					callbacks.onText?.(delta.content)
				}
				for (const fragment of delta.tool_calls ?? []) {
					const index = fragment.index ?? 0
					const existing = partial.get(index)
					if (!existing) {
						const name = fragment.function?.name ?? ""
						partial.set(index, {
							id: fragment.id ?? `call_${index}`,
							name,
							args: fragment.function?.arguments ?? "",
						})
						if (name) callbacks.onToolCallStart?.(name)
						continue
					}
					if (fragment.id) existing.id = fragment.id
					if (fragment.function?.name) existing.name += fragment.function.name
					if (fragment.function?.arguments) existing.args += fragment.function.arguments
				}
			},
			{ ...this.http, ...(request.signal ? { signal: request.signal } : {}) },
		)

		const toolCalls: ToolCall[] = [...partial.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, call]) => ({
				id: call.id,
				name: call.name,
				arguments: parseToolArguments(call.args),
			}))
		return {
			content,
			toolCalls,
			finishReason:
				toolCalls.length > 0 ? "tool_calls" : finishReason === "length" ? "length" : "stop",
			usage,
		}
	}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		const body = this.buildBody(request)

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
