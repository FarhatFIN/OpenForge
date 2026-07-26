/** Shared test utilities. */
import {
	mkdtempSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Creating a symlink on Windows needs Developer Mode or an elevated shell, so
 * symlink-based tests must skip rather than fail on a normal developer
 * machine. Probed once per process.
 */
let symlinkSupport: boolean | null = null
export function canSymlink(): boolean {
	if (symlinkSupport !== null) return symlinkSupport
	const probe = mkdtempSync(join(tmpdir(), "openforge-symlink-probe-"))
	try {
		writeFileSync(join(probe, "target.txt"), "x")
		symlinkSync(join(probe, "target.txt"), join(probe, "link.txt"), "file")
		symlinkSupport = true
	} catch {
		symlinkSupport = false
	} finally {
		try {
			rmSync(probe, { recursive: true, force: true })
		} catch {
			/* best effort */
		}
	}
	return symlinkSupport
}

/** Create a small throwaway project on disk and return its root. */
export function makeFixtureProject(): string {
	const root = mkdtempSync(join(tmpdir(), "openforge-test-"))
	mkdirSync(join(root, "src"), { recursive: true })
	writeFileSync(
		join(root, "src", "math.ts"),
		[
			"export function add(a: number, b: number): number {",
			"\treturn a + b",
			"}",
			"",
			"export function subtract(a: number, b: number): number {",
			"\treturn a - b",
			"}",
			"",
		].join("\n"),
	)
	writeFileSync(
		join(root, "src", "index.ts"),
		'import { add } from "./math"\n\nconsole.log(add(2, 3))\n',
	)
	writeFileSync(join(root, "README.md"), "# Fixture project\n")
	writeFileSync(join(root, ".env"), "SECRET=do-not-read\n")
	return root
}
