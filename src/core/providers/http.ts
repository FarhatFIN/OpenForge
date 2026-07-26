/**
 * Shared HTTP layer for all remote providers.
 *
 * Fixes two real-world failure modes of a plain `fetch` call:
 *  - a hung connection would block the agent forever (now: hard timeout);
 *  - a single 429/5xx would abort the whole task (now: bounded retries
 *    with exponential backoff, honouring Retry-After).
 */
import { CancelledError, ProviderError } from "../types.js"

export interface HttpOptions {
	/** Per-attempt timeout in milliseconds. */
	timeoutMs?: number
	/** Number of retries after the first attempt. */
	retries?: number
	/** Base backoff delay in milliseconds (doubled per attempt). */
	backoffMs?: number
	/** Injected for tests. */
	fetchImpl?: typeof fetch
	sleep?: (ms: number) => Promise<void>
	/** Cancels the request (and any pending retry) when the user stops the run. */
	signal?: AbortSignal
}

export const DEFAULT_TIMEOUT_MS = 120_000
export const DEFAULT_RETRIES = 2
export const DEFAULT_BACKOFF_MS = 700

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms))

function retryAfterMs(response: Response): number | null {
	const header = response.headers?.get?.("retry-after")
	if (!header) return null
	const seconds = Number(header)
	if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 30_000)
	const date = Date.parse(header)
	return Number.isNaN(date) ? null : Math.max(0, Math.min(date - Date.now(), 30_000))
}

/**
 * POST JSON with timeout + retries and return the parsed body.
 * `label` is used in error messages (e.g. "OpenAI").
 */
export async function postJson<T>(
	label: string,
	url: string,
	headers: Record<string, string>,
	body: unknown,
	options: HttpOptions = {},
): Promise<T> {
	const {
		timeoutMs = DEFAULT_TIMEOUT_MS,
		retries = DEFAULT_RETRIES,
		backoffMs = DEFAULT_BACKOFF_MS,
		fetchImpl = fetch,
		sleep = defaultSleep,
		signal,
	} = options
	const payload = JSON.stringify(body)
	let lastError: ProviderError | null = null

	for (let attempt = 0; attempt <= retries; attempt++) {
		// A stopped run must not start (or retry) another request.
		if (signal?.aborted) throw new CancelledError()
		const controller = new AbortController()
		const abort = () => controller.abort()
		signal?.addEventListener("abort", abort, { once: true })
		const timer = setTimeout(() => controller.abort(), timeoutMs)
		try {
			const response = await fetchImpl(url, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: payload,
				signal: controller.signal,
			})
			if (!response.ok) {
				const text = (await response.text().catch(() => "")).slice(0, 500)
				const error = new ProviderError(
					`${label} API error ${response.status}: ${text}`,
				)
				if (attempt < retries && RETRYABLE_STATUS.has(response.status)) {
					lastError = error
					await sleep(retryAfterMs(response) ?? backoffMs * 2 ** attempt)
					continue
				}
				throw error
			}
			return (await response.json()) as T
		} catch (error) {
			if (error instanceof ProviderError) throw error
			// Distinguish "the user stopped the task" from "the server is slow":
			// a cancellation must propagate immediately and must not be retried.
			if (signal?.aborted) throw new CancelledError()
			const aborted =
				error instanceof Error &&
				(error.name === "AbortError" || error.name === "TimeoutError")
			const wrapped = new ProviderError(
				aborted
					? `${label} request timed out after ${timeoutMs} ms.`
					: `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
			)
			if (attempt < retries) {
				lastError = wrapped
				await sleep(backoffMs * 2 ** attempt)
				continue
			}
			throw wrapped
		} finally {
			clearTimeout(timer)
			signal?.removeEventListener("abort", abort)
		}
	}
	throw lastError ?? new ProviderError(`${label} request failed.`)
}

/**
 * POST JSON and consume a Server-Sent Events response, invoking `onData` for
 * every `data:` payload (the `[DONE]` sentinel is swallowed).
 *
 * Retry policy differs from postJson on purpose: once the first byte of a
 * stream has been delivered the caller has already seen partial output, so
 * replaying the request would duplicate it. Only a failure *before* any data
 * arrived is retried.
 */
export async function postSse(
	label: string,
	url: string,
	headers: Record<string, string>,
	body: unknown,
	onData: (data: string) => void,
	options: HttpOptions = {},
): Promise<void> {
	const {
		timeoutMs = DEFAULT_TIMEOUT_MS,
		retries = DEFAULT_RETRIES,
		backoffMs = DEFAULT_BACKOFF_MS,
		fetchImpl = fetch,
		sleep = defaultSleep,
		signal,
	} = options
	const payload = JSON.stringify(body)
	let lastError: ProviderError | null = null

	for (let attempt = 0; attempt <= retries; attempt++) {
		if (signal?.aborted) throw new CancelledError()
		const controller = new AbortController()
		const abort = () => controller.abort()
		signal?.addEventListener("abort", abort, { once: true })
		// The timeout guards the gap between chunks, not the whole stream: a long
		// answer is normal, a stalled connection is not.
		let timer = setTimeout(() => controller.abort(), timeoutMs)
		const resetTimer = () => {
			clearTimeout(timer)
			timer = setTimeout(() => controller.abort(), timeoutMs)
		}
		let received = false
		try {
			const response = await fetchImpl(url, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
				body: payload,
				signal: controller.signal,
			})
			if (!response.ok) {
				const text = (await response.text().catch(() => "")).slice(0, 500)
				const error = new ProviderError(`${label} API error ${response.status}: ${text}`)
				if (attempt < retries && RETRYABLE_STATUS.has(response.status)) {
					lastError = error
					await sleep(retryAfterMs(response) ?? backoffMs * 2 ** attempt)
					continue
				}
				throw error
			}
			if (!response.body)
				throw new ProviderError(`${label} returned an empty stream.`)

			const decoder = new TextDecoder()
			let buffer = ""
			for await (const chunk of streamChunks(response.body)) {
				received = true
				resetTimer()
				buffer += decoder.decode(chunk, { stream: true })
				let index: number
				// SSE events are separated by a blank line; a single event may carry
				// several data: lines that must be concatenated.
				while ((index = buffer.search(/\r?\n\r?\n/)) !== -1) {
					const rawEvent = buffer.slice(0, index)
					buffer = buffer.slice(index + (buffer[index] === "\r" ? 4 : 2))
					const data = rawEvent
						.split(/\r?\n/)
						.filter((line) => line.startsWith("data:"))
						.map((line) => line.slice(5).trim())
						.join("\n")
					if (!data || data === "[DONE]") continue
					onData(data)
				}
			}
			return
		} catch (error) {
			if (error instanceof ProviderError) throw error
			if (signal?.aborted) throw new CancelledError()
			const aborted =
				error instanceof Error &&
				(error.name === "AbortError" || error.name === "TimeoutError")
			const wrapped = new ProviderError(
				aborted
					? `${label} stream stalled for more than ${timeoutMs} ms.`
					: `${label} stream failed: ${error instanceof Error ? error.message : String(error)}`,
			)
			// Replaying a partially consumed stream would duplicate the output the
			// user has already seen, so only a pre-first-byte failure is retried.
			if (attempt < retries && !received) {
				lastError = wrapped
				await sleep(backoffMs * 2 ** attempt)
				continue
			}
			throw wrapped
		} finally {
			clearTimeout(timer)
			signal?.removeEventListener("abort", abort)
		}
	}
	throw lastError ?? new ProviderError(`${label} stream failed.`)
}

/**
 * Iterate a response body. Undici's ReadableStream is async-iterable, but the
 * WHATWG stream used by some runtimes (and by test doubles) is not, so fall
 * back to a reader loop instead of throwing "is not async iterable".
 */
async function* streamChunks(
	body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
	if (Symbol.asyncIterator in body) {
		yield* body as AsyncIterable<Uint8Array>
		return
	}
	const reader = (body as ReadableStream<Uint8Array>).getReader()
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) return
			if (value) yield value
		}
	} finally {
		reader.releaseLock?.()
	}
}
