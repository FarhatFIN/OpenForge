/**
 * Agent-loop resilience: transcript validity at the iteration limit,
 * retries on transient provider errors and token accounting.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { Agent } from "../src/core/agent/agent.js"
import { Git } from "../src/core/git/git.js"
import { ProjectIndexer } from "../src/core/indexer/indexer.js"
import { SecurityGuard } from "../src/core/security/guard.js"
import { createStorage, type Storage } from "../src/core/storage/database.js"
import { builtinToolDefinitions } from "../src/core/tools/definitions.js"
import { ToolExecutor } from "../src/core/tools/executor.js"
import {
	ProviderError,
	type CompletionRequest,
	type CompletionResponse,
	type Provider,
} from "../src/core/types.js"
import { makeFixtureProject } from "./helpers.js"

async function makeAgent(
	provider: Provider,
	overrides: Record<string, unknown> = {},
): Promise<{ agent: Agent; storage: Storage; sessionId: string }> {
	const root = makeFixtureProject()
	const storage = await createStorage(":memory:")
	const session = storage.createSession(root, "test")
	const guard = new SecurityGuard(root, { autoApprove: true })
	const indexer = new ProjectIndexer(root)
	indexer.index()
	const executor = new ToolExecutor({
		guard,
		indexer,
		git: new Git(root),
		storage,
		sessionId: session.id,
	})
	const agent = new Agent({
		provider,
		executor,
		tools: builtinToolDefinitions(),
		storage,
		sessionId: session.id,
		systemPrompt: "test system prompt",
		sleep: async () => {},
		...overrides,
	})
	return { agent, storage, sessionId: session.id }
}

test("the transcript stays valid after hitting the iteration limit", async () => {
	const provider: Provider = {
		id: "mock",
		model: "mock",
		complete: async (): Promise<CompletionResponse> => ({
			content: "",
			finishReason: "tool_calls",
			toolCalls: [
				{ id: "x", name: "read_file", arguments: { path: "src/math.ts" } },
			],
		}),
	}
	const { agent } = await makeAgent(provider, { maxIterations: 2 })
	const result = await agent.run("loop")
	assert.equal(result.stopped, "max_iterations")
	// The last message must be an assistant message, otherwise strict
	// providers reject the next follow-up request.
	const transcript = agent.transcript
	assert.equal(transcript[transcript.length - 1].role, "assistant")
})

test("transient provider errors are retried", async () => {
	let calls = 0
	const provider: Provider = {
		id: "mock",
		model: "mock",
		complete: async (_request: CompletionRequest) => {
			calls++
			if (calls < 3) throw new ProviderError("mock: HTTP 429 rate limited")
			return {
				content: "done",
				finishReason: "stop" as const,
				toolCalls: [],
			}
		},
	}
	const { agent } = await makeAgent(provider)
	const result = await agent.run("hello")
	assert.equal(calls, 3)
	assert.equal(result.retries, 2)
	assert.equal(result.summary, "done")
})

test("a permanent provider error ends the run cleanly", async () => {
	const provider: Provider = {
		id: "mock",
		model: "mock",
		complete: async () => {
			throw new ProviderError("mock: HTTP 401 invalid API key")
		},
	}
	const { agent } = await makeAgent(provider)
	const result = await agent.run("hello")
	assert.ok(result.summary.includes("401"))
	assert.equal(result.retries, 0)
})

test("token usage is accumulated and persisted", async () => {
	const provider: Provider = {
		id: "openai",
		model: "gpt-4o-mini",
		complete: async () => ({
			content: "ok",
			finishReason: "stop" as const,
			toolCalls: [],
			usage: { inputTokens: 120, outputTokens: 30 },
		}),
	}
	const { agent, storage, sessionId } = await makeAgent(provider)
	const result = await agent.run("hello")
	assert.equal(result.usage.inputTokens, 120)
	assert.equal(result.usage.outputTokens, 30)
	assert.ok(result.usage.costUsd > 0)
	assert.equal(storage.getUsage(sessionId).length, 1)
})
