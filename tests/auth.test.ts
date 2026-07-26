import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuthService } from "../src/core/auth/service.js"
import { AuthStore } from "../src/core/auth/store.js"
import { ConsoleMailer } from "../src/core/auth/mailer.js"
import {
	allowedProviders,
	assertProviderAllowed,
	isProviderAllowed,
} from "../src/core/auth/gate.js"

function makeService(): { auth: AuthService; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "openforge-auth-"))
	const auth = new AuthService(
		new AuthStore(join(dir, "auth.json")),
		// no SMTP in tests -> codes come back as devCode
		new ConsoleMailer(),
	)
	return { auth, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test("register with email + password + verification code", async () => {
	const { auth, cleanup } = makeService()
	try {
		const bad = await auth.register("not-an-email", "password123")
		assert.equal(bad.ok, false)

		const short = await auth.register("dev@example.com", "short")
		assert.equal(short.ok, false)

		const step = await auth.register("dev@example.com", "password123")
		assert.equal(step.ok, true)
		assert.match(step.devCode ?? "", /^\d{6}$/)

		const wrong = auth.confirmRegister("dev@example.com", "000000")
		assert.equal(wrong.ok, step.devCode === "000000") // wrong code rejected

		const done = auth.confirmRegister("dev@example.com", step.devCode!)
		if (step.devCode !== "000000") {
			assert.equal(done.ok, true)
			assert.equal(done.state?.status, "signed_in")
		}
		assert.equal(auth.state().status, "signed_in")

		// Duplicate registration must NOT reveal that the address is taken:
		// it replies with the same neutral message as for an unknown address
		// and never issues a code for the existing account.
		const dup = await auth.register("dev@example.com", "password456")
		assert.equal(dup.ok, true)
		assert.equal(dup.devCode, undefined)
		assert.match(dup.message ?? "", /can be registered/i)
	} finally {
		cleanup()
	}
})

test("password sign-in requires the emailed confirmation code (2FA)", async () => {
	const { auth, cleanup } = makeService()
	try {
		const reg = await auth.register("dev@example.com", "password123")
		auth.confirmRegister("dev@example.com", reg.devCode!)
		auth.logout()
		assert.equal(auth.state().status, "signed_out")

		const badPass = await auth.loginWithPassword("dev@example.com", "wrong-pass")
		assert.equal(badPass.ok, false)

		const step = await auth.loginWithPassword("dev@example.com", "password123")
		assert.equal(step.ok, true)
		assert.match(step.devCode ?? "", /^\d{6}$/)
		// still signed out until the code is confirmed
		assert.equal(auth.state().status, "signed_out")

		const done = auth.confirmLogin("dev@example.com", step.devCode!)
		assert.equal(done.ok, true)
		assert.equal(auth.state().status, "signed_in")
	} finally {
		cleanup()
	}
})

test("passwordless sign-in with a one-time email code", async () => {
	const { auth, cleanup } = makeService()
	try {
		const step = await auth.requestLoginCode("fresh@example.com")
		assert.equal(step.ok, true)
		assert.match(step.devCode ?? "", /^\d{6}$/)

		const done = auth.loginWithCode("fresh@example.com", step.devCode!)
		assert.equal(done.ok, true)
		const state = auth.state()
		assert.equal(state.status, "signed_in")
		if (state.status === "signed_in") {
			assert.equal(state.user.email, "fresh@example.com")
		}

		// codes are single-use
		auth.logout()
		const replay = auth.loginWithCode("fresh@example.com", step.devCode!)
		assert.equal(replay.ok, false)
	} finally {
		cleanup()
	}
})

test("guest mode unlocks only local providers; accounts unlock all", async () => {
	const { auth, cleanup } = makeService()
	try {
		const guest = auth.continueAsGuest()
		assert.equal(guest.status, "guest")
		assert.deepEqual(allowedProviders(guest), ["ollama"])
		assert.equal(isProviderAllowed(guest, "openai"), false)
		assert.throws(() => assertProviderAllowed(guest, "anthropic"))
		assert.doesNotThrow(() => assertProviderAllowed(guest, "ollama"))

		const step = await auth.requestLoginCode("dev@example.com")
		auth.loginWithCode("dev@example.com", step.devCode!)
		const signedIn = auth.state()
		assert.equal(signedIn.status, "signed_in")
		assert.deepEqual(allowedProviders(signedIn), [
			"openai",
			"anthropic",
			"gemini",
			"ollama",
		])

		// sign-out returns to the restricted state
		const out = auth.logout()
		assert.equal(out.status, "signed_out")
		assert.deepEqual(allowedProviders(out), ["ollama"])
	} finally {
		cleanup()
	}
})
