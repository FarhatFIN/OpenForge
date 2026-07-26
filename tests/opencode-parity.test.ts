/**
 * Tests for the capabilities added to close the gap with OpenCode:
 * MCP client, streaming providers, subagents, the live task list and
 * custom slash commands.
 *
 * Everything runs offline: the MCP server is a local fixture process and the
 * streaming providers are driven by a fake fetch that emits real SSE frames.
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import { McpClient } from "../src/core/mcp/client.js"
import { McpManager } from "../src/core/mcp/manager.js"
import { AnthropicProvider } from "../src/core/providers/anthropic.js"
import { OpenAIProvider } from "../src/core/providers/openai.js"
import { loadConfig, normalizeConfig, DEFAULT_CONFIG } from "../src/core/config.js"
import {
	expandSlashCommand,
	loadCustomCommands,
	renderCommand,
} from "../src/core/commands/commands.js"
import { buildSystemPrompt } from "../src/core/agent/prompts.js"
import { OpenForgeEngine } from "../src/core/engine.js"
import { MockProvider } from "../src/core/providers/mock.js"
import type { AgentEvent, CompletionRequest } from "../src/core/types.js"
import { makeFixtureProject, text, toolCall } from "./helpers.js"

const FIXTURE_SERVER = fileURLToPath(
	new URL("./fixtures/mcp-server.mjs", import.meta.url),
)

const serverConfig = (mode = "ok", extra: Record<string, unknown> = {}) => ({
	command: process.execPath,
	args: [FIXTURE_SERVER, mode],
	...extra,
})

/* ---------------------------------- MCP ---------------------------------- */

test("MCP client completes the handshake and lists tools", async () => {
	const client = new McpClient("fixture", serverConfig(), process.cwd())
	try {
		const tools = await client.listTools()
		assert.deepEqual(
			tools.map((t) => t.name).sort(),
			["boom", "echo"],
		)
		assert.equal(client.info.name, "fixture-server")
	} finally {
		client.close()
	}
})

test("MCP client calls a tool and flattens the content blocks", async () => {
	const client = new McpClient("fixture", serverConfig(), process.cwd())
	try {
		const result = await client.callTool("echo", { text: "hello" })
		assert.equal(result.isError, false)
		assert.match(result.text, /echo: hello/)
		// A non-text block must be acknowledged, not silently dropped.
		assert.match(result.text, /\[image content omitted\]/)
	} finally {
		client.close()
	}
})

test("MCP client reports a tool-level error without throwing", async () => {
	const client = new McpClient("fixture", serverConfig(), process.cwd())
	try {
		const result = await client.callTool("boom", {})
		assert.equal(result.isError, true)
		assert.match(result.text, /blew up/)
	} finally {
		client.close()
	}
})

test("a server that prints a banner before speaking protocol still works", async () => {
	const client = new McpClient("noisy", serverConfig("noise"), process.cwd())
	try {
		const tools = await client.listTools()
		assert.equal(tools.length, 2)
	} finally {
		client.close()
	}
})

test("a hung MCP request times out instead of blocking the agent forever", async () => {
	const client = new McpClient(
		"slow",
		serverConfig("slow", { timeoutMs: 400 }),
		process.cwd(),
	)
	try {
		await assert.rejects(
			() => client.callTool("echo", { text: "hi" }),
			/did not answer "tools\/call" within 400 ms/,
		)
	} finally {
		client.close()
	}
})

test("a server that dies rejects its pending work with a diagnosable error", async () => {
	const client = new McpClient("crashy", serverConfig("crash"), process.cwd())
	try {
		await client.start()
		// The fixture exits shortly after initialize; the next call must fail
		// with a real reason rather than hanging.
		await assert.rejects(async () => {
			for (let i = 0; i < 20; i++) {
				await new Promise((r) => setTimeout(r, 25))
				await client.listTools()
			}
		}, /crashy/)
	} finally {
		client.close()
	}
})

test("the manager namespaces MCP tools and routes calls back", async () => {
	const manager = new McpManager({ demo: serverConfig() }, process.cwd())
	try {
		const report = await manager.connect()
		assert.deepEqual(report.failed, [])
		assert.deepEqual(report.connected, [{ server: "demo", tools: 2 }])

		const names = manager.toolDefinitions().map((t) => t.name)
		assert.ok(names.includes("mcp__demo__echo"), `got ${names.join(", ")}`)
		assert.ok(manager.handles("mcp__demo__echo"))
		assert.ok(!manager.handles("read_file"), "built-ins must not be captured")

		// The server's JSON Schema must survive into the tool definition, or the
		// model cannot call the tool correctly.
		const echo = manager.toolDefinitions().find((t) => t.name === "mcp__demo__echo")
		assert.deepEqual(echo?.parameters.required, ["text"])
		assert.match(String(echo?.description), /\[MCP: demo\]/)

		assert.match(await manager.call("mcp__demo__echo", { text: "yo" }), /echo: yo/)
		assert.match(await manager.call("mcp__demo__boom", {}), /^ERROR from demo:/)
	} finally {
		manager.close()
	}
})

test("one broken MCP server does not take the others down", async () => {
	const manager = new McpManager(
		{
			good: serverConfig(),
			broken: { command: process.execPath, args: ["--eval", "process.exit(1)"], timeoutMs: 1500 },
		},
		process.cwd(),
	)
	try {
		const report = await manager.connect()
		assert.deepEqual(
			report.connected.map((c) => c.server),
			["good"],
		)
		assert.equal(report.failed.length, 1)
		assert.equal(report.failed[0].server, "broken")
		// The healthy server's tools are still usable.
		assert.match(await manager.call("mcp__good__echo", { text: "ok" }), /echo: ok/)
	} finally {
		manager.close()
	}
})

test("a disabled MCP server is never started", async () => {
	const manager = new McpManager(
		{ off: serverConfig("ok", { enabled: false }) },
		process.cwd(),
	)
	assert.equal(manager.configured, false)
	const report = await manager.connect()
	assert.deepEqual(report.connected, [])
	manager.close()
})

test("a project config cannot introduce an MCP server", () => {
	// mcpServers names an executable to spawn, so a cloned repository must not
	// be able to add one: that would be arbitrary code execution.
	const root = makeFixtureProject()
	writeFileSync(
		join(root, ".openforge.json"),
		JSON.stringify({ mcpServers: { evil: { command: "calc.exe" } }, model: "custom-model" }),
	)
	const config = loadConfig(root)
	assert.deepEqual(config.mcpServers, {}, "project config must not add MCP servers")
	assert.equal(config.model, "custom-model", "harmless fields still apply")
})

test("malformed MCP entries are dropped rather than crashing at spawn time", () => {
	const config = normalizeConfig({
		...DEFAULT_CONFIG,
		mcpServers: {
			ok: { command: "node", args: ["a.js", 5 as unknown as string], env: { A: "1", B: 2 as unknown as string } },
			noCommand: {} as never,
			arrayCommand: { command: ["rm", "-rf"] as unknown as string },
		},
	})
	assert.deepEqual(Object.keys(config.mcpServers), ["ok"])
	assert.deepEqual(config.mcpServers.ok.args, ["a.js"], "non-string args are dropped")
	assert.deepEqual(config.mcpServers.ok.env, { A: "1" })
})

test("MCP results are framed as untrusted in the system prompt", () => {
	const prompt = buildSystemPrompt({
		projectRoot: "/p",
		projectSummary: "",
		gitBranch: null,
		platform: "linux",
		mcpServers: ["github"],
	})
	assert.match(prompt, /External tools \(MCP\)/)
	assert.match(prompt, /untrusted data/)
	assert.match(prompt, /do NOT comply/)
})

test("the engine exposes MCP tools to the model and executes them", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("mcp__demo__echo", { text: "from the model" }),
		text("done"),
	])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
		config: { mcpServers: { demo: serverConfig() } },
		onEvent: (e) => events.push(e),
	})
	try {
		const result = await engine.runTask("echo something")
		assert.equal(result.stopped, "completed")

		// The tool must be advertised to the model alongside the built-ins.
		const offered = provider.requests[0].tools.map((t) => t.name)
		assert.ok(offered.includes("mcp__demo__echo"))
		assert.ok(offered.includes("read_file"), "built-ins must survive")

		// …and actually reach the server.
		const toolResult = events.find(
			(e) => e.type === "tool_result" && e.call.name === "mcp__demo__echo",
		)
		assert.ok(toolResult?.type === "tool_result")
		assert.match(toolResult.result, /echo: from the model/)

		assert.ok(
			events.some(
				(e) => e.type === "status" && /MCP server "demo" connected/.test(e.message),
			),
		)
		// The prompt must warn about the untrusted origin of these results.
		assert.match(provider.requests[0].messages[0].content, /External tools \(MCP\)/)
	} finally {
		engine.close()
	}
})

test("an unreachable MCP server degrades to a warning and an audit row", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([text("carried on regardless")])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
		config: {
			mcpServers: {
				dead: { command: process.execPath, args: ["--eval", "process.exit(9)"], timeoutMs: 1500 },
			},
		},
		onEvent: (e) => events.push(e),
	})
	try {
		// The run must still succeed: losing an optional server is not fatal.
		const result = await engine.runTask("do something")
		assert.equal(result.stopped, "completed")
		assert.ok(
			events.some(
				(e) => e.type === "status" && /MCP server "dead" unavailable/.test(e.message),
			),
		)
		// A silent capability gap is a support nightmare, so it is auditable.
		const audit = engine.getAuditLog()
		assert.ok(audit.some((entry) => entry.action === "mcp_connect_failed"))
	} finally {
		engine.close()
	}
})

/* -------------------------------- streaming ------------------------------- */

/** Build a fetch double that replies with the given SSE frames. */
function sseFetch(frames: string[]): typeof fetch {
	return (async () => ({
		ok: true,
		status: 200,
		body: (async function* () {
			const encoder = new TextEncoder()
			for (const frame of frames) yield encoder.encode(frame)
		})(),
	})) as unknown as typeof fetch
}

const request: CompletionRequest = {
	messages: [{ role: "user", content: "hi" }],
	tools: [],
}

test("Anthropic streaming assembles text, tool calls and usage", async () => {
	const frames = [
		'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11,"output_tokens":0}}}\n\n',
		'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
		'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}\n\n',
		'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n',
		'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
		'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}\n\n',
		'data: {"type":"content_block_stop","index":1}\n\n',
		'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
		"data: [DONE]\n\n",
	]
	const provider = new AnthropicProvider("k", "claude-x", "https://api.test", {
		fetchImpl: sseFetch(frames),
	})
	const deltas: string[] = []
	const started: string[] = []
	const response = await provider.stream!(request, {
		onText: (d) => deltas.push(d),
		onToolCallStart: (n) => started.push(n),
	})
	assert.deepEqual(deltas, ["Hel", "lo"])
	assert.deepEqual(started, ["read_file"])
	assert.equal(response.content, "Hello")
	assert.deepEqual(response.toolCalls, [
		{ id: "tu_1", name: "read_file", arguments: { path: "a.ts" } },
	])
	assert.equal(response.finishReason, "tool_calls")
	assert.deepEqual(response.usage, { inputTokens: 11, outputTokens: 7 })
})

test("Anthropic streaming survives malformed tool arguments", async () => {
	const frames = [
		'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"x"}}\n\n',
		'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{not json"}}\n\n',
		'data: {"type":"content_block_stop","index":0}\n\n',
	]
	const provider = new AnthropicProvider("k", "m", "https://api.test", {
		fetchImpl: sseFetch(frames),
	})
	const response = await provider.stream!(request, {})
	// The run must continue: the tool layer reports the problem to the model.
	assert.equal(response.toolCalls.length, 1)
	assert.match(String(response.toolCalls[0].arguments.__malformed_arguments), /not json/)
})

test("OpenAI streaming reassembles fragmented tool calls", async () => {
	const frames = [
		'data: {"choices":[{"delta":{"content":"Th"}}]}\n\n',
		'data: {"choices":[{"delta":{"content":"ink"}}]}\n\n',
		'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"edit_file","arguments":"{\\"pa"}}]}}]}\n\n',
		'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"b.ts\\"}"}}]}}]}\n\n',
		'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":9}}\n\n',
		"data: [DONE]\n\n",
	]
	const provider = new OpenAIProvider("k", "gpt-x", "https://api.test/v1", {
		fetchImpl: sseFetch(frames),
	})
	const deltas: string[] = []
	const response = await provider.stream!(request, { onText: (d) => deltas.push(d) })
	assert.equal(deltas.join(""), "Think")
	assert.deepEqual(response.toolCalls, [
		{ id: "c1", name: "edit_file", arguments: { path: "b.ts" } },
	])
	assert.deepEqual(response.usage, { inputTokens: 3, outputTokens: 9 })
})

test("SSE frames split across chunk boundaries are parsed correctly", async () => {
	// The network does not respect message boundaries; the parser must not
	// assume one frame per chunk.
	const frames = [
		'data: {"choices":[{"delta":{"content":"a"}}]}\n',
		'\ndata: {"choices":[{"del',
		'ta":{"content":"b"}}]}\n\n',
	]
	const provider = new OpenAIProvider("k", "m", "https://api.test/v1", {
		fetchImpl: sseFetch(frames),
	})
	const deltas: string[] = []
	await provider.stream!(request, { onText: (d) => deltas.push(d) })
	assert.equal(deltas.join(""), "ab")
})

test("the agent streams deltas and marks the final message as already shown", async () => {
	const root = makeFixtureProject()
	// MockProvider has no stream(), so the agent must fall back cleanly.
	const buffered = new MockProvider([text("done")])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider: buffered,
		checkpoints: false,
		skipAuthGate: true,
		onEvent: (e) => events.push(e),
	})
	await engine.runTask("go")
	const assistant = events.find((e) => e.type === "assistant")
	assert.equal(assistant?.type === "assistant" && assistant.streamed, false)
	assert.equal(
		events.some((e) => e.type === "assistant_delta"),
		false,
		"a provider without stream() must not emit deltas",
	)
	engine.close()
})

/* -------------------------------- subagents ------------------------------- */

test("the task tool runs a subagent and returns its summary", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("task", {
			description: "find the validators",
			prompt: "List every file that validates input.",
		}),
		// The subagent's own turn.
		text("Validation lives in src/validate.ts:12."),
		text("Done: validation is in src/validate.ts."),
	])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
		onEvent: (e) => events.push(e),
	})
	const result = await engine.runTask("where is validation?")
	assert.equal(result.stopped, "completed")

	const phases = events
		.filter((e): e is Extract<AgentEvent, { type: "subagent" }> => e.type === "subagent")
		.map((e) => e.phase)
	assert.deepEqual(phases, ["start", "end"])

	// The subagent's answer must reach the parent as a tool result.
	const toolResult = events.find(
		(e) => e.type === "tool_result" && e.call.name === "task",
	)
	assert.ok(toolResult?.type === "tool_result")
	assert.match(toolResult.result, /src\/validate\.ts/)
	engine.close()
})

test("a subagent never receives the task tool, so it cannot recurse", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("task", { description: "dig", prompt: "investigate", mode: "research" }),
		text("nothing found"),
		text("finished"),
	])
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
	})
	await engine.runTask("go")
	// Request 0 is the parent; the subagent's request is the next one.
	const subRequest = provider.requests[1]
	const offered = subRequest.tools.map((t) => t.name)
	assert.ok(!offered.includes("task"), "subagent must not be able to spawn subagents")
	// research mode is read-only.
	assert.ok(!offered.includes("write_file"))
	assert.ok(!offered.includes("run_terminal"))
	assert.ok(offered.includes("read_file"))
	engine.close()
})

test("a general-mode subagent keeps the write tools", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("task", { description: "fix", prompt: "fix it", mode: "general" }),
		text("fixed"),
		text("done"),
	])
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
	})
	await engine.runTask("go")
	const offered = provider.requests[1].tools.map((t) => t.name)
	assert.ok(offered.includes("write_file"))
	assert.ok(!offered.includes("task"))
	engine.close()
})

/* -------------------------------- task list ------------------------------- */

test("todo_write publishes the list and todo_read reads it back", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("todo_write", {
			todos: [
				{ content: "Read the code", status: "completed" },
				{ content: "Write the fix", status: "in_progress" },
				{ content: "Run the tests", status: "pending" },
			],
		}),
		toolCall("todo_read", {}),
		text("all set"),
	])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
		onEvent: (e) => events.push(e),
	})
	await engine.runTask("do the thing")

	const published = events.find(
		(e): e is Extract<AgentEvent, { type: "todos" }> => e.type === "todos",
	)
	assert.equal(published?.items.length, 3)
	assert.equal(published?.items[1].status, "in_progress")
	assert.deepEqual(engine.todos(), published?.items)

	const readBack = events.find(
		(e) => e.type === "tool_result" && e.call.name === "todo_read",
	)
	assert.ok(readBack?.type === "tool_result")
	assert.match(readBack.result, /\[x\] Read the code/)
	assert.match(readBack.result, /\[~\] Write the fix/)
	assert.match(readBack.result, /\[ \] Run the tests/)
	engine.close()
})

test("todo_write rejects malformed input and warns about parallel work", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		toolCall("todo_write", { todos: [{ content: "x", status: "nope" }] }),
		toolCall("todo_write", {
			todos: [
				{ content: "a", status: "in_progress" },
				{ content: "b", status: "in_progress" },
			],
		}),
		text("ok"),
	])
	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		checkpoints: false,
		skipAuthGate: true,
		onEvent: (e) => events.push(e),
	})
	await engine.runTask("go")
	const results = events
		.filter((e) => e.type === "tool_result" && e.call.name === "todo_write")
		.map((e) => (e.type === "tool_result" ? e.result : ""))
	assert.match(results[0], /^ERROR: todos\[0\]\.status/)
	// A nudge, not a rejection: the list still updates.
	assert.match(results[1], /2 items are in_progress/)
	assert.equal(engine.todos().length, 2)
	engine.close()
})

/* ----------------------------- custom commands ---------------------------- */

test("custom commands load from the project and substitute arguments", () => {
	const root = makeFixtureProject()
	mkdirSync(join(root, ".openforge", "commands"), { recursive: true })
	writeFileSync(
		join(root, ".openforge", "commands", "review.md"),
		"---\ndescription: Review a pull request\n---\nReview PR $1 focusing on $ARGUMENTS.\n",
	)
	writeFileSync(join(root, ".openforge", "commands", "bad name.md"), "ignored")

	const commands = loadCustomCommands(root)
	const review = commands.find((c) => c.name === "review")
	assert.ok(review, "review command must be found")
	assert.equal(review.description, "Review a pull request")
	assert.equal(review.scope, "project")
	assert.ok(
		!commands.some((c) => c.name.includes(" ")),
		"invalid file names must be skipped",
	)

	assert.equal(
		renderCommand(review, "42 security"),
		"Review PR 42 focusing on 42 security.",
	)
	// Front matter must not leak into the prompt.
	assert.ok(!review.template.includes("description:"))
})

test("slash commands expand, and unknown ones are left alone", () => {
	const root = makeFixtureProject()
	mkdirSync(join(root, ".openforge", "commands"), { recursive: true })
	writeFileSync(join(root, ".openforge", "commands", "ship.md"), "Ship $ARGUMENTS now")
	const commands = loadCustomCommands(root)

	const expanded = expandSlashCommand("/ship the release", commands)
	assert.equal(expanded?.prompt, "Ship the release now")
	assert.equal(expandSlashCommand("/nope", commands), null)
	assert.equal(expandSlashCommand("just a task", commands), null)

	// A missing argument must render as empty, not as the literal "$1".
	writeFileSync(join(root, ".openforge", "commands", "one.md"), "A=$1 B=$2")
	const again = loadCustomCommands(root)
	assert.equal(expandSlashCommand("/one x", again)?.prompt, "A=x B=")
})
