/**
 * Ollama provider for local models (http://localhost:11434 by default).
 * Uses the OpenAI-like /api/chat endpoint with native tool calling.
 */
import { postJson, type HttpOptions } from "./http.js"
import {
	type ChatMessage,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
	type ToolCall,
} from "../types.js"

function toOllamaMessages(messages: ChatMessage[]): unknown[] {
	return messages.map((m) => {
		if (m.role === "tool") return { role: "tool", content: m.content }
		if (m.role === "assistant" && m.toolCalls?.length) {
			return {
				role: "assistant",
				content: m.content,
				tool_calls: m.toolCalls.map((c) => ({
					function: { name: c.name, arguments: c.arguments },
				})),
			}
		}
		return { role: m.role, content: m.content }
	})
}

/**
 * Some local models emit tool-call arguments as a JSON *string*
 * ("{\"path\":\"a.ts\"}") instead of an object. Normalize so the
 * executor always sees a record; unparseable input is surfaced as
 * {_raw} so the model gets actionable feedback instead of a crash.
 */
function normalizeToolArguments(raw: unknown): Record<string, unknown> {
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw || "{}")
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>
			}
			return { _raw: raw }
		} catch {
			return { _raw: raw }
		}
	}
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		return raw as Record<string, unknown>
	}
	return {}
}

export class OllamaProvider implements Provider {
	readonly id = "ollama"
	private callCounter = 0

	constructor(
		readonly model: string,
		private readonly baseUrl = "http://localhost:11434",
		private readonly http: HttpOptions = {},
	) {}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		const body: Record<string, unknown> = {
			model: this.model,
			messages: toOllamaMessages(request.messages),
			stream: false,
			options: { temperature: request.temperature ?? 0.2 },
		}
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
			message?: {
				content?: string
				tool_calls?: Array<{
					function: { name: string; arguments: Record<string, unknown> }
				}>
			}
			prompt_eval_count?: number
			eval_count?: number
		}>(
			`Ollama (${this.baseUrl})`,
			`${this.baseUrl}/api/chat`,
			{},
			body,
			// Local models can be slow to load, so allow a longer first attempt.
			{
				timeoutMs: 300_000,
				retries: 1,
				...this.http,
				...(request.signal ? { signal: request.signal } : {}),
			},
		)
		const toolCalls: ToolCall[] = (data.message?.tool_calls ?? []).map((c) => ({
			id: `ollama_call_${++this.callCounter}`,
			name: c.function.name,
			arguments: normalizeToolArguments(c.function.arguments),
		}))
		return {
			content: data.message?.content ?? "",
			toolCalls,
			finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
			usage:
				data.prompt_eval_count !== undefined
					? {
							inputTokens: data.prompt_eval_count ?? 0,
							outputTokens: data.eval_count ?? 0,
						}
					: undefined,
		}
	}
}
