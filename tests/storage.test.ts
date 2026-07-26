import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createStorage } from "../src/core/storage/database.js"

test("storage backend initializes (sqlite preferred, json fallback)", async () => {
	const storage = await createStorage(":memory:")
	assert.ok(["sqlite", "json"].includes(storage.backend))
	storage.close()
})

test("sessions, messages and audit entries round-trip", async () => {
	const storage = await createStorage(":memory:")
	const session = storage.createSession("/tmp/project", "my session")
	assert.ok(session.id)

	storage.addMessage(session.id, "user", "add a function")
	storage.addMessage(session.id, "assistant", "working on it", '[{"name":"read_file"}]')
	const messages = storage.getMessages(session.id)
	assert.equal(messages.length, 2)
	assert.equal(messages[0].role, "user")
	assert.equal(messages[1].toolCalls, '[{"name":"read_file"}]')

	storage.logAction(session.id, "run_terminal", "npm test", true)
	storage.logAction(session.id, "file_write", "../escape", false)
	const audit = storage.getAuditLog(session.id)
	assert.equal(audit.length, 2)
	assert.equal(audit[0].approved, true)
	assert.equal(audit[1].approved, false)

	assert.equal(storage.listSessions()[0].id, session.id)
	storage.close()
})

test("data persists across reopen on disk", async () => {
	const dbPath = join(mkdtempSync(join(tmpdir(), "openforge-db-")), "test.db")
	const first = await createStorage(dbPath)
	const session = first.createSession("/p", "persisted")
	first.addMessage(session.id, "user", "hello")
	first.close()

	const second = await createStorage(dbPath)
	const sessions = second.listSessions()
	assert.equal(sessions.length, 1)
	assert.equal(second.getMessages(sessions[0].id)[0].content, "hello")
	second.close()
})
