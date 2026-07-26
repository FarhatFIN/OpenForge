import assert from "node:assert/strict"
import { test } from "node:test"
import { shellCommand, shellName } from "../src/core/platform/shell.js"

test("uses bash -c on macOS and Linux", () => {
	const prev = process.env.OPENFORGE_SHELL
	delete process.env.OPENFORGE_SHELL
	try {
		for (const platform of ["darwin", "linux"] as const) {
			const invocation = shellCommand("echo hi", platform)
			assert.equal(invocation.file, "bash")
			assert.deepEqual(invocation.args, ["-c", "echo hi"])
		}
		assert.equal(shellName("linux"), "bash")
	} finally {
		if (prev !== undefined) process.env.OPENFORGE_SHELL = prev
	}
})

test("uses PowerShell on Windows", () => {
	const prev = process.env.OPENFORGE_SHELL
	delete process.env.OPENFORGE_SHELL
	try {
		const invocation = shellCommand("Get-ChildItem", "win32")
		assert.equal(invocation.file, "powershell.exe")
		assert.ok(invocation.args.includes("-NoProfile"))
		assert.equal(invocation.args.at(-1), "Get-ChildItem")
		assert.equal(invocation.args.at(-2), "-Command")
	} finally {
		if (prev !== undefined) process.env.OPENFORGE_SHELL = prev
	}
})

test("OPENFORGE_SHELL overrides the default shell", () => {
	const prev = process.env.OPENFORGE_SHELL
	try {
		process.env.OPENFORGE_SHELL = "pwsh"
		assert.equal(shellCommand("ls", "win32").file, "pwsh")
		process.env.OPENFORGE_SHELL = "zsh"
		assert.equal(shellCommand("ls", "darwin").file, "zsh")
	} finally {
		if (prev === undefined) delete process.env.OPENFORGE_SHELL
		else process.env.OPENFORGE_SHELL = prev
	}
})
