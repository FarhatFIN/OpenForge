/**
 * SecurityGuard: the single choke point for everything the agent does
 * to the outside world.
 *
 *  - File access is jailed to the project root (no path traversal, no
 *    symlink escapes, no TOCTOU window on the final component).
 *  - Secret-looking files (.env, keys, certificates, token stores) are
 *    blocked for both reads and writes.
 *  - Terminal commands are decomposed into individual segments and each
 *    segment is screened, so chaining (`;`, `&&`, `|`, `$(...)`) can no
 *    longer smuggle a dangerous command past the classifier.
 *  - Obfuscation (quote splitting, $IFS, base64|sh, eval, hex escapes)
 *    is detected and always requires explicit approval.
 *  - Dangerous commands ALWAYS require interactive approval, even when
 *    autoApprove is enabled.
 *  - Every decision is written to the audit log.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import type { ApprovalHandler, ApprovalRequest } from "../types.js"
import { SecurityError } from "../types.js"

export interface AuditSink {
	(action: string, detail: string, approved: boolean): void
}

export interface SecurityGuardOptions {
	approvalHandler?: ApprovalHandler
	/** Auto-approve safe commands (dangerous ones still need approval). */
	autoApprove?: boolean
	/** Extra file patterns to deny, merged with the defaults. */
	deniedFilePatterns?: RegExp[]
	/** Extra command patterns that are always treated as dangerous. */
	deniedCommandPatterns?: RegExp[]
	/**
	 * Strict allowlist mode. When set, only these executables may run; any
	 * other program is refused outright (not even an approval prompt).
	 */
	allowedCommands?: string[]
	/**
	 * Dry run: every write and every command is refused. Used by
	 * `--dry-run`, so a task can be explored without touching anything.
	 */
	readOnly?: boolean
	onAudit?: AuditSink
}

/** Files the agent may never read or write, regardless of approval. */
export const DEFAULT_DENIED_FILES: RegExp[] = [
	/(^|[\\/])\.env(\.[\w.-]+)?$/i,
	/\.(pem|key|p12|pfx|jks|keystore|asc|gpg)$/i,
	/(^|[\\/])id_(rsa|dsa|ed25519|ecdsa)(\.pub)?$/i,
	/(^|[\\/])\.aws[\\/]credentials$/i,
	/(^|[\\/])\.ssh[\\/]/i,
	/(^|[\\/])\.git[\\/]config$/i,
	/(^|[\\/])\.npmrc$/i,
	/(^|[\\/])\.pypirc$/i,
	/(^|[\\/])\.netrc$/i,
	/(^|[\\/])\.docker[\\/]config\.json$/i,
	/(^|[\\/])\.kube[\\/]config$/i,
	/(^|[\\/])(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
	/(^|[\\/])service-account.*\.json$/i,
	/(^|[\\/])auth\.json$/i,
	/(^|[\\/])\.terraform(rc)?[\\/.]/i,
]

interface DangerRule {
	pattern: RegExp
	reason: string
}

export const DANGEROUS_COMMANDS: DangerRule[] = [
	{ pattern: /\brm\s+(-\w*\s+)*-\w*[rf]/i, reason: "Recursive/forced file deletion" },
	{ pattern: /\bsudo\b|\bdoas\b|\bsu\s+-/, reason: "Privilege escalation" },
	{ pattern: /\b(mkfs|fdisk|parted|diskutil)\b/, reason: "Disk formatting/partitioning" },
	{ pattern: /\bdd\s+if=/, reason: "Raw disk write" },
	{ pattern: /\b(shutdown|reboot|halt|poweroff)\b/, reason: "System power control" },
	{ pattern: /\bchmod\s+([0-7]*7[0-7]*7|777)\b/, reason: "World-writable permissions" },
	{ pattern: /\bchown\b.*\broot\b/, reason: "Ownership change to root" },
	{ pattern: /(curl|wget)[^|;&]*\|\s*(ba|z|da|k|fi)?sh\b/, reason: "Piping a download into a shell" },
	{ pattern: /(curl|wget|iwr|invoke-webrequest)[^|;&]*\|\s*(python3?|perl|ruby|node|iex)\b/i, reason: "Piping a download into an interpreter" },
	{ pattern: /\bgit\s+push\b.*(--force|-f)\b/, reason: "Force push rewrites remote history" },
	{ pattern: /\bgit\s+(reset\s+--hard|clean\s+-\w*f)/, reason: "Destructive git operation" },
	{ pattern: />\s*\/dev\/(sd|nvme|hd)/, reason: "Writing to a block device" },
	{ pattern: /:\s*\(\)\s*\{.*\};\s*:/, reason: "Fork bomb" },
	{ pattern: /\b(npm|pnpm|yarn)\s+publish\b/, reason: "Publishing a package" },
	{ pattern: /\bkill(all)?\s+(-9\s+)?(1|-1)\b/, reason: "Killing critical processes" },
	{ pattern: /\bgit\s+branch\s+-D\b/, reason: "Deleting a git branch" },
	{ pattern: /\bgit\s+(checkout|switch|restore)\b[^|;&]*\s(-f|--force|--hard)\b/, reason: "Discarding local changes" },
	{ pattern: /\bgit\s+push\b[^|;&]*\s--delete\b/, reason: "Deleting a remote ref" },
	{ pattern: /\bfind\b[^|;&]*\s-(delete|exec\s+rm)\b/, reason: "Bulk file deletion via find" },
	{ pattern: /\btruncate\s+(-s\s*0|--size)/, reason: "Truncating files" },
	{ pattern: /\bshred\b/, reason: "Irreversible file shredding" },
	{ pattern: /\b(docker|podman)\s+(system\s+prune|volume\s+rm|rmi)\b/, reason: "Destroying container data" },
	{ pattern: /\bkubectl\s+delete\b/, reason: "Deleting Kubernetes resources" },
	{ pattern: /\b(drop\s+(database|table)|truncate\s+table)\b/i, reason: "Destructive database statement" },
	{ pattern: /\bnpm\s+(unpublish|deprecate)\b/, reason: "Mutating a published package" },
	{ pattern: /\b(history\s+-c|>\s*~?\/?\.bash_history)\b/, reason: "Erasing shell history" },
	{ pattern: /(^|[\s;&|])(cat|less|more|head|tail|type|bat|xxd|od|strings|grep|awk|sed|nl|cut|base64|gpg)\b[^|;&]*\.(env|pem|key|p12|pfx|netrc|npmrc)\b/i, reason: "Reading a secret file through the shell" },
	{ pattern: /(^|[\s;&|])(cat|less|more|head|tail|bat|xxd|od|strings|grep)\b[^|;&]*(\.ssh|\.aws|\.kube|\.docker|id_rsa|id_ed25519|credentials)\b/i, reason: "Reading a credential store through the shell" },
	{ pattern: /\b(env|printenv|set|export)\b[^|;&]*\|\s*(curl|wget|nc|ncat|socat|telnet)\b/, reason: "Exfiltrating environment variables" },
	{ pattern: /\b(curl|wget)\b[^|;&]*(-d|--data|--upload-file|-F)\b[^|;&]*\$(\{)?[A-Z_]*(KEY|TOKEN|SECRET|PASS)/i, reason: "Uploading a secret to a remote host" },
	{ pattern: /\bgit\s+config\b[^|;&]*\bcore\.hooksPath\b/, reason: "Redirecting git hooks" },
	{ pattern: /\bnc\b[^|;&]*\s-(e|c)\b|\bncat\b[^|;&]*--exec/, reason: "Reverse shell" },
	{ pattern: /\/dev\/tcp\/|\/dev\/udp\//, reason: "Raw network socket redirection (reverse shell)" },
	{ pattern: /\b(crontab|at|systemctl|launchctl|schtasks)\b/, reason: "Installing a scheduled task or service (persistence)" },
	{ pattern: /(^|[\s;&|])>\s*(~|\$HOME)?\/?\.(bashrc|zshrc|profile|bash_profile)\b/, reason: "Modifying shell startup files (persistence)" },
	{ pattern: /\bnpm\s+(i|install|add)\b[^|;&]*(--ignore-scripts=false|--unsafe-perm)/, reason: "Installing packages with unsafe lifecycle scripts" },
	// --- Windows (PowerShell / cmd) ---
	// The default shell on Windows is PowerShell, where none of the POSIX rules
	// above match: `Remove-Item -Recurse -Force` sailed straight through the
	// classifier and was auto-approved like a harmless `ls`.
	{ pattern: /\b(remove-item|ri|rd|rmdir|del|erase)\b[^|;&]*\s(-recurse|-r\b|\/s\b)/i, reason: "Recursive file deletion (PowerShell/cmd)" },
	{ pattern: /\b(remove-item|ri|del|erase)\b[^|;&]*\s(-force|\/f)\b/i, reason: "Forced file deletion (PowerShell/cmd)" },
	{ pattern: /\bremove-item\b[^|;&]*\b(env|hklm|hkcu|hkey_)/i, reason: "Deleting environment or registry entries" },
	{ pattern: /\b(format-volume|clear-disk|initialize-disk|diskpart|remove-partition)\b/i, reason: "Disk formatting/partitioning (Windows)" },
	{ pattern: /\b(stop-computer|restart-computer)\b/i, reason: "System power control (Windows)" },
	{ pattern: /\bset-executionpolicy\b/i, reason: "Changing the PowerShell execution policy" },
	{ pattern: /\b(reg)\b[^|;&]*\s(delete|add)\b/i, reason: "Modifying the Windows registry" },
	{ pattern: /\b(set-itemproperty|new-itemproperty|remove-itemproperty)\b[^|;&]*\bhk(lm|cu|cr|u|cc)\b/i, reason: "Modifying the Windows registry" },
	{ pattern: /\b(icacls|takeown|cacls)\b/i, reason: "Changing Windows file ownership or ACLs" },
	{ pattern: /\b(stop-process|taskkill)\b[^|;&]*(-force|\/f)\b/i, reason: "Force-killing processes (Windows)" },
	{ pattern: /\b(invoke-webrequest|invoke-restmethod|iwr|irm|curl|wget)\b[^;&]*\|\s*(iex|invoke-expression)\b/i, reason: "Piping a download into Invoke-Expression" },
	{ pattern: /\b(start-process|new-service|sc)\b[^|;&]*\s(-verb\s+runas|create)\b/i, reason: "Privilege escalation / service installation (Windows)" },
	{ pattern: /\b(get-content|gc|type|cat)\b[^|;&]*\\?\.?(env|pem|key|pfx|npmrc|netrc)\b/i, reason: "Reading a secret file through PowerShell" },
	{ pattern: /\bregister-scheduledtask\b|\bnew-scheduledtask\b/i, reason: "Installing a scheduled task (persistence)" },
	{ pattern: /\b(add-mppreference|set-mppreference)\b/i, reason: "Modifying Windows Defender settings" },
	{ pattern: /\bvssadmin\b[^|;&]*\bdelete\b|\bbcdedit\b/i, reason: "Destroying recovery data or boot configuration" },
]

/** Patterns that indicate an attempt to hide the real command. */
export const OBFUSCATION_RULES: DangerRule[] = [
	{ pattern: /\$\{?IFS\b/, reason: "Uses $IFS to hide argument separators" },
	{ pattern: /\beval\b|\bexec\s+\d?[<>]|\bsource\s+\/dev\/stdin/, reason: "Dynamic command evaluation" },
	{ pattern: /base64\s+(-d|--decode|-D)[^|;&]*\|/i, reason: "Decoding base64 straight into another command" },
	{ pattern: /\becho\b[^|;&]*\|\s*(ba|z|da)?sh\b/, reason: "Piping generated text into a shell" },
	{ pattern: /\\x[0-9a-f]{2}\\x[0-9a-f]{2}/i, reason: "Hex-escaped command text" },
	{ pattern: /(^|\s)[a-z]{0,4}(''|"")[a-z]{0,4}(''|"")?\s*-/i, reason: "Quote-split executable name" },
	{ pattern: /\\\s*\n/, reason: "Line-continuation used to split a command" },
	{ pattern: /(python3?|perl|ruby|node)\s+-(c|e)\b[^|;&]*\b(os\.system|subprocess|exec|eval|child_process)\b/i, reason: "Interpreter one-liner spawning a subprocess" },
]

/** Strip a regex of the sticky/global flags so `test()` is stateless. */
function stateless(pattern: RegExp): RegExp {
	const flags = pattern.flags.replace(/[gy]/g, "")
	return flags === pattern.flags ? pattern : new RegExp(pattern.source, flags)
}

export function safeRealpath(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return path
	}
}

/**
 * Split a shell command line into the individual commands it will run.
 * Handles `;`, `&&`, `||`, `|`, `&`, newlines, and the bodies of command
 * substitutions `$(...)` and backticks. Quoted separators are ignored.
 */
export function splitCommandSegments(command: string): string[] {
	const segments: string[] = []
	let current = ""
	let quote: '"' | "'" | null = null
	const substitutions: string[] = []
	for (let i = 0; i < command.length; i++) {
		const char = command[i]
		const next = command[i + 1]
		if (quote) {
			if (char === quote) quote = null
			current += char
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			current += char
			continue
		}
		if (char === "$" && next === "(") {
			let depth = 1
			let body = ""
			let j = i + 2
			for (; j < command.length && depth > 0; j++) {
				if (command[j] === "(") depth++
				else if (command[j] === ")") {
					depth--
					if (depth === 0) break
				}
				body += command[j]
			}
			substitutions.push(body)
			i = j
			continue
		}
		if (char === "`") {
			const end = command.indexOf("`", i + 1)
			if (end > i) {
				substitutions.push(command.slice(i + 1, end))
				i = end
				continue
			}
		}
		if (char === ";" || char === "\n" || char === "|" || char === "&") {
			segments.push(current)
			current = ""
			if ((char === "|" || char === "&") && next === char) i++
			continue
		}
		current += char
	}
	segments.push(current)
	for (const body of substitutions) segments.push(...splitCommandSegments(body))
	return segments.map((s) => s.trim()).filter(Boolean)
}

/** Best-effort extraction of the executable name of one command segment. */
export function executableOf(segment: string): string {
	const withoutEnv = segment.replace(/^(\s*[A-Za-z_][\w]*=("[^"]*"|'[^']*'|\S*)\s+)+/, "")
	const token = withoutEnv.trim().split(/\s+/)[0] ?? ""
	const unquoted = token.replace(/['"]/g, "")
	const base = unquoted.split(/[\\/]/).pop() ?? unquoted
	return base.toLowerCase()
}

export class SecurityGuard {
	readonly root: string
	private readonly realRoot: string
	private readonly deniedFiles: RegExp[]
	private readonly dangerRules: DangerRule[]
	private readonly obfuscationRules: DangerRule[]
	private readonly allowedCommands: Set<string> | null
	private readonly approvalHandler?: ApprovalHandler
	private readonly autoApprove: boolean
	private readonly onAudit?: AuditSink
	readonly readOnly: boolean

	constructor(projectRoot: string, options: SecurityGuardOptions = {}) {
		this.root = resolve(projectRoot)
		this.realRoot = safeRealpath(this.root)
		this.deniedFiles = [
			...DEFAULT_DENIED_FILES,
			...(options.deniedFilePatterns ?? []),
		].map(stateless)
		this.dangerRules = [
			...DANGEROUS_COMMANDS,
			...(options.deniedCommandPatterns ?? []).map((pattern) => ({
				pattern,
				reason: "Blocked by the project command policy",
			})),
		].map((rule) => ({ ...rule, pattern: stateless(rule.pattern) }))
		this.obfuscationRules = OBFUSCATION_RULES.map((rule) => ({
			...rule,
			pattern: stateless(rule.pattern),
		}))
		this.allowedCommands = options.allowedCommands
			? new Set(options.allowedCommands.map((c) => c.toLowerCase()))
			: null
		this.approvalHandler = options.approvalHandler
		this.autoApprove = options.autoApprove ?? false
		this.readOnly = options.readOnly ?? false
		this.onAudit = options.onAudit
	}

	private audit(action: string, detail: string, approved: boolean): void {
		this.onAudit?.(action, detail, approved)
	}

	/** True when the project-relative path looks like a secret. */
	isSecretPath(relativePath: string): boolean {
		const normalized = relativePath.split(sep).join("/")
		return this.deniedFiles.some(
			(pattern) => pattern.test(normalized) || pattern.test(`/${normalized}`),
		)
	}

	/**
	 * Resolve a path supplied by the model and enforce the project jail.
	 * Throws SecurityError when the path escapes the root or matches a
	 * denied (secret) pattern.
	 */
	resolvePath(inputPath: string, intent: "read" | "write"): string {
		if (!inputPath || inputPath.includes("\0") || inputPath.length > 4096) {
			this.audit(`file_${intent}`, String(inputPath).slice(0, 200), false)
			throw new SecurityError("An empty or invalid path was blocked.")
		}
		const absolute = isAbsolute(inputPath)
			? resolve(inputPath)
			: resolve(this.root, inputPath)
		const rel = relative(this.root, absolute)
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			this.audit(`file_${intent}`, inputPath, false)
			throw new SecurityError(
				`Path "${inputPath}" is outside the project root and was blocked.`,
			)
		}
		if (intent === "write" && this.readOnly) {
			this.audit("file_write", inputPath, false)
			throw new SecurityError(
				`Dry-run mode is on: writing "${inputPath}" was blocked.`,
			)
		}
		// Secret patterns are matched against BOTH the project-relative path and
		// the absolute path: a project that itself lives in ~/.ssh must not be a
		// way to read private keys.
		const relForPolicy = rel === "" ? "." : rel
		if (this.isSecretPath(relForPolicy) || this.isSecretPath(absolute)) {
			this.audit(`file_${intent}`, inputPath, false)
			throw new SecurityError(
				`Access to "${inputPath}" is blocked by the security policy (potential secret).`,
			)
		}

		// A lexical check alone is not enough: a symlink inside the project can
		// point outside it. Validate the target itself when it exists, and the
		// nearest existing parent otherwise, so writes through symlinked
		// directories are blocked as well.
		let existing = absolute
		while (!existsSync(existing)) {
			const parent = dirname(existing)
			if (parent === existing) break
			existing = parent
		}
		const realTarget = safeRealpath(existing)
		const realRel = relative(this.realRoot, realTarget)
		if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
			this.audit(`file_${intent}`, inputPath, false)
			throw new SecurityError(
				`Path "${inputPath}" resolves outside the project root and was blocked.`,
			)
		}
		// The real path may differ from the lexical one (symlinked but still
		// inside the project); re-check the secret policy against it and return
		// it so callers act on the same inode the guard validated (no TOCTOU
		// gap between check and open).
		if (existing === absolute) {
			const realRelNormalized = realRel === "" ? "." : realRel
			if (this.isSecretPath(realRelNormalized)) {
				this.audit(`file_${intent}`, inputPath, false)
				throw new SecurityError(
					`Access to "${inputPath}" is blocked by the security policy (potential secret).`,
				)
			}
			// Refuse to write through a symlink or to anything that is not a
			// regular file/directory (fifo, device, socket).
			try {
				const stat = lstatSync(absolute)
				if (stat.isSymbolicLink() && intent === "write") {
					this.audit("file_write", inputPath, false)
					throw new SecurityError(
						`"${inputPath}" is a symbolic link; writing through links is blocked.`,
					)
				}
				if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) {
					this.audit(`file_${intent}`, inputPath, false)
					throw new SecurityError(
						`"${inputPath}" is not a regular file and was blocked.`,
					)
				}
			} catch (error) {
				if (error instanceof SecurityError) throw error
			}
			this.audit(`file_${intent}`, rel || ".", true)
			return realTarget
		}
		this.audit(`file_${intent}`, rel || ".", true)
		return absolute
	}

	/**
	 * Returns a human-readable reason when the command is dangerous, else
	 * null. Every segment of a chained command line is screened separately,
	 * including the bodies of command substitutions.
	 */
	classifyCommand(command: string): string | null {
		return this.screenCommand(command).reason
	}

	/**
	 * Full screening verdict for a command.
	 *
	 * `forbidden` means "no prompt, ever": an allowlist violation must not be
	 * approvable, otherwise strict mode was only a speed bump - the user (or a
	 * fatigued click on the approval dialog) could still run anything.
	 */
	screenCommand(command: string): { reason: string | null; forbidden: boolean } {
		if (typeof command !== "string" || !command.trim())
			return { reason: "Empty command", forbidden: true }
		if (command.includes("\0"))
			return { reason: "Command contains a NUL byte", forbidden: true }
		if (command.length > 32_000)
			return { reason: "Command is suspiciously long", forbidden: true }
		const segments = splitCommandSegments(command)
		const haystacks = segments.length > 0 ? [command, ...segments] : [command]
		// The allowlist is checked FIRST: an unknown executable is refused
		// outright rather than offered to the user as an approval prompt.
		if (this.allowedCommands) {
			for (const segment of segments) {
				const executable = executableOf(segment)
				if (executable && !this.allowedCommands.has(executable))
					return {
						reason: `"${executable}" is not in the project command allowlist`,
						forbidden: true,
					}
			}
		}
		for (const rule of this.obfuscationRules) {
			if (rule.pattern.test(command))
				return { reason: rule.reason, forbidden: false }
		}
		for (const haystack of haystacks) {
			for (const rule of this.dangerRules) {
				if (rule.pattern.test(haystack))
					return { reason: rule.reason, forbidden: false }
			}
		}
		return { reason: null, forbidden: false }
	}

	/**
	 * Decide whether a terminal command may run.
	 * Safe commands pass automatically when autoApprove is on;
	 * everything else goes through the approval handler.
	 */
	async approveCommand(command: string): Promise<boolean> {
		if (this.readOnly) {
			this.audit("run_terminal(dry-run)", command, false)
			return false
		}
		const { reason: danger, forbidden } = this.screenCommand(command)
		if (forbidden) {
			this.audit("run_terminal(forbidden)", command, false)
			return false
		}
		if (danger === null && this.autoApprove) {
			this.audit("run_terminal", command, true)
			return true
		}
		const request: ApprovalRequest = {
			kind: "command",
			detail: command,
			reason: danger ?? "Command execution requires approval",
		}
		const approved = this.approvalHandler
			? await this.approvalHandler(request)
			: false
		this.audit(
			danger ? "run_terminal(dangerous)" : "run_terminal",
			command,
			approved,
		)
		return approved
	}
}

export { SecurityError }
