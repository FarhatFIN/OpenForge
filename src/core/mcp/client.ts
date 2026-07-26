/**
 * Model Context Protocol (MCP) client — stdio transport.
 *
 * Lets OpenForge use tools that live in a separate process (a GitHub server, a
 * database server, a browser driver, …) instead of only its own built-ins.
 * This is what turns the agent from "the tools we shipped" into "any tool the
 * user plugs in".
 *
 * Wire format is JSON-RPC 2.0, one message per line, over the child's
 * stdin/stdout. The child's stderr is captured for diagnostics only — servers
 * routinely log there and it must never be parsed as protocol.
 *
 * Security: an MCP server is an arbitrary executable, so it is never
 * auto-discovered. It runs only when the user lists it in the config, and
 * everything it returns is untrusted content, exactly like a web page.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { CancelledError } from "../types.js"

/** Protocol revision this client implements. */
export const MCP_PROTOCOL_VERSION = "2024-11-05"

export interface McpServerConfig {
	/** Executable to run, e.g. "npx". */
	command: string
	args?: string[]
	/** Extra environment for the child (merged over the current process env). */
	env?: Record<string, string>
	/** Working directory; defaults to the project root. */
	cwd?: string
	/** Set to false to keep the entry in the config but not start it. */
	enabled?: boolean
	/** Per-request timeout. */
	timeoutMs?: number
}

/** A tool as advertised by an MCP server. */
export interface McpToolInfo {
	name: string
	description?: string
	inputSchema?: {
		type?: string
		properties?: Record<string, unknown>
		required?: string[]
	}
}

interface JsonRpcResponse {
	jsonrpc: "2.0"
	id?: number | string
	result?: unknown
	error?: { code: number; message: string; data?: unknown }
	method?: string
	params?: unknown
}

interface Pending {
	resolve: (value: unknown) => void
	reject: (error: Error) => void
	timer: ReturnType<typeof setTimeout>
}

export const DEFAULT_MCP_TIMEOUT_MS = 30_000
/** A single protocol line larger than this means a runaway server. */
const MAX_LINE_BYTES = 8 * 1024 * 1024
/** Only the tail of stderr is kept, for error messages. */
const MAX_STDERR_CHARS = 4_000

export class McpError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "McpError"
	}
}

/**
 * One connection to one MCP server.
 *
 * Lifecycle: `start()` spawns the child and performs the initialize handshake,
 * `listTools()` / `callTool()` do the work, `close()` shuts it down. Every
 * method is safe to call after a crash: pending requests are rejected and
 * further calls fail fast instead of hanging forever.
 */
export class McpClient {
	private child: ChildProcessWithoutNullStreams | null = null
	private nextId = 1
	private readonly pending = new Map<number, Pending>()
	private buffer = ""
	private stderrTail = ""
	private exitReason: string | null = null
	private startPromise: Promise<void> | null = null
	private serverInfo: { name?: string; version?: string } = {}

	constructor(
		readonly name: string,
		private readonly config: McpServerConfig,
		private readonly defaultCwd: string,
	) {}

	get info(): { name?: string; version?: string } {
		return { ...this.serverInfo }
	}

	get running(): boolean {
		return this.child !== null && this.exitReason === null
	}

	/** Spawn the server and complete the handshake. Idempotent. */
	start(): Promise<void> {
		if (!this.startPromise) this.startPromise = this.doStart()
		return this.startPromise
	}

	private async doStart(): Promise<void> {
		let child: ChildProcessWithoutNullStreams
		try {
			child = spawn(this.config.command, this.config.args ?? [], {
				cwd: this.config.cwd ?? this.defaultCwd,
				env: { ...process.env, ...(this.config.env ?? {}) },
				stdio: ["pipe", "pipe", "pipe"],
				// The command comes from the user's own config file, never from the
				// model, so it is run directly rather than through a shell - that
				// keeps quoting bugs from turning into command injection.
				shell: false,
			})
		} catch (error) {
			throw new McpError(
				`Cannot start MCP server "${this.name}": ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
		this.child = child

		child.stdout.setEncoding("utf8")
		child.stdout.on("data", (chunk: string) => this.onStdout(chunk))
		child.stderr.setEncoding("utf8")
		child.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS)
		})
		child.on("error", (error) => this.onExit(`spawn failed: ${error.message}`))
		child.on("exit", (code, signal) =>
			this.onExit(
				`server exited (${signal ? `signal ${signal}` : `code ${code}`})`,
			),
		)

		const result = (await this.request("initialize", {
			protocolVersion: MCP_PROTOCOL_VERSION,
			// Only tools are consumed today; prompts/resources are advertised as
			// unsupported so a server does not wait on capabilities we never use.
			capabilities: { tools: {} },
			clientInfo: { name: "openforge", version: "0.1.0" },
		})) as { serverInfo?: { name?: string; version?: string } } | undefined
		this.serverInfo = result?.serverInfo ?? {}
		// The spec requires this notification before any other request.
		this.notify("notifications/initialized")
	}

	private onStdout(chunk: string): void {
		this.buffer += chunk
		if (this.buffer.length > MAX_LINE_BYTES) {
			this.failAll(
				new McpError(
					`MCP server "${this.name}" sent an oversized message (> ${MAX_LINE_BYTES} bytes).`,
				),
			)
			this.kill()
			return
		}
		let newline: number
		while ((newline = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, newline).trim()
			this.buffer = this.buffer.slice(newline + 1)
			if (!line) continue
			let message: JsonRpcResponse
			try {
				message = JSON.parse(line) as JsonRpcResponse
			} catch {
				// Servers sometimes print a banner to stdout before speaking
				// protocol. Ignoring the line is friendlier than killing the run.
				continue
			}
			this.onMessage(message)
		}
	}

	private onMessage(message: JsonRpcResponse): void {
		// Requests/notifications from the server (e.g. logging) are not answered:
		// this client advertises no capabilities that would require it.
		if (message.id === undefined) return
		const id = typeof message.id === "number" ? message.id : Number(message.id)
		const pending = this.pending.get(id)
		if (!pending) return
		this.pending.delete(id)
		clearTimeout(pending.timer)
		if (message.error) {
			pending.reject(
				new McpError(
					`MCP server "${this.name}" returned an error: ${message.error.message}`,
				),
			)
			return
		}
		pending.resolve(message.result)
	}

	private onExit(reason: string): void {
		if (this.exitReason) return
		this.exitReason = reason
		const detail = this.stderrTail.trim()
		this.failAll(
			new McpError(
				`MCP server "${this.name}" ${reason}.${detail ? ` stderr: ${detail.slice(-500)}` : ""}`,
			),
		)
	}

	private failAll(error: Error): void {
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer)
			pending.reject(error)
		}
		this.pending.clear()
	}

	private notify(method: string, params?: unknown): void {
		if (!this.child || this.exitReason) return
		try {
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
		} catch {
			/* the exit handler reports the failure */
		}
	}

	private request(
		method: string,
		params?: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (this.exitReason)
			return Promise.reject(
				new McpError(`MCP server "${this.name}" is not running (${this.exitReason}).`),
			)
		if (!this.child)
			return Promise.reject(new McpError(`MCP server "${this.name}" was not started.`))
		if (signal?.aborted) return Promise.reject(new CancelledError())

		const id = this.nextId++
		const timeoutMs = this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
		return new Promise<unknown>((resolve, reject) => {
			const settle = (fn: () => void) => {
				this.pending.delete(id)
				signal?.removeEventListener("abort", onAbort)
				fn()
			}
			const onAbort = () => {
				const pending = this.pending.get(id)
				if (pending) clearTimeout(pending.timer)
				settle(() => reject(new CancelledError()))
			}
			const timer = setTimeout(() => {
				settle(() =>
					reject(
						new McpError(
							`MCP server "${this.name}" did not answer "${method}" within ${timeoutMs} ms.`,
						),
					),
				)
			}, timeoutMs)
			// A slow server must never keep the CLI process alive on its own.
			timer.unref?.()
			this.pending.set(id, {
				resolve: (value) => settle(() => resolve(value)),
				reject: (error) => settle(() => reject(error)),
				timer,
			})
			signal?.addEventListener("abort", onAbort, { once: true })
			try {
				this.child?.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
				)
			} catch (error) {
				clearTimeout(timer)
				settle(() =>
					reject(
						new McpError(
							`Cannot write to MCP server "${this.name}": ${
								error instanceof Error ? error.message : String(error)
							}`,
						),
					),
				)
			}
		})
	}

	async listTools(): Promise<McpToolInfo[]> {
		await this.start()
		const result = (await this.request("tools/list")) as
			| { tools?: McpToolInfo[] }
			| undefined
		return (result?.tools ?? []).filter(
			(tool): tool is McpToolInfo => typeof tool?.name === "string",
		)
	}

	/** Call a tool and flatten the response to plain text for the model. */
	async callTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ text: string; isError: boolean }> {
		await this.start()
		const result = (await this.request(
			"tools/call",
			{ name, arguments: args },
			signal,
		)) as
			| {
					content?: Array<{ type?: string; text?: string; [k: string]: unknown }>
					isError?: boolean
			  }
			| undefined
		const parts: string[] = []
		for (const block of result?.content ?? []) {
			if (typeof block?.text === "string") parts.push(block.text)
			else if (block?.type)
				// Images and embedded resources cannot be shown to a text model;
				// say so explicitly instead of silently dropping them.
				parts.push(`[${block.type} content omitted]`)
		}
		return {
			text: parts.join("\n").trim() || "(the tool returned no content)",
			isError: result?.isError === true,
		}
	}

	private kill(): void {
		if (!this.child) return
		try {
			this.child.kill()
		} catch {
			/* already gone */
		}
	}

	/** Shut the server down. Safe to call more than once. */
	close(): void {
		if (!this.child) return
		this.failAll(new McpError(`MCP server "${this.name}" was closed.`))
		try {
			this.child.stdin.end()
		} catch {
			/* already closed */
		}
		this.kill()
		this.child = null
		this.exitReason ??= "closed"
	}
}
