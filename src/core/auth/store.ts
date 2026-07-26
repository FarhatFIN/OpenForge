/**
 * Local account storage: users, sessions and one-time codes.
 * Stored as JSON in ~/.openforge/auth.json (chmod 600).
 * One-time codes are stored hashed, like passwords.
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { globalConfigDir } from "../config.js"
import { hashSecret, hashToken, randomToken, safeEqual, verifySecret } from "./crypto.js"

export interface UserRecord {
	id: string
	email: string
	name?: string
	passwordHash?: string
	passwordSalt?: string
	verified: boolean
	oauthProviders: string[]
	createdAt: string
}

/** Returned to the caller once, at creation time. */
export interface SessionRecord {
	token: string
	userId: string
	createdAt: string
	expiresAt: string
}

/**
 * What is actually persisted. Only the SHA-256 of the token is stored, so a
 * leaked auth.json can no longer be replayed as a live session (the file used
 * to contain plaintext bearer tokens).
 */
interface StoredSession {
	tokenHash: string
	userId: string
	createdAt: string
	expiresAt: string
}

export type CodePurpose = "register" | "login" | "2fa"

interface PendingCode {
	email: string
	purpose: CodePurpose
	codeHash: string
	codeSalt: string
	expiresAt: string
	attempts: number
	/** When this code was issued (used for resend throttling). */
	issuedAt?: string
	/** Timestamps of recent issues for this email+purpose (rate limiting). */
	history?: string[]
	/** Extra data applied when the code is consumed (e.g. pending password hash). */
	payload?: Record<string, string>
}

interface AuthData {
	users: UserRecord[]
	sessions: StoredSession[]
	codes: PendingCode[]
	/** Hash of the active session token, never the token itself. */
	currentSession?: string | null
	guest?: boolean
}

/** Thrown when a caller asks for codes faster than the limits allow. */
export class RateLimitError extends Error {
	constructor(
		message: string,
		readonly retryAfterMs: number,
	) {
		super(message)
		this.name = "RateLimitError"
	}
}

const EMPTY: AuthData = { users: [], sessions: [], codes: [] }
const SESSION_DAYS = 30
const CODE_TTL_MS = 10 * 60 * 1000
const MAX_CODE_ATTEMPTS = 5
/** Anti-abuse limits for one-time codes (mail bombing / brute force). */
export const CODE_RESEND_INTERVAL_MS = 30_000
export const MAX_CODES_PER_WINDOW = 5
export const CODE_WINDOW_MS = 60 * 60 * 1000

export class AuthStore {
	constructor(private readonly path: string = join(globalConfigDir(), "auth.json")) {}

	private read(): AuthData {
		if (!existsSync(this.path)) return structuredClone(EMPTY)
		try {
			return { ...structuredClone(EMPTY), ...JSON.parse(readFileSync(this.path, "utf8")) }
		} catch {
			return structuredClone(EMPTY)
		}
	}

	private write(data: AuthData): void {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
		try {
			chmodSync(dirname(this.path), 0o700)
		} catch {
			/* best effort */
		}
		// Write to a private temp file and rename: the previous version could
		// leave a truncated (or briefly world-readable) auth.json behind.
		const tmp = `${this.path}.${process.pid}.tmp`
		writeFileSync(tmp, JSON.stringify(data, null, "\t"), {
			encoding: "utf8",
			mode: 0o600,
		})
		renameSync(tmp, this.path)
		try {
			chmodSync(this.path, 0o600)
		} catch {
			/* not supported on some Windows filesystems */
		}
	}

	// ---- users ----

	getUserByEmail(email: string): UserRecord | undefined {
		const normalized = email.trim().toLowerCase()
		return this.read().users.find((u) => u.email === normalized)
	}

	upsertUser(user: UserRecord): UserRecord {
		const data = this.read()
		user.email = user.email.trim().toLowerCase()
		const index = data.users.findIndex((u) => u.id === user.id || u.email === user.email)
		if (index >= 0) data.users[index] = { ...data.users[index], ...user }
		else data.users.push(user)
		this.write(data)
		return user
	}

	// ---- sessions ----

	createSession(userId: string): SessionRecord {
		const data = this.read()
		const now = Date.now()
		const token = randomToken()
		const session: SessionRecord = {
			token,
			userId,
			createdAt: new Date(now).toISOString(),
			expiresAt: new Date(now + SESSION_DAYS * 86_400_000).toISOString(),
		}
		data.sessions = data.sessions.filter((s) => new Date(s.expiresAt).getTime() > now)
		data.sessions.push({
			tokenHash: hashToken(token),
			userId,
			createdAt: session.createdAt,
			expiresAt: session.expiresAt,
		})
		data.currentSession = hashToken(token)
		data.guest = false
		this.write(data)
		return session
	}

	/** The signed-in user for the current session, if any and not expired. */
	currentUser(): UserRecord | null {
		const data = this.read()
		if (!data.currentSession) return null
		const session = data.sessions.find((s) =>
			safeEqual(s.tokenHash, data.currentSession ?? ""),
		)
		if (!session || new Date(session.expiresAt).getTime() < Date.now()) return null
		return data.users.find((u) => u.id === session.userId) ?? null
	}

	logout(): void {
		const data = this.read()
		data.sessions = data.sessions.filter(
			(s) => !safeEqual(s.tokenHash, data.currentSession ?? ""),
		)
		data.currentSession = null
		this.write(data)
	}

	/** Resolve a bearer token to its user, without trusting the current session. */
	userForToken(token: string): UserRecord | null {
		if (typeof token !== "string" || token.length === 0) return null
		const data = this.read()
		const digest = hashToken(token)
		const session = data.sessions.find((s) => safeEqual(s.tokenHash, digest))
		if (!session || new Date(session.expiresAt).getTime() < Date.now()) return null
		return data.users.find((u) => u.id === session.userId) ?? null
	}

	// ---- guest mode ----

	setGuest(guest: boolean): void {
		const data = this.read()
		data.guest = guest
		if (guest) data.currentSession = null
		this.write(data)
	}

	isGuest(): boolean {
		return this.read().guest === true
	}

	// ---- one-time codes ----

	setCode(
		email: string,
		purpose: CodePurpose,
		code: string,
		payload?: Record<string, string>,
	): void {
		const data = this.read()
		const normalized = email.trim().toLowerCase()
		const now = Date.now()
		const previous = data.codes.find(
			(c) => c.email === normalized && c.purpose === purpose,
		)
		// Rate limiting: without it, anyone could use this endpoint to mail-bomb
		// an address and to keep resetting the attempt counter for free.
		const history = (previous?.history ?? [])
			.map((value) => new Date(value).getTime())
			.filter((value) => Number.isFinite(value) && now - value < CODE_WINDOW_MS)
		const lastIssued = previous?.issuedAt ? new Date(previous.issuedAt).getTime() : 0
		if (lastIssued && now - lastIssued < CODE_RESEND_INTERVAL_MS)
			throw new RateLimitError(
				"A code was just sent. Wait a moment before requesting another one.",
				CODE_RESEND_INTERVAL_MS - (now - lastIssued),
			)
		if (history.length >= MAX_CODES_PER_WINDOW)
			throw new RateLimitError(
				"Too many codes requested for this address. Try again later.",
				CODE_WINDOW_MS - (now - Math.min(...history)),
			)
		const { hash, salt } = hashSecret(code)
		// Drop this email's old code plus anything already expired.
		data.codes = data.codes.filter(
			(c) =>
				!(c.email === normalized && c.purpose === purpose) &&
				new Date(c.expiresAt).getTime() > now,
		)
		data.codes.push({
			email: normalized,
			purpose,
			codeHash: hash,
			codeSalt: salt,
			expiresAt: new Date(now + CODE_TTL_MS).toISOString(),
			attempts: 0,
			issuedAt: new Date(now).toISOString(),
			history: [...history.map((value) => new Date(value).toISOString()), new Date(now).toISOString()],
			payload,
		})
		this.write(data)
	}

	consumeCode(
		email: string,
		purpose: CodePurpose,
		code: string,
	): { ok: boolean; error?: string; payload?: Record<string, string> } {
		const data = this.read()
		const normalized = email.trim().toLowerCase()
		const pending = data.codes.find((c) => c.email === normalized && c.purpose === purpose)
		if (!pending) return { ok: false, error: "No code was requested for this email." }
		if (new Date(pending.expiresAt).getTime() < Date.now()) {
			data.codes = data.codes.filter((c) => c !== pending)
			this.write(data)
			return { ok: false, error: "The code has expired. Request a new one." }
		}
		if (pending.attempts >= MAX_CODE_ATTEMPTS) {
			data.codes = data.codes.filter((c) => c !== pending)
			this.write(data)
			return { ok: false, error: "Too many attempts. Request a new code." }
		}
		if (!verifySecret(code.trim(), pending.codeSalt, pending.codeHash)) {
			pending.attempts += 1
			this.write(data)
			return { ok: false, error: "Incorrect code." }
		}
		const payload = pending.payload
		data.codes = data.codes.filter((c) => c !== pending)
		this.write(data)
		return { ok: true, payload }
	}
}
