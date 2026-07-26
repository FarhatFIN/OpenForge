/**
 * Environment scrubbing for child processes.
 *
 * Before this existed, every command the agent (or the UI terminal) ran
 * inherited the full parent environment, which contains OPENAI_API_KEY,
 * ANTHROPIC_API_KEY, SMTP credentials and OAuth secrets. A single
 * `npm install` with a malicious postinstall script — or a prompt
 * injection that talks the model into running `printenv` — was enough to
 * leak every key the user owns.
 *
 * Child processes now get a sanitised copy: variables whose NAME looks
 * secret are dropped, and so are variables whose VALUE matches a known
 * secret shape (API keys, private keys, bearer tokens).
 */

/** Variable names that must never reach a child process. */
export const SECRET_ENV_NAME_PATTERNS: RegExp[] = [
	/(^|_)(API|ACCESS|SECRET|PRIVATE|AUTH|SESSION|REFRESH|ID)?_?(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?)($|_)/i,
	/^(OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|AWS|GCP|GITHUB|GITLAB|NPM|SLACK|STRIPE|TWILIO|SENDGRID|HUGGINGFACE|COHERE|MISTRAL|GROQ|OLLAMA)_/i,
	/^(SMTP|MAIL|IMAP)_/i,
	/^OPENFORGE_(SECRET|TOKEN|PEPPER)/i,
	/SESSION_?ID$/i,
	/^NPM_CONFIG_(_AUTH|AUTHTOKEN|PASSWORD)$/i,
]

/** Values that look like credentials regardless of the variable name. */
export const SECRET_ENV_VALUE_PATTERNS: RegExp[] = [
	/^sk-[A-Za-z0-9_-]{16,}$/,
	/^sk-ant-[A-Za-z0-9_-]{16,}$/,
	/^gh[pousr]_[A-Za-z0-9]{20,}$/,
	/^AIza[0-9A-Za-z_-]{30,}$/,
	/^xox[baprs]-[A-Za-z0-9-]{10,}$/,
	/^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/^ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/,
]

export function isSecretEnvName(name: string): boolean {
	return SECRET_ENV_NAME_PATTERNS.some((pattern) => pattern.test(name))
}

export function isSecretEnvValue(value: string): boolean {
	if (value.length > 4096) return false
	return SECRET_ENV_VALUE_PATTERNS.some((pattern) => pattern.test(value.trim()))
}

/**
 * Build the environment for a child process.
 *
 * @param source   The environment to copy from (defaults to process.env).
 * @param extra    Variables to force-set after scrubbing.
 */
export function scrubEnvironment(
	source: NodeJS.ProcessEnv = process.env,
	extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {}
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined) continue
		if (isSecretEnvName(name)) continue
		if (isSecretEnvValue(value)) continue
		result[name] = value
	}
	return { ...result, ...extra }
}

/** Names that were removed — used by the audit log and tests. */
export function redactedEnvNames(
	source: NodeJS.ProcessEnv = process.env,
): string[] {
	return Object.entries(source)
		.filter(
			([name, value]) =>
				value !== undefined && (isSecretEnvName(name) || isSecretEnvValue(value)),
		)
		.map(([name]) => name)
		.sort()
}
