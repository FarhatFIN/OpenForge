/**
 * Registry over several MCP servers.
 *
 * Presents their tools to the agent as ordinary tool definitions and routes
 * calls back to the right server. A broken or slow server degrades to "its
 * tools are unavailable" and is reported once — it must never take the whole
 * run down, because the user's own built-in tools are still perfectly usable.
 */
import { McpClient, type McpServerConfig, type McpToolInfo } from "./client.js"
import type { ToolDefinition } from "../types.js"

/** Namespace separator; mirrors the convention used by other MCP hosts. */
const PREFIX = "mcp__"
/** Providers reject tool names outside this shape. */
const NAME_PATTERN = /[^a-zA-Z0-9_-]/g
const MAX_TOOL_NAME = 64
/** Guard against a server advertising thousands of tools and eating the prompt. */
const MAX_TOOLS_PER_SERVER = 60

export interface McpToolBinding {
	/** Name exposed to the model, e.g. "mcp__github__create_issue". */
	toolName: string
	server: string
	/** Name as known by the server. */
	remoteName: string
}

export interface McpStartupReport {
	connected: Array<{ server: string; tools: number }>
	failed: Array<{ server: string; error: string }>
}

function sanitize(part: string): string {
	return part.replace(NAME_PATTERN, "_")
}

export class McpManager {
	private readonly clients = new Map<string, McpClient>()
	private readonly bindings = new Map<string, McpToolBinding>()
	private definitions: ToolDefinition[] = []

	constructor(
		private readonly servers: Record<string, McpServerConfig>,
		private readonly projectRoot: string,
	) {}

	/** True when at least one server is configured and enabled. */
	get configured(): boolean {
		return Object.values(this.servers).some((s) => s.enabled !== false)
	}

	/**
	 * Start every enabled server and collect its tools. Servers are contacted
	 * concurrently: a slow one must not delay the others.
	 */
	async connect(): Promise<McpStartupReport> {
		const report: McpStartupReport = { connected: [], failed: [] }
		const entries = Object.entries(this.servers).filter(
			([, config]) => config.enabled !== false,
		)
		await Promise.all(
			entries.map(async ([name, config]) => {
				const client = new McpClient(name, config, this.projectRoot)
				try {
					const tools = await client.listTools()
					this.clients.set(name, client)
					const exposed = tools.slice(0, MAX_TOOLS_PER_SERVER)
					for (const tool of exposed) this.bind(name, tool)
					report.connected.push({ server: name, tools: exposed.length })
					if (tools.length > exposed.length)
						report.failed.push({
							server: name,
							error: `advertises ${tools.length} tools; only the first ${MAX_TOOLS_PER_SERVER} are exposed`,
						})
				} catch (error) {
					// Keep the run alive without the server's tools.
					client.close()
					report.failed.push({
						server: name,
						error: error instanceof Error ? error.message : String(error),
					})
				}
			}),
		)
		return report
	}

	private bind(server: string, tool: McpToolInfo): void {
		let toolName = `${PREFIX}${sanitize(server)}__${sanitize(tool.name)}`
		if (toolName.length > MAX_TOOL_NAME) toolName = toolName.slice(0, MAX_TOOL_NAME)
		// Two servers can expose the same tool name; keep both reachable.
		if (this.bindings.has(toolName)) {
			let suffix = 2
			let candidate = `${toolName.slice(0, MAX_TOOL_NAME - 2)}_${suffix}`
			while (this.bindings.has(candidate) && suffix < 100)
				candidate = `${toolName.slice(0, MAX_TOOL_NAME - 3)}_${++suffix}`
			toolName = candidate
		}
		this.bindings.set(toolName, { toolName, server, remoteName: tool.name })
		const schema = tool.inputSchema
		this.definitions.push({
			name: toolName,
			description:
				`[MCP: ${server}] ${tool.description ?? "No description provided by the server."}`.slice(
					0,
					1024,
				),
			parameters: {
				type: "object",
				properties: (schema?.properties as Record<string, unknown>) ?? {},
				...(schema?.required?.length ? { required: schema.required } : {}),
			},
		})
	}

	/** Tool definitions to append to the built-ins. */
	toolDefinitions(): ToolDefinition[] {
		return [...this.definitions]
	}

	/** True when the name belongs to an MCP tool this manager routes. */
	handles(toolName: string): boolean {
		return this.bindings.has(toolName)
	}

	/**
	 * Execute an MCP tool. Returns a string for the model; failures are
	 * reported as text rather than thrown, so one bad call cannot abort a run.
	 */
	async call(
		toolName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<string> {
		const binding = this.bindings.get(toolName)
		if (!binding) return `ERROR: Unknown MCP tool "${toolName}".`
		const client = this.clients.get(binding.server)
		if (!client) return `ERROR: MCP server "${binding.server}" is not connected.`
		const { text, isError } = await client.callTool(binding.remoteName, args, signal)
		return isError ? `ERROR from ${binding.server}: ${text}` : text
	}

	close(): void {
		for (const client of this.clients.values()) client.close()
		this.clients.clear()
		this.bindings.clear()
		this.definitions = []
	}
}
