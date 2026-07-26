/**
 * AuthService: registration, sign-in and guest mode.
 *
 * Flows:
 *  - Register: email + password -> verification code emailed -> confirm -> signed in
 *  - Password sign-in: email + password checked -> confirmation code emailed (2FA) -> confirm
 *  - Code sign-in (passwordless): email -> code emailed -> confirm (creates the account on first use)
 *  - OAuth: Google (Gmail) / Microsoft (Outlook) / Apple ID via system browser (PKCE)
 *  - Guest: no account; only local providers (Ollama) are available.
 *
 * When SMTP is not configured, codes are returned as `devCode` and shown in
 * the UI / CLI with an explicit "dev mode" label instead of being emailed.
 */
import { randomUUID } from "node:crypto"
import type { Mailer } from "./mailer.js"
import { hashSecret, needsRehash, randomCode, verifySecret } from "./crypto.js"
import { oauthSignIn, OAUTH_ENDPOINTS, type OAuthClientConfig, type OAuthProviderId } from "./oauth.js"
import { RateLimitError, type AuthStore, type UserRecord } from "./store.js"

export interface PublicUser {
	id: string
	email: string
	name?: string
	oauthProviders: string[]
}

export type AuthState =
	| { status: "signed_out" }
	| { status: "guest" }
	| { status: "signed_in"; user: PublicUser }

export interface CodeStepResult {
	ok: boolean
	error?: string
	/** Present only in dev mode (no SMTP): show this code to the user. */
	devCode?: string
	message?: string
}

export interface AuthOptions {
	oauthClients?: Partial<Record<OAuthProviderId, OAuthClientConfig>>
	openUrl?: (url: string) => void
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const MAX_EMAIL_LENGTH = 254
export const MAX_PASSWORD_LENGTH = 200
export const MIN_PASSWORD_LENGTH = 8
/** Local brute-force protection for password sign-in. */
export const MAX_PASSWORD_ATTEMPTS = 5
export const PASSWORD_LOCKOUT_MS = 15 * 60 * 1000

/**
 * One message for every failure mode of sign-in. Distinct errors ("Unknown
 * email" vs. "Incorrect password") let anyone enumerate which addresses have
 * an account on this machine.
 */
const GENERIC_LOGIN_ERROR =
	"Incorrect email or password. Check your details, or use a sign-in code."

function normalizeEmail(email: unknown): string {
	return typeof email === "string" ? email.trim().toLowerCase() : ""
}

function isValidEmail(email: string): boolean {
	return (
		email.length > 0 &&
		email.length <= MAX_EMAIL_LENGTH &&
		// Header-injection characters must never reach the mailer.
		!/[\r\n\0,;<>"\\]/.test(email) &&
		EMAIL_RE.test(email)
	)
}

/**
 * Dev mode leaks one-time codes to whoever can see the UI/CLI output. It stays
 * available for local development but can be switched off for real use.
 */
function devCodesEnabled(): boolean {
	return process.env.OPENFORGE_DISABLE_DEV_CODES !== "1"
}

function toPublic(user: UserRecord): PublicUser {
	return { id: user.id, email: user.email, name: user.name, oauthProviders: user.oauthProviders }
}

export class AuthService {
	/** email -> failed password attempts, kept in memory only. */
	private readonly passwordAttempts = new Map<string, { count: number; until: number }>()

	constructor(
		private readonly store: AuthStore,
		private readonly mailer: Mailer,
		private readonly options: AuthOptions = {},
	) {}

	state(): AuthState {
		const user = this.store.currentUser()
		if (user) return { status: "signed_in", user: toPublic(user) }
		if (this.store.isGuest()) return { status: "guest" }
		return { status: "signed_out" }
	}

	continueAsGuest(): AuthState {
		this.store.setGuest(true)
		return this.state()
	}

	logout(): AuthState {
		this.store.logout()
		this.store.setGuest(false)
		return this.state()
	}

	private throttleKey(email: string): { count: number; until: number } {
		const existing = this.passwordAttempts.get(email)
		if (existing && existing.until > Date.now()) return existing
		const fresh = { count: 0, until: 0 }
		this.passwordAttempts.set(email, fresh)
		return fresh
	}

	private recordFailure(email: string): void {
		const entry = this.throttleKey(email)
		entry.count += 1
		if (entry.count >= MAX_PASSWORD_ATTEMPTS)
			entry.until = Date.now() + PASSWORD_LOCKOUT_MS
	}

	private async sendCode(
		email: string,
		purpose: "register" | "login" | "2fa",
		subject: string,
		payload?: Record<string, string>,
	): Promise<CodeStepResult> {
		const code = randomCode()
		try {
			this.store.setCode(email, purpose, code, payload)
		} catch (error) {
			if (error instanceof RateLimitError) return { ok: false, error: error.message }
			throw error
		}
		const { delivered } = await this.mailer.send(
			email,
			subject,
			`Your OpenForge code: ${code}\n\nIt expires in 10 minutes. If you didn't request it, ignore this email.`,
		)
		if (delivered) return { ok: true, message: "Code sent. Check your inbox." }
		if (!devCodesEnabled())
			return {
				ok: false,
				error:
					"Email delivery failed and dev codes are disabled. Configure SMTP in Settings.",
			}
		return {
			ok: true,
			devCode: code,
			message: "SMTP is not configured — dev mode: the code is shown below.",
		}
	}

	// ---- registration: email + password + verification code ----

	async register(email: string, password: string): Promise<CodeStepResult> {
		const normalized = normalizeEmail(email)
		if (!isValidEmail(normalized))
			return { ok: false, error: "Enter a valid email address." }
		if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH)
			return {
				ok: false,
				error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
			}
		if (password.length > MAX_PASSWORD_LENGTH)
			return {
				ok: false,
				error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`,
			}
		const existing = this.store.getUserByEmail(normalized)
		if (existing?.verified)
			// Do not confirm that the address exists: reply exactly as for a new one.
			return {
				ok: true,
				message:
					"If that address can be registered, a code is on its way. Check your inbox.",
			}
		const { hash, salt } = hashSecret(password)
		return this.sendCode(normalized, "register", "Confirm your OpenForge registration", {
			passwordHash: hash,
			passwordSalt: salt,
		})
	}

	confirmRegister(email: string, code: string): { ok: boolean; error?: string; state?: AuthState } {
		const result = this.store.consumeCode(email, "register", code)
		if (!result.ok) return { ok: false, error: result.error }
		const existing = this.store.getUserByEmail(email)
		const user: UserRecord = {
			id: existing?.id ?? randomUUID(),
			email: email.trim().toLowerCase(),
			passwordHash: result.payload?.passwordHash,
			passwordSalt: result.payload?.passwordSalt,
			verified: true,
			oauthProviders: existing?.oauthProviders ?? [],
			createdAt: existing?.createdAt ?? new Date().toISOString(),
		}
		this.store.upsertUser(user)
		this.store.createSession(user.id)
		return { ok: true, state: this.state() }
	}

	// ---- password sign-in with emailed confirmation code (2FA) ----

	async loginWithPassword(email: string, password: string): Promise<CodeStepResult> {
		const normalized = normalizeEmail(email)
		if (!isValidEmail(normalized) || typeof password !== "string" || !password)
			return { ok: false, error: GENERIC_LOGIN_ERROR }
		const throttle = this.throttleKey(normalized)
		if (throttle.until > Date.now()) {
			const minutes = Math.ceil((throttle.until - Date.now()) / 60_000)
			return {
				ok: false,
				error: `Too many failed attempts. Try again in ${minutes} minute(s).`,
			}
		}
		const user = this.store.getUserByEmail(normalized)
		if (!user?.verified || !user.passwordHash || !user.passwordSalt) {
			// Spend comparable time even for unknown accounts so response timing
			// does not reveal whether the address exists.
			const { hash, salt } = hashSecret(password)
			verifySecret(password, salt, hash)
			this.recordFailure(normalized)
			return { ok: false, error: GENERIC_LOGIN_ERROR }
		}
		if (!verifySecret(password, user.passwordSalt, user.passwordHash)) {
			this.recordFailure(normalized)
			return { ok: false, error: GENERIC_LOGIN_ERROR }
		}
		this.passwordAttempts.delete(normalized)
		// Transparently upgrade hashes created by older, weaker parameters.
		if (needsRehash(user.passwordHash)) {
			const { hash, salt } = hashSecret(password)
			this.store.upsertUser({ ...user, passwordHash: hash, passwordSalt: salt })
		}
		return this.sendCode(normalized, "2fa", "Your OpenForge sign-in code")
	}

	confirmLogin(email: string, code: string): { ok: boolean; error?: string; state?: AuthState } {
		const result = this.store.consumeCode(email, "2fa", code)
		if (!result.ok) return { ok: false, error: result.error }
		const user = this.store.getUserByEmail(email)
		if (!user) return { ok: false, error: "Account not found." }
		this.store.createSession(user.id)
		return { ok: true, state: this.state() }
	}

	// ---- passwordless: any email + one-time code ----

	async requestLoginCode(email: string): Promise<CodeStepResult> {
		const normalized = normalizeEmail(email)
		if (!isValidEmail(normalized))
			return { ok: false, error: "Enter a valid email address." }
		return this.sendCode(normalized, "login", "Your OpenForge sign-in code")
	}

	loginWithCode(email: string, code: string): { ok: boolean; error?: string; state?: AuthState } {
		const result = this.store.consumeCode(email, "login", code)
		if (!result.ok) return { ok: false, error: result.error }
		let user = this.store.getUserByEmail(email)
		if (!user) {
			user = {
				id: randomUUID(),
				email: email.trim().toLowerCase(),
				verified: true,
				oauthProviders: [],
				createdAt: new Date().toISOString(),
			}
		} else {
			user.verified = true
		}
		this.store.upsertUser(user)
		this.store.createSession(user.id)
		return { ok: true, state: this.state() }
	}

	// ---- OAuth: Google / Microsoft / Apple ----

	async loginWithOAuth(provider: OAuthProviderId): Promise<{ ok: boolean; error?: string; state?: AuthState }> {
		const client = this.options.oauthClients?.[provider]
		if (!client?.clientId) {
			return {
				ok: false,
				error: `${OAUTH_ENDPOINTS[provider].name}: no OAuth client id configured. Add it in Settings → Sign-in providers (see docs/PROVIDERS.md).`,
			}
		}
		try {
			const profile = await oauthSignIn(
				provider,
				client,
				this.options.openUrl ?? (() => {}),
			)
			const existing = this.store.getUserByEmail(profile.email)
			const user: UserRecord = existing ?? {
				id: randomUUID(),
				email: profile.email,
				verified: true,
				oauthProviders: [],
				createdAt: new Date().toISOString(),
			}
			user.verified = true
			user.name = user.name ?? profile.name
			if (!user.oauthProviders.includes(provider)) user.oauthProviders.push(provider)
			this.store.upsertUser(user)
			this.store.createSession(user.id)
			return { ok: true, state: this.state() }
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) }
		}
	}
}
