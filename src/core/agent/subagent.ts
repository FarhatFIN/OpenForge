/**
 * Subagents — the `task` tool.
 *
 * A delegated run gets its own transcript, does the legwork (searching,
 * reading, cross-checking) and hands back only a summary. The point is context
 * economy: twenty file reads that would otherwise fill the main conversation
 * collapse into one paragraph, so the parent agent stays sharp on long tasks.
 *
 * Two guarantees keep this from turning into a runaway:
 *  - a subagent never gets the `task` tool, so it cannot spawn its own;
 *  - it inherits the parent's cancellation signal and its cost counts against
 *    the same budget, so Stop and --budget still mean what they say.
 */
import { Agent, type AgentResult } from "./agent.js"
import type { Storage } from "../storage/database.js"
import type { ToolExecutor } from "../tools/executor.js"
import type {
	AgentEvent,
	Provider,
	ToolDefinition,
} from "../types.js"

/** Tools a read-only researcher may use. */
export const RESEARCH_TOOLS = [
	"read_file",
	"search_code",
	"list_files",
	"find_symbol",
	"impact_of",
	"git_diff",
	"git_status",
	"git_log",
]

export type SubagentMode = "research" | "general"

export interface SubagentRequest {
	description: string
	prompt: string
	mode: SubagentMode
}

export interface SubagentDeps {
	provider: Provider
	executor: ToolExecutor
	storage: Storage
	sessionId: string
	/** Every tool the parent has, including MCP ones. */
	allTools: ToolDefinition[]
	projectSummary: string
	maxIterations: number
	temperature?: number
	signal?: AbortSignal
	onEvent?: (event: AgentEvent) => void
}

function systemPrompt(mode: SubagentMode, projectSummary: string): string {
	const shared = `You are a subagent of OpenForge working inside a software project.
You were given ONE narrow assignment by the main agent. Complete it and report back.

Rules:
- Your reply is consumed by another agent, not shown to a human. No pleasantries.
- Answer with findings, not process: concrete file paths, line numbers, symbol
  names, and what you concluded. Say plainly when something was NOT found.
- Do not ask questions; you cannot receive an answer. State assumptions instead.
- Be complete but compact: the whole point of delegating to you is to spend the
  main agent's context on your conclusions rather than on your raw tool output.

Project map:
${projectSummary}`
	if (mode === "research")
		return `${shared}

You are in RESEARCH mode: you can read and search, but you cannot modify files
or run commands. If the assignment seems to require a change, describe exactly
what change is needed and where, and let the main agent make it.`
	return `${shared}

You may edit files and run commands, but stay strictly within your assignment.`
}

/** Run one delegated task and return its summary plus what it cost. */
export async function runSubagent(
	request: SubagentRequest,
	deps: SubagentDeps,
): Promise<AgentResult> {
	// A subagent must never receive `task`: that is what bounds recursion.
	const tools = deps.allTools.filter((tool) => {
		if (tool.name === "task") return false
		if (request.mode === "research") return RESEARCH_TOOLS.includes(tool.name)
		return true
	})

	const agent = new Agent({
		provider: deps.provider,
		executor: deps.executor,
		tools,
		storage: deps.storage,
		sessionId: deps.sessionId,
		systemPrompt: systemPrompt(request.mode, deps.projectSummary),
		maxIterations: deps.maxIterations,
		...(deps.temperature !== undefined ? { temperature: deps.temperature } : {}),
		...(deps.signal ? { signal: deps.signal } : {}),
		// Deltas of a subagent would interleave with the parent's answer and read
		// as gibberish, so only its lifecycle is surfaced.
		stream: false,
		onEvent: (event) => {
			if (event.type === "tool_call" || event.type === "status")
				deps.onEvent?.(event)
		},
	})

	return agent.run(request.prompt)
}
