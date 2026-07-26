import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { OpenForgeEngine } from "../src/core/engine.js"
import { MockProvider } from "../src/core/providers/mock.js"
import type { AgentEvent } from "../src/core/types.js"
import { makeFixtureProject } from "./helpers.js"

/**
 * End-to-end agent loop with a scripted provider:
 * plan -> read -> edit -> verify with a command -> final summary.
 */
test("agent runs a full plan/edit/verify cycle through the engine", async () => {
	const root = makeFixtureProject()
	const provider = new MockProvider([
		{
			content: "I'll plan first.",
			finishReason: "tool_calls",
			toolCalls: [
				{
					id: "c1",
					name: "create_plan",
					arguments: { steps: ["read math.ts", "add multiply", "verify"] },
				},
			],
		},
		{
			content: "",
			finishReason: "tool_calls",
			toolCalls: [
				{ id: "c2", name: "read_file", arguments: { path: "src/math.ts" } },
			],
		},
		{
			content: "",
			finishReason: "tool_calls",
			toolCalls: [
				{
					id: "c3",
					name: "edit_file",
					arguments: {
						path: "src/math.ts",
						old_string: "export function subtract",
						new_string:
							"export function multiply(a: number, b: number): number {\n\treturn a * b\n}\n\nexport function subtract",
					},
				},
			],
		},
		{
			content: "",
			finishReason: "tool_calls",
			toolCalls: [
				{
					id: "c4",
					name: "run_terminal",
					arguments: { command: "grep -c 'export function' src/math.ts" },
				},
			],
		},
		{
			content: "Added multiply() to src/math.ts and verified 3 exports exist.",
			finishReason: "stop",
			toolCalls: [],
		},
	])

	const events: AgentEvent[] = []
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		config: { autoApprove: true },
		onEvent: (e) => events.push(e),
	})

	const result = await engine.runTask("Add a multiply function to math.ts")

	// The task completed with the scripted summary.
	assert.equal(result.stopped, "completed")
	assert.equal(result.iterations, 5)
	assert.equal(result.toolCallCount, 4)
	assert.ok(result.summary.includes("multiply"))

	// The file was really edited on disk.
	const content = readFileSync(join(root, "src/math.ts"), "utf8")
	assert.ok(content.includes("export function multiply"))

	// The system prompt contained the project map.
	const systemPrompt = provider.requests[0].messages[0]
	assert.equal(systemPrompt.role, "system")
	assert.ok(systemPrompt.content.includes("src/math.ts"))

	// Tool results were fed back to the model.
	const lastRequest = provider.requests[provider.requests.length - 1]
	const toolMessages = lastRequest.messages.filter((m) => m.role === "tool")
	assert.equal(toolMessages.length, 4)
	assert.ok(toolMessages[3].content.includes("exit code: 0"))

	// Events: plan emitted, done emitted.
	assert.ok(events.some((e) => e.type === "plan" && e.steps.length === 3))
	assert.ok(events.some((e) => e.type === "done"))

	// Everything was persisted and audited.
	assert.ok(engine.getMessages().length >= 10)
	assert.ok(engine.getAuditLog().some((a) => a.action === "run_terminal"))
	engine.close()
})

test("agent stops at the iteration limit", async () => {
	const root = makeFixtureProject()
	const loopingResponse = {
		content: "",
		finishReason: "tool_calls" as const,
		toolCalls: [
			{ id: "x", name: "read_file", arguments: { path: "src/math.ts" } },
		],
	}
	const provider = new MockProvider([
		loopingResponse,
		loopingResponse,
		loopingResponse,
		loopingResponse,
	])
	const engine = await OpenForgeEngine.create({
		projectRoot: root,
		dbPath: ":memory:",
		provider,
		config: { autoApprove: true, maxIterations: 3 },
	})
	const result = await engine.runTask("loop forever")
	assert.equal(result.stopped, "max_iterations")
	assert.equal(result.iterations, 3)
	engine.close()
})
