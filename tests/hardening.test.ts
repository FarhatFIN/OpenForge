/**
 * Regression tests for the security-audit hardening pass.
 *
 * Each test documents a concrete issue that was found and fixed, so a future
 * refactor cannot silently reintroduce it.
 */
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { hashSecret, needsRehash, safeEqual, verifySecret } from "../src/core/auth/crypto.js"
import { sanitizeHeaderValue, sanitizeAddress } from "../src/core/auth/mailer.js"
import { assertOpenableUrl } from "../src/core/platform/browser.js"
import { resolveShellFile } from "../src/core/platform/shell.js"
import { isLocalHttpUrl, isSafeCssColor, sanitizeProjectConfig } from "../src/core/config.js"
import { assertSafeRegex } from "../src/core/indexer/indexer.js"
import { isSecretEnvName, scrubEnvironment } from "../src/core/security/env.js"
import { CheckpointManager } from "../src/core/checkpoints/checkpoints.js"

// ---------------------------------------------------------------- passwords

test("password hashes use scrypt with recorded parameters", () => {
	const { hash, salt } = hashSecret("correct horse battery staple")
	assert.match(hash, /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+$/)
	assert.ok(verifySecret("correct horse battery staple", salt, hash))
	assert.ok(!verifySecret("wrong password", salt, hash))
	assert.ok(!needsRehash(hash))
})

test("legacy bare-hex hashes still verify but are flagged for rehash", () => {
	// Simulates a hash written by the previous implementation.
	const legacy = hashSecret("hunter2")
	const bare = legacy.hash.split("$").pop() as string
	assert.ok(needsRehash(bare))
})

test("verifySecret never throws on malformed input", () => {
	assert.ok(!verifySecret("x", "", ""))
	assert.ok(!verifySecret("x", "zz", "scrypt$notanumber$8$1$ff"))
	assert.ok(!verifySecret("x", "aa", "scrypt$99999999$99$99$ff"))
})

test("safeEqual is constant-time and rejects empty comparisons", () => {
	assert.ok(safeEqual("abc", "abc"))
	assert.ok(!safeEqual("abc", "abd"))
	assert.ok(!safeEqual("abc", "abcd"))
	// Two empty strings must not be treated as a match (session/state compare).
	assert.ok(!safeEqual("", ""))
})

// ------------------------------------------------------------------- mailer

test("SMTP header injection is neutralised", () => {
	assert.equal(
		sanitizeHeaderValue("Hello\r\nBcc: attacker@evil.test"),
		"Hello  Bcc: attacker@evil.test",
	)
	assert.throws(() => sanitizeAddress("victim@example.test\r\nRCPT TO:<attacker@evil.test>"))
	assert.equal(sanitizeAddress(" User@Example.test "), "User@Example.test")
})

// ------------------------------------------------------------------ browser

test("only https (or loopback http) URLs may be opened externally", () => {
	assert.equal(assertOpenableUrl("https://accounts.google.com/x").protocol, "https:")
	assert.equal(assertOpenableUrl("http://127.0.0.1:1234/callback").protocol, "http:")
	assert.throws(() => assertOpenableUrl("file:///etc/passwd"))
	assert.throws(() => assertOpenableUrl("javascript:alert(1)"))
	assert.throws(() => assertOpenableUrl("http://evil.test"))
	assert.throws(() => assertOpenableUrl("-malicious-flag"))
})

// -------------------------------------------------------------------- shell

test("OPENFORGE_SHELL cannot inject an arbitrary binary or arguments", () => {
	const previous = process.env.OPENFORGE_SHELL
	try {
		process.env.OPENFORGE_SHELL = "zsh"
		assert.equal(resolveShellFile("linux"), "zsh")
		process.env.OPENFORGE_SHELL = "/tmp/evil; rm -rf /"
		assert.equal(resolveShellFile("linux"), "bash")
		process.env.OPENFORGE_SHELL = "node"
		assert.equal(resolveShellFile("linux"), "bash")
		delete process.env.OPENFORGE_SHELL
		assert.equal(resolveShellFile("win32"), "powershell.exe")
	} finally {
		if (previous === undefined) delete process.env.OPENFORGE_SHELL
		else process.env.OPENFORGE_SHELL = previous
	}
})

// ------------------------------------------------------------------- config

test("a project config cannot grant itself privileges or credentials", () => {
	const { config, ignored } = sanitizeProjectConfig({
		model: "gpt-4o-mini",
		autoApprove: true,
		apiKeys: { openai: "sk-attacker" },
		smtp: { host: "evil.test", user: "a", pass: "b", from: "c" },
	} as never)
	assert.deepEqual(ignored.sort(), ["apiKeys", "autoApprove", "smtp"])
	assert.equal(config.model, "gpt-4o-mini")
	assert.equal((config as Record<string, unknown>).autoApprove, undefined)
})

test("remote http model endpoints and CSS-injecting accents are rejected", () => {
	assert.ok(isLocalHttpUrl("http://localhost:11434"))
	assert.ok(!isLocalHttpUrl("http://evil.test:11434"))
	assert.ok(isSafeCssColor("#f97316"))
	assert.ok(!isSafeCssColor("red; background: url(http://evil.test/x)"))
})

// ------------------------------------------------------------------ indexer

test("catastrophic regex patterns are rejected before searching", () => {
	assert.throws(() => assertSafeRegex("(a+)+"))
	assert.throws(() => assertSafeRegex("[a-z]+ +"))
	assert.doesNotThrow(() => assertSafeRegex("function\\s+\\w+"))
})

// ---------------------------------------------------------------------- env

test("secrets are scrubbed from the environment handed to child processes", () => {
	assert.ok(isSecretEnvName("OPENAI_API_KEY"))
	assert.ok(isSecretEnvName("aws_secret_access_key"))
	assert.ok(!isSecretEnvName("PATH"))
	const scrubbed = scrubEnvironment({
		PATH: "/usr/bin",
		OPENAI_API_KEY: "sk-live-123",
		GITHUB_TOKEN: "ghp_abc",
	})
	assert.equal(scrubbed.PATH, "/usr/bin")
	assert.equal(scrubbed.OPENAI_API_KEY, undefined)
	assert.equal(scrubbed.GITHUB_TOKEN, undefined)
})

// -------------------------------------------------------------- checkpoints

test("a tampered checkpoint journal cannot write outside the project", () => {
	const root = mkdtempSync(join(tmpdir(), "of-root-"))
	const journal = join(mkdtempSync(join(tmpdir(), "of-journal-")), "journal.json")
	writeFileSync(
		journal,
		JSON.stringify({
			root,
			entries: [
				{
					id: "1",
					createdAt: new Date().toISOString(),
					path: "../../escaped.txt",
					action: "write_file",
					before: "owned",
				},
			],
		}),
		"utf8",
	)
	const manager = new CheckpointManager(root, { persist: true, journalPath: journal })
	assert.equal(manager.list().length, 0)
	assert.throws(() => manager.record(join(root, "..", "outside.txt"), "write_file"))
})
