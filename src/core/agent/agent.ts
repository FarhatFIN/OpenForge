/**
 * The agent loop: task in -> (LLM completion -> tool execution)* -> summary.
 * Every message is persisted; every event is streamed to the caller.
 *
 * Robustness features:
 *  - transient provider failures are retried with exponential backoff
 *    instead of killing the whole task;
 *  - the conversation is compacted when it grows too large, so long
 *    tasks do not blow through the model's context window;
 *  - token usage is accumulated and (when supported) persisted, which
 *    powers `openforge stats`.
 */
import type { Storage } from "../storage/database.js"
import type { ToolExecutor } from "../tools/executor.js"
import { approximateTokens, estimateCost, formatUsd } from "../usage/pricing.js"
import {
	CancelledError,
	isAbortError,
	ProviderError,
	type AgentEvent,
	type ChatMessage,
	type Provider,
	type ToolDefinition,
} from "../types.js"

export interface AgentOptions {
	provider: Provider
	executor: ToolExecutor
	tools: ToolDefinition[]
	storage: Storage
	sessionId: string
	systemPrompt: string
	maxIterations?: number
	temperature?: number
	onEvent?: (event: AgentEvent) => void
	/** Retries per completion for transient provider errors. */
	maxProviderRetries?: number
	/** Base backoff in ms between provider retries. */
	retryDelayMs?: number
	/**
	 * Approximate token budget for the conversation. Older tool output is
	 * summarised away once the transcript exceeds it.
	 */
	contextTokenBudget?: number
	sleep?: (ms: number) => Promise<void>
	/**
	 * Stops the run when the user cancels it (CLI Ctrl+C, "Stop" in the app).
	 * The in-flight provider request and the running command are aborted too.
	 */
	signal?: AbortSignal
	/**
	 * Hard spending cap for one run, in USD. The loop stops cleanly as soon as
	 * the estimated cost of the run passes it, instead of quietly burning
	 * through a budget on a task the model cannot finish.
	 */
	maxCostUsd?: number
	/** Prior transcript to continue (session resume). System prompt excluded. */
	history?: ChatMessage[]
	/**
	 * Stream the answer token by token when the provider supports it (default).
	 * Set to false to force the buffered path - useful for scripted runs where
	 * partial output would just be noise.
	 */
	stream?: boolean
}

export interface AgentUsage {
	inputTokens: number
	outputTokens: number
	requests: number
	costUsd: number
}

/**
 * Why the run ended. `completed` used to be reported even when the provider
 * failed outright, which made a broken run look successful to every caller.
 */
export type StopReason =
	| "completed"
	| "max_iterations"
	| "error"
	| "cancelled"
	| "budget_exceeded"

export interface AgentResult {
	summary: string
	iterations: number
	toolCallCount: number
	stopped: StopReason
	usage: AgentUsage
	/** Number of times a provider call had to be retried. */
	retries: number
}

/** Tool results longer than this are trimmed during compaction. */
const COMPACTED_TOOL_RESULT_CHARS = 400
const DEFAULT_CONTEXT_TOKEN_BUDGET = 120_000

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms))

function isTransient(error: unknown): boolean {
	if (!(error instanceof ProviderError)) return false
	return /\b(408|409|425|429|5\d\d)\b|timed out|timeout|network|fetch failed|ECONN|socket hang up/i.test(
		error.message,
	)
}

export class Agent {
	private messages: ChatMessage[]
	private readonly opts: Required<
		Pick<
			AgentOptions,
			"maxIterations" | "maxProviderRetries" | "retryDelayMs" | "contextTokenBudget"
		>
	> &
		AgentOptions
	private readonly sleep: (ms: number) => Promise<void>
	private usage: AgentUsage = {
		inputTokens: 0,
		outputTokens: 0,
		requests: 0,
		costUsd: 0,
	}
	private retries = 0
	/** True when the last completion was delivered as assistant_delta chunks. */
	private streamedLastTurn = false

	constructor(options: AgentOptions) {
		this.opts = {
			maxIterations: 25,
			maxProviderRetries: 2,
			retryDelayMs: 800,
			contextTokenBudget: DEFAULT_CONTEXT_TOKEN_BUDGET,
			...options,
		}
		this.sleep = options.sleep ?? defaultSleep
		this.messages = [{ role: "system", content: options.systemPrompt }]
		if (options.history?.length) this.hydrate(options.history)
	}

	/**
	 * Continue a previous session: replay a stored transcript into the live
	 * one. Only well-formed turns are kept - a dangling tool result (the tail
	 * of an interrupted run) is dropped, because strict providers reject a
	 * tool_result block with no matching tool_use.
	 */
	hydrate(history: ChatMessage[]): void {
		const replay: ChatMessage[] = []
		const known = new Set<string>()
		for (const message of history) {
			if (message.role === "system") continue
			if (message.role === "assistant") {
				for (const call of message.toolCalls ?? []) known.add(call.id)
				replay.push(message)
				continue
			}
			if (message.role === "tool") {
				if (message.toolCallId && known.has(message.toolCallId))
					replay.push(message)
				continue
			}
			replay.push(message)
		}
		// Never end on an assistant turn that still expects tool results.
		while (replay.length > 0) {
			const last = replay[replay.length - 1]
			const answered = new Set(
				replay
					.filter((m) => m.role === "tool")
					.map((m) => m.toolCallId ?? ""),
			)
			if (
				last.role === "assistant" &&
				(last.toolCalls ?? []).some((c) => !answered.has(c.id))
			) {
				replay.pop()
				continue
			}
			break
		}
		this.messages = [this.messages[0], ...replay]
	}

	private emit(event: AgentEvent): void {
		this.opts.onEvent?.(event)
	}

	/** Cumulative usage across every run() of this agent. */
	get tokenUsage(): AgentUsage {
		return { ...this.usage }
	}

	/**
	 * Swap the cancellation signal between runs. A single AbortSignal cannot be
	 * reused once aborted, so the engine hands a fresh one to each run.
	 */
	setSignal(signal: AbortSignal | undefined): void {
		this.opts.signal = signal
	}

	/** Current transcript (system prompt first). Useful for tests/debugging. */
	get transcript(): ChatMessage[] {
		return [...this.messages]
	}

	/** Approximate size of the conversation in tokens. */
	private contextTokens(): number {
		let total = 0
		for (const message of this.messages) {
			total += approximateTokens(message.content ?? "")
			if (message.toolCalls)
				total += approximateTokens(JSON.stringify(message.toolCalls))
		}
		return total
	}

	/**
	 * Shrink the transcript when it gets too big: keep the system prompt,
	 * the first user task and the most recent exchanges verbatim, and clip
	 * older tool output (which is by far the bulkiest part).
	 */
	private compactIfNeeded(): boolean {
		if (this.contextTokens() <= this.opts.contextTokenBudget) return false
		const keepTail = 8
		const head = this.messages.slice(0, 2)
		const middle = this.messages.slice(2, Math.max(2, this.messages.length - keepTail))
		const tail = this.messages.slice(Math.max(2, this.messages.length - keepTail))
		let clipped = 0
		const compactedMiddle = middle.map((message) => {
			if (
				message.role === "tool" &&
				(message.content?.length ?? 0) > COMPACTED_TOOL_RESULT_CHARS
			) {
				clipped++
				return {
					...message,
					content: `${message.content.slice(0, COMPACTED_TOOL_RESULT_CHARS)}\n...[older tool output trimmed to save context; re-read the file if you need it]`,
				}
			}
			return message
		})
		this.messages = [...head, ...compactedMiddle, ...tail]
		if (clipped > 0)
			this.emit({
				type: "status",
				message: `Context compacted: trimmed ${clipped} older tool result(s).`,
			})
		// Trimming tool output is not always enough: a transcript made of long
		// assistant turns (or already-trimmed results) stayed over budget forever
		// and every request was then rejected by the provider. Drop whole older
		// turns until it fits, keeping the system prompt and the original task.
		const dropped = this.dropOldestTurns()
		if (dropped > 0)
			this.emit({
				type: "status",
				message: `Context compacted: dropped ${dropped} older message(s) from the transcript.`,
			})
		return clipped > 0 || dropped > 0
	}

	/**
	 * Remove the oldest messages after the original task until the transcript
	 * fits the budget again. An assistant turn is always removed together with
	 * the tool results answering it, so the remaining transcript stays valid
	 * for strict providers.
	 */
	private dropOldestTurns(): number {
		const keepTail = 6
		let dropped = 0
		while (
			this.contextTokens() > this.opts.contextTokenBudget &&
			this.messages.length > 2 + keepTail
		) {
			const victim = this.messages[2]
			const orphaned = new Set(
				victim.role === "assistant"
					? (victim.toolCalls ?? []).map((call) => call.id)
					: [],
			)
			this.messages.splice(2, 1)
			dropped++
			// Drop the tool results that belonged to the removed assistant turn.
			while (
				this.messages.length > 2 &&
				this.messages[2].role === "tool" &&
				(this.messages[2].toolCallId === undefined ||
					orphaned.has(this.messages[2].toolCallId))
			) {
				this.messages.splice(2, 1)
				dropped++
			}
		}
		return dropped
	}

	private throwIfCancelled(): void {
		if (this.opts.signal?.aborted) throw new CancelledError()
	}

	/** One provider call with retries for transient failures. */
	private async complete() {
		const { provider } = this.opts
		const useStream = this.opts.stream !== false && typeof provider.stream === "function"
		let lastError: unknown
		for (let attempt = 0; attempt <= this.opts.maxProviderRetries; attempt++) {
			this.throwIfCancelled()
			try {
				const request = {
					messages: this.messages,
					tools: this.opts.tools,
					temperature: this.opts.temperature,
					...(this.opts.signal ? { signal: this.opts.signal } : {}),
				}
				this.streamedLastTurn = useStream
				const response = useStream
					? await provider.stream!(request, {
							onText: (delta) => this.emit({ type: "assistant_delta", delta }),
						})
					: await provider.complete(request)
				this.trackUsage(response.usage)
				return response
			} catch (error) {
				lastError = error
				// A cancelled run must not be retried.
				if (isAbortError(error) || this.opts.signal?.aborted) throw error
				if (attempt >= this.opts.maxProviderRetries || !isTransient(error)) break
				this.retries++
				const delay = this.opts.retryDelayMs * 2 ** attempt
				this.emit({
					type: "status",
					message: `Provider error (${
						error instanceof Error ? error.message : String(error)
					}). Retrying in ${Math.round(delay / 100) / 10}s...`,
				})
				await this.sleep(delay)
			}
		}
		throw lastError
	}

	private trackUsage(
		usage: { inputTokens?: number; outputTokens?: number } | undefined,
	): void {
		const { provider, storage, sessionId } = this.opts
		const inputTokens = usage?.inputTokens ?? 0
		const outputTokens = usage?.outputTokens ?? 0
		this.usage.requests += 1
		this.usage.inputTokens += inputTokens
		this.usage.outputTokens += outputTokens
		this.usage.costUsd += estimateCost(provider.id, provider.model, {
			inputTokens,
			outputTokens,
		})
		storage.recordUsage?.({
			sessionId,
			provider: provider.id,
			model: provider.model,
			inputTokens,
			outputTokens,
		})
	}

	/**
	 * Finish a run: keep the transcript valid (it must never end on a
	 * dangling tool message, or strict providers reject the next request),
	 * persist the summary and emit the closing events.
	 */
	private finish(
		summary: string,
		iterations: number,
		toolCallCount: number,
		stopped: StopReason,
	): AgentResult {
		const { storage, sessionId } = this.opts
		this.messages.push({ role: "assistant", content: summary })
		storage.addMessage(sessionId, "assistant", summary)
		if (stopped === "cancelled") this.emit({ type: "cancelled", message: summary })
		else if (stopped !== "completed") this.emit({ type: "error", message: summary })
		this.emit({ type: "done", summary, iterations, stopped })
		return {
			summary,
			iterations,
			toolCallCount,
			stopped,
			usage: this.tokenUsage,
			retries: this.retries,
		}
	}

	/** Cost cap check: null when the run may continue. */
	private budgetExceeded(): string | null {
		const cap = this.opts.maxCostUsd
		if (cap === undefined || !(cap > 0)) return null
		if (this.usage.costUsd < cap) return null
		return `Stopped: the estimated cost of this run (${formatUsd(
			this.usage.costUsd,
		)}) reached the configured budget of ${formatUsd(cap)}. The task may be incomplete.`
	}

	/** Run one task to completion. Can be called again for follow-ups. */
	async run(task: string): Promise<AgentResult> {
		const { provider, executor, storage, sessionId } = this.opts
		this.messages.push({ role: "user", content: task })
		storage.addMessage(sessionId, "user", task)
		this.emit({
			type: "status",
			message: `Task started with ${provider.id}/${provider.model}`,
		})

		let toolCallCount = 0
		for (let iteration = 1; iteration <= this.opts.maxIterations; iteration++) {
			if (this.opts.signal?.aborted)
				return this.finish(
					"Stopped by the user before the next model call.",
					iteration,
					toolCallCount,
					"cancelled",
				)
			const overBudget = this.budgetExceeded()
			if (overBudget)
				return this.finish(overBudget, iteration, toolCallCount, "budget_exceeded")
			this.compactIfNeeded()

			let response
			try {
				response = await this.complete()
			} catch (error) {
				if (isAbortError(error) || this.opts.signal?.aborted)
					return this.finish(
						"Stopped by the user.",
						iteration,
						toolCallCount,
						"cancelled",
					)
				const message =
					error instanceof Error ? error.message : String(error)
				return this.finish(
					`The ${provider.id} provider failed: ${message}`,
					iteration,
					toolCallCount,
					"error",
				)
			}

			if (response.toolCalls.length === 0) {
				const summary = response.content.trim() || "(no summary provided)"
				this.emit({
					type: "assistant",
					content: summary,
					// Suppress a duplicate render: the text already went out as deltas.
					streamed: this.streamedLastTurn && response.content.trim().length > 0,
				})
				return this.finish(summary, iteration, toolCallCount, "completed")
			}

			// Assistant turn with tool calls.
			const assistantMessage: ChatMessage = {
				role: "assistant",
				content: response.content,
				toolCalls: response.toolCalls,
			}
			this.messages.push(assistantMessage)
			storage.addMessage(
				sessionId,
				"assistant",
				response.content,
				JSON.stringify(response.toolCalls),
			)
			if (response.content.trim())
				this.emit({
					type: "assistant",
					content: response.content,
					streamed: this.streamedLastTurn,
				})

			let cancelledMidTurn = false
			for (const call of response.toolCalls) {
				toolCallCount += 1
				// Every tool call of this turn must still produce a result message,
				// otherwise the transcript is invalid for the next request. So a
				// cancellation short-circuits the work but still answers the call.
				if (this.opts.signal?.aborted) cancelledMidTurn = true
				let result: string
				if (cancelledMidTurn) {
					result = "CANCELLED: the user stopped the task before this tool ran."
				} else {
					this.emit({ type: "tool_call", call })
					result = await executor.execute(call)
					this.emit({ type: "tool_result", call, result })
					if (this.opts.signal?.aborted) cancelledMidTurn = true
				}
				this.messages.push({
					role: "tool",
					content: result,
					toolCallId: call.id,
				})
				storage.addMessage(
					sessionId,
					"tool",
					result,
					JSON.stringify({ toolCallId: call.id, name: call.name }),
				)
			}
			if (cancelledMidTurn)
				return this.finish(
					"Stopped by the user.",
					iteration,
					toolCallCount,
					"cancelled",
				)
		}

		return this.finish(
			`Stopped after reaching the iteration limit (${this.opts.maxIterations}). The task may be incomplete.`,
			this.opts.maxIterations,
			toolCallCount,
			"max_iterations",
		)
	}
}
