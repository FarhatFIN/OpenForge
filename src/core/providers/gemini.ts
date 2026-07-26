/**
 * Google Gemini provider (Generative Language API, v1beta).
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

type GeminiPart =
	| { text: string }
	| { functionCall: { name: string; args: Record<string, unknown> } }
	| { functionResponse: { name: string; response: Record<string, unknown> } }

interface GeminiContent {
	role: "user" | "model"
	parts: GeminiPart[]
}

/** Gemini has no tool-call ids; we synthesize stable ones per turn. */
function toGemini(messages: ChatMessage[]): {
	systemInstruction: string
	contents: GeminiContent[]
} {
	let systemInstruction = ""
	const contents: GeminiContent[] = []
	const callNames = new Map<string, string>()
	for (const message of messages) {
		if (message.role === "system") {
			systemInstruction += (systemInstruction ? "\n\n" : "") + message.content
			continue
		}
		if (message.role === "assistant") {
			const parts: GeminiPart[] = []
			if (message.content) parts.push({ text: message.content })
			for (const call of message.toolCalls ?? []) {
				callNames.set(call.id, call.name)
				parts.push({ functionCall: { name: call.name, args: call.arguments } })
			}
			if (parts.length) contents.push({ role: "model", parts })
			continue
		}
		if (message.role === "tool") {
			contents.push({
				role: "user",
				parts: [
					{
						functionResponse: {
							name: callNames.get(message.toolCallId ?? "") ?? "tool",
							response: { result: message.content },
						},
					},
				],
			})
			continue
		}
		contents.push({ role: "user", parts: [{ text: message.content }] })
	}
	return { systemInstruction, contents }
}

export class GeminiProvider implements Provider {
	readonly id = "gemini"
	private callCounter = 0

	constructor(
		private readonly apiKey: string,
		readonly model: string,
		private readonly baseUrl = "https://generativelanguage.googleapis.com/v1beta",
		private readonly http: HttpOptions = {},
	) {}

	async complete(request: CompletionRequest): Promise<CompletionResponse> {
		const { systemInstruction, contents } = toGemini(request.messages)
		const body: Record<string, unknown> = {
			contents,
			generationConfig: {
				temperature: request.temperature ?? 0.2,
				...(request.maxTokens ? { maxOutputTokens: request.maxTokens } : {}),
			},
		}
		if (systemInstruction)
			body.systemInstruction = { parts: [{ text: systemInstruction }] }
		if (request.tools.length) {
			body.tools = [
				{
					functionDeclarations: request.tools.map((t) => ({
						name: t.name,
						description: t.description,
						parameters: t.parameters,
					})),
				},
			]
		}

		const url = `${this.baseUrl}/models/${this.model}:generateContent`
		const data = await postJson<{
			candidates?: Array<{
				content?: { parts?: GeminiPart[] }
				finishReason?: string
			}>
			usageMetadata?: { promptTokenCount: number; candidatesTokenCount: number }
		}>("Gemini", url, { "x-goog-api-key": this.apiKey }, body, {
			...this.http,
			...(request.signal ? { signal: request.signal } : {}),
		})
		const candidate = data.candidates?.[0]
		if (!candidate) throw new ProviderError("Gemini returned no candidates.")
		let content = ""
		const toolCalls: ToolCall[] = []
		for (const part of candidate.content?.parts ?? []) {
			if ("text" in part) content += part.text
			else if ("functionCall" in part) {
				toolCalls.push({
					id: `gemini_call_${++this.callCounter}`,
					name: part.functionCall.name,
					arguments: part.functionCall.args ?? {},
				})
			}
		}
		return {
			content,
			toolCalls,
			finishReason:
				toolCalls.length > 0
					? "tool_calls"
					: candidate.finishReason === "MAX_TOKENS"
						? "length"
						: "stop",
			usage: data.usageMetadata
				? {
						inputTokens: data.usageMetadata.promptTokenCount,
						outputTokens: data.usageMetadata.candidatesTokenCount,
					}
				: undefined,
		}
	}
}
