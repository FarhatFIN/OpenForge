/**
 * Password hashing and code/token generation for the auth module.
 * Uses only node:crypto (scrypt); no dependencies.
 *
 * Hardening applied during the security audit:
 *  - scrypt now runs with explicit, modern cost parameters (N = 32768)
 *    instead of Node's default N = 16384, and the parameters are stored
 *    inside the hash so they can be raised later without locking users out.
 *  - An optional server-side pepper (OPENFORGE_PASSWORD_PEPPER) is mixed in,
 *    so a stolen auth.json alone is not enough to run an offline attack.
 *  - `verifySecret` never throws on malformed input and always compares in
 *    constant time (a malformed stored hash used to throw and leak the
 *    difference between "unknown user" and "corrupt record").
 *  - `hashToken` lets the store persist session tokens as digests instead of
 *    plaintext bearer tokens.
 */
import {
	createHash,
	randomBytes,
	randomInt,
	scryptSync,
	timingSafeEqual,
} from "node:crypto"

export interface PasswordHash {
	hash: string
	salt: string
}

/** Current scrypt cost. Bump `N` to strengthen; old hashes upgrade on login. */
export const SCRYPT_PARAMS = { N: 32_768, r: 8, p: 1, keylen: 64 } as const

function pepper(): string {
	const value = process.env.OPENFORGE_PASSWORD_PEPPER
	return typeof value === "string" ? value : ""
}

function derive(
	secret: string,
	salt: string,
	params: { N: number; r: number; p: number; keylen: number },
): Buffer {
	return scryptSync(`${secret}${pepper()}`, salt, params.keylen, {
		N: params.N,
		r: params.r,
		p: params.p,
		// scrypt needs ~128 * N * r bytes; give it headroom or Node throws.
		maxmem: 256 * params.N * params.r,
	})
}

/** Hash a password (or any secret). Returns a self-describing hash string. */
export function hashSecret(secret: string, salt?: string): PasswordHash {
	if (typeof secret !== "string" || secret.length === 0)
		throw new Error("Cannot hash an empty secret.")
	const actualSalt = salt ?? randomBytes(16).toString("hex")
	const digest = derive(secret, actualSalt, SCRYPT_PARAMS).toString("hex")
	const { N, r, p } = SCRYPT_PARAMS
	return { hash: `scrypt$${N}$${r}$${p}$${digest}`, salt: actualSalt }
}

interface ParsedHash {
	N: number
	r: number
	p: number
	digest: string
	legacy: boolean
}

function parseHash(storedHash: string): ParsedHash | null {
	if (typeof storedHash !== "string" || storedHash.length === 0) return null
	if (!storedHash.startsWith("scrypt$")) {
		// Legacy format: bare hex digest produced with Node's default cost.
		if (!/^[0-9a-f]+$/i.test(storedHash)) return null
		return { N: 16_384, r: 8, p: 1, digest: storedHash, legacy: true }
	}
	const [, n, r, p, digest] = storedHash.split("$")
	if (!digest || !/^[0-9a-f]+$/i.test(digest)) return null
	const parsed = { N: Number(n), r: Number(r), p: Number(p), digest, legacy: false }
	if (!Number.isFinite(parsed.N) || !Number.isFinite(parsed.r) || !Number.isFinite(parsed.p))
		return null
	// Refuse absurd parameters from a tampered auth.json (memory-exhaustion DoS).
	if (parsed.N > 1 << 20 || parsed.r > 32 || parsed.p > 16) return null
	return parsed
}

/** True when a stored hash uses an outdated format or cost. */
export function needsRehash(storedHash: string): boolean {
	const parsed = parseHash(storedHash)
	if (!parsed) return true
	return parsed.legacy || parsed.N < SCRYPT_PARAMS.N
}

/** Constant-time password check. Never throws. */
export function verifySecret(
	secret: string,
	salt: string,
	expectedHash: string,
): boolean {
	const parsed = parseHash(expectedHash)
	if (!parsed || typeof secret !== "string" || typeof salt !== "string") return false
	try {
		const expected = Buffer.from(parsed.digest, "hex")
		const actual = derive(secret, salt, {
			N: parsed.N,
			r: parsed.r,
			p: parsed.p,
			keylen: expected.length,
		})
		return actual.length === expected.length && timingSafeEqual(actual, expected)
	} catch {
		return false
	}
}

/** 6-digit one-time code (e.g. "042917"), from a CSPRNG. */
export function randomCode(): string {
	return String(randomInt(0, 1_000_000)).padStart(6, "0")
}

/** Opaque session token (256 bits). */
export function randomToken(): string {
	return randomBytes(32).toString("hex")
}

/**
 * Digest used to persist session tokens. The store keeps only the hash, so a
 * leaked auth.json cannot be replayed as a live session.
 */
export function hashToken(token: string): string {
	return createHash("sha256").update(String(token), "utf8").digest("hex")
}

/**
 * Constant-time string comparison that does not leak length. Empty values are
 * always rejected so a missing state/nonce can never compare equal.
 */
export function safeEqual(a: string, b: string): boolean {
	if (typeof a !== "string" || typeof b !== "string") return false
	if (a.length === 0 || b.length === 0) return false
	const left = createHash("sha256").update(a, "utf8").digest()
	const right = createHash("sha256").update(b, "utf8").digest()
	return timingSafeEqual(left, right)
}
