/**
 * OAuth 2.0 sign-in for native apps: Authorization Code + PKCE with a
 * loopback redirect (RFC 8252). Opens the system browser, receives the
 * code on 127.0.0.1, exchanges it for tokens, and reads the user's email
 * from the ID token / userinfo endpoint. No client secret is required for
 * Google and Microsoft public clients; Apple additionally requires a
 * registered Services ID and a client secret (see docs/PROVIDERS.md).
 */
import { createHash, randomBytes } from "node:crypto"
import { safeEqual } from "./crypto.js"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

export type OAuthProviderId = "google" | "microsoft" | "apple"

export interface OAuthClientConfig {
	clientId: string
	/** Only needed for Apple (and any provider that rejects public clients). */
	clientSecret?: string
}

export interface OAuthProfile {
	email: string
	name?: string
	subject: string
	provider: OAuthProviderId
}

interface Endpoints {
	name: string
	authUrl: string
	tokenUrl: string
	scope: string
	/** Accepted `iss` claim values of the ID token. */
	issuers: string[]
}

export const OAUTH_ENDPOINTS: Record<OAuthProviderId, Endpoints> = {
	google: {
		name: "Google (Gmail)",
		authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		scope: "openid email profile",
		issuers: ["https://accounts.google.com", "accounts.google.com"],
	},
	microsoft: {
		name: "Microsoft (Outlook)",
		authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
		scope: "openid email profile",
		issuers: ["https://login.microsoftonline.com/", "https://sts.windows.net/"],
	},
	apple: {
		name: "Apple ID",
		authUrl: "https://appleid.apple.com/auth/authorize",
		tokenUrl: "https://appleid.apple.com/auth/token",
		scope: "name email",
		issuers: ["https://appleid.apple.com"],
	},
}

/** Decode a JWT payload without verifying the signature (tokens arrive over TLS directly from the provider's token endpoint). */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
	const part = jwt.split(".")[1]
	if (!part) return {}
	try {
		return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>
	} catch {
		return {}
	}
}

/**
 * Validate the ID token claims: audience (this client), issuer (the real
 * provider), expiry, and the nonce generated for this exact attempt.
 * Without these checks a token minted for a different application - or an
 * old, replayed token - was accepted as a valid sign-in.
 */
export function validateIdTokenClaims(
	claims: Record<string, unknown>,
	expected: { clientId: string; issuers: string[]; nonce: string },
	now: number = Date.now(),
): void {
	const audience = claims.aud
	const audiences = Array.isArray(audience)
		? audience.map(String)
		: [String(audience ?? "")]
	if (!audiences.includes(expected.clientId))
		throw new Error("ID token was issued for a different application (aud mismatch).")

	const issuer = typeof claims.iss === "string" ? claims.iss : ""
	if (!expected.issuers.some((allowed) => issuer.startsWith(allowed)))
		throw new Error(`ID token has an unexpected issuer: "${issuer}".`)

	const exp = typeof claims.exp === "number" ? claims.exp : 0
	if (!exp || exp * 1000 < now - 60_000) throw new Error("ID token has expired.")

	const iat = typeof claims.iat === "number" ? claims.iat : 0
	if (iat && iat * 1000 > now + 5 * 60_000)
		throw new Error("ID token was issued in the future; clock skew is too large.")

	if (expected.nonce) {
		const nonce = typeof claims.nonce === "string" ? claims.nonce : ""
		if (!safeEqual(nonce, expected.nonce))
			throw new Error("ID token nonce mismatch — possible replay, sign-in aborted.")
	}
}

function pkcePair(): { verifier: string; challenge: string } {
	const verifier = randomBytes(48).toString("base64url")
	const challenge = createHash("sha256").update(verifier).digest("base64url")
	return { verifier, challenge }
}

const FAILURE_HTML = `<!doctype html><meta charset="utf-8"><title>OpenForge</title>
<body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh">
<div style="text-align:center"><h2>Sign-in failed</h2><p>Close this tab and try again in OpenForge.</p></div></body>`

const LANDING_HTML = `<!doctype html><meta charset="utf-8"><title>OpenForge</title>
<body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh">
<div style="text-align:center"><h2>✅ Signed in</h2><p>You can close this tab and return to OpenForge.</p></div></body>`

/**
 * Run the full sign-in flow.
 * @param openUrl Called with the authorization URL; open it in the user's browser.
 */
export async function oauthSignIn(
	provider: OAuthProviderId,
	client: OAuthClientConfig,
	openUrl: (url: string) => void,
	timeoutMs = 300_000,
): Promise<OAuthProfile> {
	const endpoints = OAUTH_ENDPOINTS[provider]
	if (!client.clientId) {
		throw new Error(
			`No OAuth client id configured for ${endpoints.name}. Add it under "oauth" in ~/.openforge/config.json (see docs/PROVIDERS.md).`,
		)
	}
	const { verifier, challenge } = pkcePair()
	const state = randomBytes(32).toString("hex")
	// The nonce binds the ID token to THIS sign-in attempt (replay protection).
	const nonce = randomBytes(32).toString("hex")

	// 1. Loopback server that will receive the redirect.
	const server = createServer()
	await new Promise<void>((resolveListen) =>
		server.listen(0, "127.0.0.1", () => resolveListen()),
	)
	const port = (server.address() as AddressInfo).port
	const redirectUri = `http://127.0.0.1:${port}/callback`

	const codePromise = new Promise<string>((resolve, reject) => {
		let settled = false
		const finish = (fn: () => void) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			// Close the listener exactly once, and only after the response has
			// been flushed. Calling server.close() inside the handler raced with
			// the response and could leave the port bound on error paths.
			server.close(() => undefined)
			fn()
		}
		const timer = setTimeout(
			() => finish(() => reject(new Error("Sign-in timed out. Try again."))),
			timeoutMs,
		)
		server.on("error", (serverError) =>
			finish(() => reject(new Error(`Loopback server failed: ${serverError.message}`))),
		)
		server.on("request", (req, res) => {
			const url = new URL(req.url ?? "/", redirectUri)
			if (url.pathname !== "/callback") {
				res.writeHead(404).end()
				return
			}
			const error = url.searchParams.get("error")
			// Constant-time comparison: a plain !== leaks how much of the state an
			// attacker guessed correctly.
			const stateOk = safeEqual(url.searchParams.get("state") ?? "", state)
			res.writeHead(error || !stateOk ? 400 : 200, {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
				"referrer-policy": "no-referrer",
				"x-frame-options": "DENY",
			})
			res.end(error || !stateOk ? FAILURE_HTML : LANDING_HTML)
			res.on("finish", () => {
				if (error)
					finish(() => reject(new Error(`Provider returned an error: ${error}`)))
				else if (!stateOk)
					finish(() =>
						reject(new Error("State mismatch — possible CSRF, sign-in aborted.")),
					)
				else finish(() => resolve(url.searchParams.get("code") ?? ""))
			})
		})
	})

	// 2. Send the user to the provider.
	const authUrl = new URL(endpoints.authUrl)
	authUrl.searchParams.set("client_id", client.clientId)
	authUrl.searchParams.set("redirect_uri", redirectUri)
	authUrl.searchParams.set("response_type", "code")
	authUrl.searchParams.set("scope", endpoints.scope)
	authUrl.searchParams.set("state", state)
	authUrl.searchParams.set("code_challenge", challenge)
	authUrl.searchParams.set("code_challenge_method", "S256")
	authUrl.searchParams.set("nonce", nonce)
	if (provider === "apple") authUrl.searchParams.set("response_mode", "query")
	openUrl(authUrl.toString())

	const code = await codePromise
	if (!code) throw new Error("No authorization code received.")

	// 3. Exchange the code for tokens.
	const body = new URLSearchParams({
		client_id: client.clientId,
		code,
		code_verifier: verifier,
		grant_type: "authorization_code",
		redirect_uri: redirectUri,
	})
	if (client.clientSecret) body.set("client_secret", client.clientSecret)
	const response = await fetch(endpoints.tokenUrl, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			accept: "application/json",
		},
		body: body.toString(),
		// Never let a hung provider block the app forever.
		signal: AbortSignal.timeout(30_000),
	})
	if (!response.ok) {
		throw new Error(`Token exchange failed (${response.status}): ${(await response.text()).slice(0, 300)}`)
	}
	const tokens = (await response.json()) as { id_token?: string; access_token?: string }

	// 4. Extract the profile.
	if (!tokens.id_token && !tokens.access_token)
		throw new Error("The provider did not return any token.")
	const claims = tokens.id_token ? decodeJwtPayload(tokens.id_token) : {}
	if (tokens.id_token)
		validateIdTokenClaims(claims, {
			clientId: client.clientId,
			issuers: endpoints.issuers,
			nonce,
		})
	let email = typeof claims.email === "string" ? claims.email : ""
	let name = typeof claims.name === "string" ? claims.name : undefined
	const subject = typeof claims.sub === "string" ? claims.sub : ""
	if (!email && provider === "google" && tokens.access_token) {
		const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
			headers: { authorization: `Bearer ${tokens.access_token}` },
			signal: AbortSignal.timeout(30_000),
		})
		if (info.ok) {
			const profile = (await info.json()) as { email?: string; name?: string }
			email = profile.email ?? ""
			name = name ?? profile.name
		}
	}
	if (!email) throw new Error("The provider did not return an email address.")
	// Providers also report unverified addresses; accepting one would let
	// somebody sign in as an address they do not actually control.
	if (claims.email_verified === false)
		throw new Error(
			"The provider reports this email address as unverified. Verify it first.",
		)
	return { email: email.trim().toLowerCase(), name, subject, provider }
}
