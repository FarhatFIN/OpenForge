/**
 * Shared type definitions for the OpenForge core engine.
 * The core is UI-agnostic: it is consumed by the CLI and by the Electron app.
 */

export type Role = "system" | "user" | "assistant" | "tool"

export interface ToolCall {
	id: string
	name: string
	arguments: Record<string, unknown>
}

export interface ChatMessage {
	role: Role
	content: string
	/** Present on assistant messages that request tool execution. */
	toolCalls?: ToolCall[]
	/** Present on tool messages: id of the tool call being answered. */
	toolCallId?: string
}

export interface ToolDefinition {
	name: string
	description: string
	parameters: {
		type: "object"
		properties: Record<string, unknown>
		required?: string[]
	}
}

export interface CompletionRequest {
	messages: ChatMessage[]
	tools: ToolDefinition[]
	temperature?: number
	maxTokens?: number
	/** Aborts the in-flight HTTP request when the user stops the task. */
	signal?: AbortSignal
}

export type FinishReason = "stop" | "tool_calls" | "length"

export interface CompletionResponse {
	content: string
	toolCalls: ToolCall[]
	finishReason: FinishReason
	usage?: { inputTokens: number; outputTokens: number }
}

/** A pluggable LLM backend (OpenAI, Anthropic, Gemini, Ollama, ...). */
export interface Provider {
	readonly id: string
	readonly model: string
	complete(request: CompletionRequest): Promise<CompletionResponse>
}

/** Events emitted by the agent while working. Consumed by CLI and UI. */
export type AgentEvent =
	| { type: "status"; message: string }
	| { type: "assistant"; content: string }
	| { type: "plan"; steps: string[] }
	| { type: "tool_call"; call: ToolCall }
	| { type: "tool_result"; call: ToolCall; result: string }
	| {
			type: "approval_required"
			kind: "command" | "path"
			detail: string
			reason: string
	  }
	| {
			type: "done"
			summary: string
			iterations: number
			/** Why the run ended; "completed" only for a real success. */
			stopped: "completed" | "max_iterations" | "error" | "cancelled" | "budget_exceeded"
	  }
	| { type: "error"; message: string }
	/** Emitted once when a run is stopped by the user. */
	| { type: "cancelled"; message: string }

export interface ApprovalRequest {
	kind: "command" | "path"
	detail: string
	reason: string
}

/** Resolve to true to allow the action, false to reject it. */
export type ApprovalHandler = (request: ApprovalRequest) => Promise<boolean>

export class SecurityError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "SecurityError"
	}
}

export class ProviderError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ProviderError"
	}
}

/** Raised when the user stops a run (CLI Ctrl+C, "Stop" in the desktop app). */
export class CancelledError extends Error {
	constructor(message = "The task was stopped.") {
		super(message)
		this.name = "CancelledError"
	}
}

/** True for the several shapes an "aborted" error can take across runtimes. */
export function isAbortError(error: unknown): boolean {
	if (error instanceof CancelledError) return true
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "CancelledError")
	)
}
