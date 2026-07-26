/**
 * Regression tests for the bug fixes and the new capabilities:
 * checkpoints/undo, navigation tools, dry-run mode, ignore files,
 * usage accounting and config validation.
 */
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { CheckpointManager } from "../src/core/checkpoints/checkpoints.js"
import { normalizeConfig, DEFAULT_CONFIG } from "../src/core/config.js"
import { Git } from "../src/core/git/git.js"
import { IgnoreMatcher, ProjectIndexer } from "../src/core/indexer/indexer.js"
import { SecurityGuard } from "../src/core/security/guard.js"
import { createStorage } from "../src/core/storage/database.js"
import { ToolExecutor } from "../src/core/tools/executor.js"
import { builtinToolDefinitions } from "../src/core/tools/definitions.js"
import { approximateTokens, estimateCost, formatUsd } from "../src/core/usage/pricing.js"
import { makeFixtureProject } from "./helpers.js"

async function makeExecutor(
	root: string,
	options: { readOnly?: boolean } = {},
) {
	const storage = await createStorage(":memory:")
	const session = storage.createSession(root, "test")
	const guard = new SecurityGuard(root, {
		autoApprove: true,
		readOnly: options.readOnly,
		onAudit: (action, detail, approved) =>
			storage.logAction(session.id, action, detail, approved),
	})
	const indexer = new ProjectIndexer(root)
	indexer.index()
	const checkpoints = new CheckpointManager(root, { persist: false })
	const executor = new ToolExecutor({
		guard,
		indexer,
		git: new Git(root),
		storage,
		sessionId: session.id,
		checkpoints,
	})
	return { executor, storage, session, checkpoints, indexer }
}

/* ----------------------------- checkpoints ----------------------------- */

test("checkpoints restore edited files and remove created ones", async () => {
	const root = makeFixtureProject()
	const { executor, checkpoints } = await makeExecutor(root)
	const before = readFileSync(join(root, "src/math.ts"), "utf8")

	await executor.execute({
		id: "1",
		name: "edit_file",
		arguments: {
			path: "src/math.ts",
			old_string: "return a + b",
			new_string: "return b + a",
		},
	})
	await executor.execute({
		id: "2",
		name: "write_file",
		arguments: { path: "src/brand-new.ts", content: "export const x = 1\n" },
	})
	assert.equal(checkpoints.size, 2)

	const undoCreate = checkpoints.undoLast(1)
	assert.deepEqual(undoCreate.restored, [])
	assert.equal(undoCreate.deleted.length, 1)
	assert.equal(existsSync(join(root, "src/brand-new.ts")), false)

	const undoEdit = checkpoints.undoLast(1)
	assert.equal(undoEdit.restored.length, 1)
	assert.equal(readFileSync(join(root, "src/math.ts"), "utf8"), before)
	assert.equal(checkpoints.size, 0)
})

test("revert_changes tool undoes the agent's last write", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root)
	const before = readFileSync(join(root, "src/math.ts"), "utf8")
	await executor.execute({
		id: "1",
		name: "write_file",
		arguments: { path: "src/math.ts", content: "broken\n" },
	})
	const result = await executor.execute({
		id: "2",
		name: "revert_changes",
		arguments: { steps: 1 },
	})
	assert.ok(result.toLowerCase().includes("restored"))
	assert.equal(readFileSync(join(root, "src/math.ts"), "utf8"), before)
})

test("undoAll rolls every change back at once", async () => {
	const root = makeFixtureProject()
	const { executor, checkpoints } = await makeExecutor(root)
	const before = readFileSync(join(root, "src/math.ts"), "utf8")
	await executor.execute({
		id: "1",
		name: "write_file",
		arguments: { path: "src/math.ts", content: "a\n" },
	})
	await executor.execute({
		id: "2",
		name: "write_file",
		arguments: { path: "src/math.ts", content: "b\n" },
	})
	await executor.execute({
		id: "3",
		name: "write_file",
		arguments: { path: "src/extra.ts", content: "c\n" },
	})
	checkpoints.undoAll()
	assert.equal(readFileSync(join(root, "src/math.ts"), "utf8"), before)
	assert.equal(existsSync(join(root, "src/extra.ts")), false)
})

/* --------------------------- navigation tools --------------------------- */

test("list_files supports directories, globs and recursion", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root)
	const all = await executor.execute({
		id: "1",
		name: "list_files",
		arguments: { glob: "src/**/*.ts" },
	})
	assert.ok(all.includes("src/math.ts"))
	assert.ok(all.includes("src/index.ts"))
	assert.ok(!all.includes("README.md"))
})

test("find_symbol locates a function definition", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root)
	const result = await executor.execute({
		id: "1",
		name: "find_symbol",
		arguments: { name: "subtract" },
	})
	assert.ok(result.includes("src/math.ts"))
})

test("impact_of reports the modules that import a file", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root)
	const result = await executor.execute({
		id: "1",
		name: "impact_of",
		arguments: { path: "src/math.ts" },
	})
	assert.ok(result.includes("src/index.ts"))
})

test("every declared tool has an implementation", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root)
	for (const definition of builtinToolDefinitions()) {
		const result = await executor.execute({
			id: definition.name,
			name: definition.name,
			arguments: {},
		})
		assert.ok(
			!result.startsWith("ERROR: Unknown tool"),
			`${definition.name} is declared but not implemented`,
		)
	}
})

/* ------------------------------- dry run ------------------------------- */

test("dry-run mode blocks writes and commands but allows reads", async () => {
	const root = makeFixtureProject()
	const { executor } = await makeExecutor(root, { readOnly: true })
	const read = await executor.execute({
		id: "1",
		name: "read_file",
		arguments: { path: "src/math.ts" },
	})
	assert.ok(read.includes("export function add"))

	const write = await executor.execute({
		id: "2",
		name: "write_file",
		arguments: { path: "src/nope.ts", content: "x" },
	})
	assert.ok(/dry-run/i.test(write))
	assert.equal(existsSync(join(root, "src/nope.ts")), false)

	const command = await executor.execute({
		id: "3",
		name: "run_terminal",
		arguments: { command: "echo hi" },
	})
	assert.ok(/REJECTED|dry-run/i.test(command))
})

/* ---------------------------- indexer extras ---------------------------- */

test("IgnoreMatcher understands gitignore-style rules", () => {
	const matcher = new IgnoreMatcher([
		"# comment",
		"build/",
		"*.log",
		"!keep.log",
		"/root-only.txt",
	])
	assert.equal(matcher.ignores("build", true), true)
	assert.equal(matcher.ignores("debug.log", false), true)
	assert.equal(matcher.ignores("keep.log", false), false)
	assert.equal(matcher.ignores("root-only.txt", false), true)
	assert.equal(matcher.ignores("src/root-only.txt", false), false)
})

test(".openforgeignore keeps files out of the index", () => {
	const root = makeFixtureProject()
	mkdirSync(join(root, "generated"), { recursive: true })
	writeFileSync(join(root, "generated", "huge.ts"), "export const gen = 1\n")
	writeFileSync(join(root, ".openforgeignore"), "generated/\n")
	const indexer = new ProjectIndexer(root)
	indexer.index()
	assert.ok(!indexer.files.some((f) => f.path.startsWith("generated/")))
})

test("searchCode does not crash on an invalid regular expression", () => {
	const root = makeFixtureProject()
	const indexer = new ProjectIndexer(root)
	indexer.index()
	const results = indexer.searchCode("add(")
	assert.ok(Array.isArray(results))
})

test("findSymbol and dependents work on the index", () => {
	const root = makeFixtureProject()
	const indexer = new ProjectIndexer(root)
	indexer.index()
	assert.ok(indexer.findSymbol("add").length > 0)
	assert.deepEqual(indexer.dependents("src/math.ts"), ["src/index.ts"])
})

/* ----------------------------- usage & cost ----------------------------- */

test("usage is recorded and priced", async () => {
	const storage = await createStorage(":memory:")
	const session = storage.createSession("/tmp/x", "test")
	storage.recordUsage({
		sessionId: session.id,
		provider: "openai",
		model: "gpt-4o-mini",
		inputTokens: 1000,
		outputTokens: 500,
	})
	const records = storage.getUsage(session.id)
	assert.equal(records.length, 1)
	assert.equal(records[0].inputTokens, 1000)
	assert.ok(estimateCost("openai", "gpt-4o-mini", records[0]) > 0)
	assert.equal(estimateCost("ollama", "qwen2.5-coder:7b", records[0]), 0)
	assert.ok(formatUsd(0.0123).startsWith("$"))
	assert.ok(approximateTokens("hello world") > 0)
})

/* -------------------------------- config -------------------------------- */

test("normalizeConfig repairs invalid values", () => {
	const repaired = normalizeConfig({
		...DEFAULT_CONFIG,
		// deliberately broken values, as if hand-edited
		provider: "gpt5" as never,
		model: "",
		maxIterations: 0,
		temperature: 12,
		ollamaBaseUrl: "http://localhost:11434/",
	})
	assert.equal(repaired.provider, DEFAULT_CONFIG.provider)
	assert.ok(repaired.model.length > 0)
	assert.equal(repaired.maxIterations, 1)
	assert.equal(repaired.temperature, 2)
	assert.equal(repaired.ollamaBaseUrl, "http://localhost:11434")
})
