/**
 * Checkpoints & undo.
 *
 * Every file mutation the agent performs is snapshotted *before* it
 * happens, so any change (or a whole run) can be rolled back with a
 * single command. Snapshots live outside the project (in the OpenForge
 * home directory), so they never pollute the user's repository and they
 * survive across CLI invocations and app restarts.
 */
import { createHash, randomBytes } from "node:crypto"
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { globalConfigDir } from "../config.js"

export interface CheckpointEntry {
	id: string
	createdAt: string
	/** Project-relative path with "/" separators. */
	path: string
	/** Tool that produced the change (write_file, edit_file, ...). */
	action: string
	/** Content before the change; null means "the file did not exist". */
	before: string | null
	/** True when the file was too large to snapshot (cannot be restored). */
	tooLarge?: boolean
}

export interface RestoreResult {
	restored: string[]
	deleted: string[]
	failed: Array<{ path: string; error: string }>
}

/** Files bigger than this are not snapshotted (they are recorded as unrestorable). */
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
/** Keep the history bounded so the journal never grows without limit. */
const MAX_ENTRIES = 200

function emptyResult(): RestoreResult {
	return { restored: [], deleted: [], failed: [] }
}

/** Shape check for one journal entry loaded from disk. */
function isValidEntry(value: unknown): value is CheckpointEntry {
	if (!value || typeof value !== "object") return false
	const entry = value as Record<string, unknown>
	return (
		typeof entry.id === "string" &&
		typeof entry.createdAt === "string" &&
		typeof entry.path === "string" &&
		entry.path.length > 0 &&
		typeof entry.action === "string" &&
		(entry.before === null || typeof entry.before === "string")
	)
}

export class CheckpointManager {
	readonly root: string
	/** Journal file path, or null for an in-memory (test) manager. */
	readonly journalPath: string | null
	private entries: CheckpointEntry[] = []

	constructor(
		projectRoot: string,
		options: { persist?: boolean; journalPath?: string } = {},
	) {
		this.root = resolve(projectRoot)
		const persist = options.persist ?? true
		if (!persist) {
			this.journalPath = null
		} else if (options.journalPath) {
			this.journalPath = options.journalPath
		} else {
			const key = createHash("sha256")
				.update(this.root)
				.digest("hex")
				.slice(0, 16)
			this.journalPath = join(globalConfigDir(), "checkpoints", `${key}.json`)
		}
		this.load()
	}

	private load(): void {
		if (!this.journalPath || !existsSync(this.journalPath)) return
		try {
			const parsed = JSON.parse(readFileSync(this.journalPath, "utf8")) as {
				root?: string
				entries?: CheckpointEntry[]
			}
			// The journal lives in the shared OpenForge home directory and is keyed
			// by a hash of the project root. Never trust its contents: a tampered
			// journal could make "undo" write attacker-supplied content anywhere on
			// disk, or restore another project's files.
			if (typeof parsed.root === "string" && resolve(parsed.root) !== this.root) {
				this.entries = []
				return
			}
			if (Array.isArray(parsed.entries))
				this.entries = parsed.entries
					.filter(isValidEntry)
					.filter((entry) => this.isInsideRoot(entry.path))
					.slice(-MAX_ENTRIES)
		} catch {
			/* corrupted journal: start fresh rather than crashing the agent */
		}
	}

	private save(): void {
		if (!this.journalPath) return
		try {
			mkdirSync(dirname(this.journalPath), { recursive: true, mode: 0o700 })
			// Snapshots contain source code, so keep the journal owner-only and
			// write it atomically: a crash mid-write used to corrupt the history.
			const tmp = `${this.journalPath}.${process.pid}.tmp`
			writeFileSync(tmp, JSON.stringify({ root: this.root, entries: this.entries }), {
				encoding: "utf8",
				mode: 0o600,
			})
			renameSync(tmp, this.journalPath)
		} catch {
			/* never let checkpointing break an otherwise valid edit */
		}
	}

	/** True when a journal path really stays inside the project root. */
	private isInsideRoot(relativePath: string): boolean {
		if (typeof relativePath !== "string" || relativePath.length === 0) return false
		if (relativePath.includes("\u0000")) return false
		// Absolute paths, Windows drive letters and UNC paths must never appear.
		if (relativePath.startsWith("/") || /^[a-zA-Z]:/.test(relativePath)) return false
		if (relativePath.startsWith("\\\\")) return false
		const rel = relative(this.root, resolve(this.root, relativePath))
		return rel !== "" && !rel.startsWith("..")
	}

	private toRelative(absolutePath: string): string {
		return relative(this.root, absolutePath).split(sep).join("/")
	}

	/** Snapshot a file immediately before it is created, edited or deleted. */
	record(absolutePath: string, action: string): CheckpointEntry {
		const path = this.toRelative(absolutePath)
		if (!this.isInsideRoot(path))
			throw new Error(
				`Refusing to checkpoint a path outside the project root: ${absolutePath}`,
			)
		let before: string | null = null
		let tooLarge = false
		if (existsSync(absolutePath)) {
			try {
				const stat = lstatSync(absolutePath)
				if (stat.size > MAX_SNAPSHOT_BYTES) {
					tooLarge = true
				} else {
					before = readFileSync(absolutePath, "utf8")
				}
			} catch {
				tooLarge = true
			}
		}
		const entry: CheckpointEntry = {
			id: `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
			createdAt: new Date().toISOString(),
			path,
			action,
			before,
			...(tooLarge ? { tooLarge: true } : {}),
		}
		this.entries.push(entry)
		if (this.entries.length > MAX_ENTRIES)
			this.entries = this.entries.slice(-MAX_ENTRIES)
		this.save()
		return entry
	}

	/** Most recent last. */
	list(): CheckpointEntry[] {
		return [...this.entries]
	}

	get size(): number {
		return this.entries.length
	}

	private restoreEntry(entry: CheckpointEntry, result: RestoreResult): void {
		// Path-traversal guard: "../../.ssh/authorized_keys" in a journal entry
		// used to be joined blindly and written outside the project.
		if (!this.isInsideRoot(entry.path)) {
			result.failed.push({
				path: entry.path,
				error: "checkpoint points outside the project root and was ignored",
			})
			return
		}
		const absolute = resolve(this.root, entry.path)
		try {
			// Refuse to write through a symlink planted after the snapshot.
			if (existsSync(absolute) && lstatSync(absolute).isSymbolicLink()) {
				result.failed.push({
					path: entry.path,
					error: "target is a symlink; refusing to restore through it",
				})
				return
			}
		} catch {
			/* fall through to the normal error handling below */
		}
		if (entry.tooLarge) {
			result.failed.push({
				path: entry.path,
				error: "file was too large to snapshot",
			})
			return
		}
		try {
			if (entry.before === null) {
				if (existsSync(absolute)) rmSync(absolute, { force: true })
				result.deleted.push(entry.path)
			} else {
				mkdirSync(dirname(absolute), { recursive: true })
				writeFileSync(absolute, entry.before, "utf8")
				result.restored.push(entry.path)
			}
		} catch (error) {
			result.failed.push({
				path: entry.path,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}

	/**
	 * Roll back the last `steps` recorded mutations (newest first, so a file
	 * touched several times ends up with its oldest snapshot).
	 */
	undoLast(steps = 1): RestoreResult {
		const result = emptyResult()
		for (let i = 0; i < steps; i++) {
			const entry = this.entries.pop()
			if (!entry) break
			this.restoreEntry(entry, result)
		}
		this.save()
		return result
	}

	/** Roll back every recorded mutation, oldest snapshot wins per file. */
	undoAll(): RestoreResult {
		return this.undoLast(this.entries.length)
	}

	/** Roll back every recorded mutation of one file. */
	undoPath(path: string): RestoreResult {
		const normalized = path.split(sep).join("/").replace(/^\.\//, "")
		const result = emptyResult()
		const target = [...this.entries]
			.reverse()
			.find((e) => e.path === normalized)
		if (!target) {
			result.failed.push({ path: normalized, error: "no checkpoint recorded" })
			return result
		}
		// Restore the oldest snapshot of this file, then drop all of its entries.
		const oldest = this.entries.find((e) => e.path === normalized)
		if (oldest) this.restoreEntry(oldest, result)
		this.entries = this.entries.filter((e) => e.path !== normalized)
		this.save()
		return result
	}

	/** Forget the history (e.g. after the user accepted the changes). */
	clear(): void {
		this.entries = []
		this.save()
	}
}
