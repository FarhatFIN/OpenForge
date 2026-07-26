/**
 * Local persistence: chat sessions, messages and the agent audit log.
 *
 * Primary backend is SQLite via the built-in `node:sqlite` module
 * (Node.js >= 22.5, no native compilation required). When `node:sqlite`
 * is unavailable in the embedding runtime, a JSON-file backend with the
 * same interface is used so the app keeps working.
 */
import {
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
	existsSync,
} from "node:fs"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"

export interface SessionRecord {
	id: string
	projectRoot: string
	title: string
	createdAt: string
}

export interface MessageRecord {
	id: string
	sessionId: string
	role: string
	content: string
	/** JSON-serialized tool calls, when present. */
	toolCalls: string | null
	createdAt: string
}

export interface AuditRecord {
	id: string
	sessionId: string
	action: string
	detail: string
	approved: boolean
	createdAt: string
}

export interface UsageRecord {
	id: string
	sessionId: string
	provider: string
	model: string
	inputTokens: number
	outputTokens: number
	createdAt: string
}

export interface UsageInput {
	sessionId: string
	provider: string
	model: string
	inputTokens: number
	outputTokens: number
}

export interface Storage {
	readonly backend: "sqlite" | "json"
	createSession(projectRoot: string, title: string): SessionRecord
	listSessions(): SessionRecord[]
	addMessage(
		sessionId: string,
		role: string,
		content: string,
		toolCalls?: string | null,
	): MessageRecord
	getMessages(sessionId: string): MessageRecord[]
	logAction(
		sessionId: string,
		action: string,
		detail: string,
		approved: boolean,
	): AuditRecord
	getAuditLog(sessionId?: string): AuditRecord[]
	/** Record token usage for one provider call (powers `openforge stats`). */
	recordUsage(usage: UsageInput): UsageRecord
	getUsage(sessionId?: string): UsageRecord[]
	close(): void
}

const now = () => new Date().toISOString()

/* ------------------------------ SQLite ------------------------------ */

/**
 * Note on ordering: `created_at` is an ISO string with millisecond
 * resolution, so a burst of inserts (an assistant turn plus its tool
 * results) shares a timestamp. Every query therefore breaks ties on
 * `rowid` (insertion order); without it a replayed transcript could come
 * back with tool results before the call that produced them.
 */
type SqliteDatabase = {
	exec(sql: string): void
	prepare(sql: string): {
		run(...params: unknown[]): unknown
		all(...params: unknown[]): unknown[]
	}
	close(): void
}

class SqliteStorage implements Storage {
	readonly backend = "sqlite" as const
	constructor(private db: SqliteDatabase) {
		db.exec(`
			CREATE TABLE IF NOT EXISTS sessions (
				id TEXT PRIMARY KEY,
				project_root TEXT NOT NULL,
				title TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				tool_calls TEXT,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
			CREATE TABLE IF NOT EXISTS audit_log (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				action TEXT NOT NULL,
				detail TEXT NOT NULL,
				approved INTEGER NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id);
			CREATE TABLE IF NOT EXISTS usage (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				provider TEXT NOT NULL,
				model TEXT NOT NULL,
				input_tokens INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id);
		`)
	}

	createSession(projectRoot: string, title: string): SessionRecord {
		const record: SessionRecord = {
			id: randomUUID(),
			projectRoot,
			title,
			createdAt: now(),
		}
		this.db
			.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)")
			.run(record.id, record.projectRoot, record.title, record.createdAt)
		return record
	}

	listSessions(): SessionRecord[] {
		const rows = this.db
			.prepare(
				"SELECT id, project_root, title, created_at FROM sessions ORDER BY created_at DESC, rowid DESC",
			)
			.all() as Array<Record<string, string>>
		return rows.map((r) => ({
			id: r.id,
			projectRoot: r.project_root,
			title: r.title,
			createdAt: r.created_at,
		}))
	}

	addMessage(
		sessionId: string,
		role: string,
		content: string,
		toolCalls: string | null = null,
	): MessageRecord {
		const record: MessageRecord = {
			id: randomUUID(),
			sessionId,
			role,
			content,
			toolCalls,
			createdAt: now(),
		}
		this.db
			.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)")
			.run(
				record.id,
				record.sessionId,
				record.role,
				record.content,
				record.toolCalls,
				record.createdAt,
			)
		return record
	}

	getMessages(sessionId: string): MessageRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
			)
			.all(sessionId) as Array<Record<string, string | null>>
		return rows.map((r) => ({
			id: r.id as string,
			sessionId: r.session_id as string,
			role: r.role as string,
			content: r.content as string,
			toolCalls: r.tool_calls ?? null,
			createdAt: r.created_at as string,
		}))
	}

	logAction(
		sessionId: string,
		action: string,
		detail: string,
		approved: boolean,
	): AuditRecord {
		const record: AuditRecord = {
			id: randomUUID(),
			sessionId,
			action,
			detail,
			approved,
			createdAt: now(),
		}
		this.db
			.prepare("INSERT INTO audit_log VALUES (?, ?, ?, ?, ?, ?)")
			.run(
				record.id,
				record.sessionId,
				record.action,
				record.detail,
				record.approved ? 1 : 0,
				record.createdAt,
			)
		return record
	}

	getAuditLog(sessionId?: string): AuditRecord[] {
		const rows = (
			sessionId
				? this.db
						.prepare(
							"SELECT * FROM audit_log WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
						)
						.all(sessionId)
				: this.db
						.prepare("SELECT * FROM audit_log ORDER BY created_at ASC, rowid ASC")
						.all()
		) as Array<Record<string, string | number | null>>
		return rows.map((r) => ({
			id: r.id as string,
			sessionId: r.session_id as string,
			action: r.action as string,
			detail: r.detail as string,
			approved: r.approved === 1,
			createdAt: r.created_at as string,
		}))
	}

	recordUsage(usage: UsageInput): UsageRecord {
		const record: UsageRecord = {
			id: randomUUID(),
			...usage,
			createdAt: now(),
		}
		this.db
			.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(
				record.id,
				record.sessionId,
				record.provider,
				record.model,
				record.inputTokens,
				record.outputTokens,
				record.createdAt,
			)
		return record
	}

	getUsage(sessionId?: string): UsageRecord[] {
		const rows = (
			sessionId
				? this.db
						.prepare(
							"SELECT * FROM usage WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
						)
						.all(sessionId)
				: this.db.prepare("SELECT * FROM usage ORDER BY created_at ASC, rowid ASC").all()
		) as Array<Record<string, string | number | null>>
		return rows.map((r) => ({
			id: r.id as string,
			sessionId: r.session_id as string,
			provider: r.provider as string,
			model: r.model as string,
			inputTokens: Number(r.input_tokens ?? 0),
			outputTokens: Number(r.output_tokens ?? 0),
			createdAt: r.created_at as string,
		}))
	}

	close(): void {
		this.db.close()
	}
}

/* ---------------------------- JSON fallback ---------------------------- */

interface JsonData {
	sessions: SessionRecord[]
	messages: MessageRecord[]
	audit: AuditRecord[]
	usage: UsageRecord[]
}

/** Exported for tests; production code goes through createStorage(). */
export class JsonStorage implements Storage {
	readonly backend = "json" as const
	private data: JsonData
	private readonly path: string | null
	/** Pending coalesced write, see flush(). */
	private flushTimer: ReturnType<typeof setTimeout> | null = null
	private dirty = false

	constructor(dbPath: string) {
		this.path = dbPath === ":memory:" ? null : `${dbPath}.json`
		this.data = { sessions: [], messages: [], audit: [], usage: [] }
		if (this.path && existsSync(this.path)) {
			try {
				const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<JsonData>
				this.data = {
					sessions: parsed.sessions ?? [],
					messages: parsed.messages ?? [],
					audit: parsed.audit ?? [],
					// Files written by older versions have no usage array.
					usage: parsed.usage ?? [],
				}
			} catch {
				/* corrupted file: start fresh */
			}
		}
	}

	/**
	 * Persist now. Every mutation used to call this directly, which serialised
	 * and rewrote the ENTIRE history for every single message - quadratic work
	 * that made a long session crawl on the fallback backend. Mutations now go
	 * through scheduleFlush(); this is the actual write.
	 */
	private flush(): void {
		if (!this.path) return
		if (this.flushTimer) {
			clearTimeout(this.flushTimer)
			this.flushTimer = null
		}
		if (!this.dirty) return
		this.dirty = false
		mkdirSync(dirname(this.path), { recursive: true })
		// Write to a temp file first: a crash mid-write used to leave behind a
		// truncated JSON file and lose the whole history.
		const tmp = `${this.path}.${process.pid}.tmp`
		writeFileSync(tmp, JSON.stringify(this.data), "utf8")
		renameSync(tmp, this.path)
	}

	/**
	 * Coalesce the writes of one agent turn (an assistant message plus its tool
	 * results arrive within milliseconds) into a single file write. close()
	 * always flushes, and the timer is unref'd so a pending write can never
	 * keep the CLI process alive.
	 */
	private scheduleFlush(): void {
		if (!this.path) return
		this.dirty = true
		if (this.flushTimer) return
		this.flushTimer = setTimeout(() => {
			this.flushTimer = null
			try {
				this.flush()
			} catch {
				/* keep the data in memory; close() will try again */
			}
		}, 50)
		this.flushTimer.unref?.()
	}

	createSession(projectRoot: string, title: string): SessionRecord {
		const record: SessionRecord = {
			id: randomUUID(),
			projectRoot,
			title,
			createdAt: now(),
		}
		this.data.sessions.push(record)
		this.scheduleFlush()
		return record
	}

	listSessions(): SessionRecord[] {
		return [...this.data.sessions].sort((a, b) =>
			b.createdAt.localeCompare(a.createdAt),
		)
	}

	addMessage(
		sessionId: string,
		role: string,
		content: string,
		toolCalls: string | null = null,
	): MessageRecord {
		const record: MessageRecord = {
			id: randomUUID(),
			sessionId,
			role,
			content,
			toolCalls,
			createdAt: now(),
		}
		this.data.messages.push(record)
		this.scheduleFlush()
		return record
	}

	getMessages(sessionId: string): MessageRecord[] {
		// Match the SQLite backend, which orders by creation time.
		return this.data.messages
			.filter((m) => m.sessionId === sessionId)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	}

	logAction(
		sessionId: string,
		action: string,
		detail: string,
		approved: boolean,
	): AuditRecord {
		const record: AuditRecord = {
			id: randomUUID(),
			sessionId,
			action,
			detail,
			approved,
			createdAt: now(),
		}
		this.data.audit.push(record)
		// The audit log is a security record and is low-volume, so it is written
		// through immediately rather than coalesced: a crash must not be able to
		// erase the trace of what the agent just did.
		this.dirty = true
		this.flush()
		return record
	}

	getAuditLog(sessionId?: string): AuditRecord[] {
		return (
			sessionId
				? this.data.audit.filter((a) => a.sessionId === sessionId)
				: [...this.data.audit]
		).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	}

	recordUsage(usage: UsageInput): UsageRecord {
		const record: UsageRecord = {
			id: randomUUID(),
			...usage,
			createdAt: now(),
		}
		this.data.usage.push(record)
		this.scheduleFlush()
		return record
	}

	getUsage(sessionId?: string): UsageRecord[] {
		return (
			sessionId
				? this.data.usage.filter((u) => u.sessionId === sessionId)
				: [...this.data.usage]
		).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	}

	close(): void {
		this.flush()
	}
}

/* ------------------------------ factory ------------------------------ */

export async function createStorage(
	dbPath: string,
	options: { onFallback?: (reason: string) => void } = {},
): Promise<Storage> {
	try {
		const sqlite = (await import("node:sqlite")) as {
			DatabaseSync: new (path: string) => SqliteDatabase
		}
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true })
		}
		return new SqliteStorage(new sqlite.DatabaseSync(dbPath))
	} catch (error) {
		// Silently swallowing this used to hide real problems (a locked or
		// corrupted database looked like "SQLite is unavailable").
		options.onFallback?.(
			error instanceof Error ? error.message : String(error),
		)
		return new JsonStorage(dbPath)
	}
}
