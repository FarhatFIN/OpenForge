/**
 * Cross-platform shell selection.
 *
 * - Windows          -> PowerShell (powershell.exe, or pwsh if OPENFORGE_SHELL=pwsh)
 * - macOS / Linux    -> bash (or $OPENFORGE_SHELL, e.g. zsh)
 *
 * Security: OPENFORGE_SHELL is attacker-controllable in some deployments
 * (a malicious `.env`, a CI job, or a compromised parent process). It is
 * therefore validated against a fixed allowlist of known shells instead of
 * being used as an arbitrary executable path.
 */

export interface ShellInvocation {
	file: string
	args: string[]
}

/** Shells that may be selected through OPENFORGE_SHELL. */
export const ALLOWED_POSIX_SHELLS = [
	"bash",
	"sh",
	"zsh",
	"dash",
	"ksh",
	"fish",
] as const
export const ALLOWED_WINDOWS_SHELLS = ["powershell.exe", "pwsh"] as const

function requestedShell(): string | null {
	const raw = process.env.OPENFORGE_SHELL
	if (typeof raw !== "string") return null
	const value = raw.trim()
	// Reject paths, arguments and anything with shell metacharacters: only a
	// bare, known program name is accepted.
	if (!value || !/^[A-Za-z0-9_.-]+$/.test(value)) return null
	return value.toLowerCase()
}

/** The validated shell program for this platform. */
export function resolveShellFile(
	platform: NodeJS.Platform = process.platform,
): string {
	const requested = requestedShell()
	if (platform === "win32") {
		return requested &&
			(ALLOWED_WINDOWS_SHELLS as readonly string[]).includes(requested)
			? requested
			: "powershell.exe"
	}
	return requested &&
		(ALLOWED_POSIX_SHELLS as readonly string[]).includes(requested)
		? requested
		: "bash"
}

/** Human-readable name of the shell used on this platform. */
export function shellName(platform: NodeJS.Platform = process.platform): string {
	const file = resolveShellFile(platform)
	if (platform === "win32")
		return file === "pwsh" ? "PowerShell 7 (pwsh)" : "Windows PowerShell"
	return file
}

/** Build the argv to run a single command string in the platform shell. */
export function shellCommand(
	command: string,
	platform: NodeJS.Platform = process.platform,
): ShellInvocation {
	if (typeof command !== "string" || command.includes("\0"))
		throw new Error("Invalid command string.")
	const file = resolveShellFile(platform)
	if (platform === "win32") {
		return {
			file,
			args: [
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				command,
			],
		}
	}
	return { file, args: ["-c", command] }
}
