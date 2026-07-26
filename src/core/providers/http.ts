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
