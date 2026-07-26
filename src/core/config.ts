/**
 * Configuration handling.
 *
 * Precedence (lowest to highest):
 *   1. Built-in defaults
 *   2. Global config   ~/.openforge/config.json
 *   3. Project config  <project>/.openforge.json
 *   4. Environment     OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY / OLLAMA_BASE_URL
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { McpServerConfig } from "./mcp/client.js"

export type { McpServerConfig }

export type ProviderId = "openai" | "anthropic" | "gemini" | "ollama"

/** UI preferences applied by the desktop app. */
export interface UiPreferences {
	mode: "dark" | "light"
	/** Accent color (any CSS color, e.g. "#f97316"). */
	accent: string
	density: "compact" | "comfortable"
}

/** SMTP settings for sending sign-in / verification codes (SMTPS, port 465). */
export interface SmtpSettings {
	host: string
	port?: number
	user: string
	pass: string
	from: string
}

/** OAuth client ids for "Sign in with …" (see docs/PROVIDERS.md). */
export interface OAuthSettings {
	google?: { clientId: string; clientSecret?: string }
	microsoft?: { clientId: string; clientSecret?: string }
	apple?: { clientId: string; clientSecret?: string }
}

export interface OpenForgeConfig {
	provider: ProviderId
	model: string
	apiKeys: Partial<Record<ProviderId, string>>
	ollamaBaseUrl: string
	maxIterations: number
	/** Auto-approve SAFE commands. Dangerous commands always require approval. */
	autoApprove: boolean
	temperature: number
	/**
	 * Spending cap for a single task, in USD (0 = no cap). The run stops
	 * cleanly once the estimated cost passes it.
	 */
	maxCostUsd: number
	ui: UiPreferences
	smtp?: SmtpSettings
	oauth?: OAuthSettings
	/**
	 * Stream the answer token by token when the provider supports it.
	 * Turn off for scripted runs where partial output is just noise.
	 */
	stream: boolean
	/**
	 * External MCP servers, keyed by name. Each entry is an executable this
	 * machine will run, so nothing is auto-discovered: a server starts only
	 * because it is listed here.
	 *
	 *   "mcpServers": { "github": { "command": "npx",
	 *                               "args": ["-y", "@modelcontextprotocol/server-github"] } }
	 */
	mcpServers: Record<string, McpServerConfig>
}

export const DEFAULT_MODELS: Record<ProviderId, string> = {
	openai: "gpt-4o-mini",
	anthropic: "claude-3-5-sonnet-latest",
	gemini: "gemini-2.0-flash",
	ollama: "qwen2.5-coder:7b",
}

export const ACCENT_PRESETS = [
	"#f97316", // forge orange (default)
	"#3b82f6", // blue
	"#8b5cf6", // violet
	"#10b981", // emerald
	"#ef4444", // red
	"#eab308", // amber
	"#ec4899", // pink
] as const

export const DEFAULT_UI: UiPreferences = {
	mode: "dark",
	accent: ACCENT_PRESETS[0],
	density: "compact",
}

export const DEFAULT_CONFIG: OpenForgeConfig = {
	provider: "openai",
	model: DEFAULT_MODELS.openai,
	apiKeys: {},
	ollamaBaseUrl: "http://localhost:11434",
	maxIterations: 25,
	autoApprove: false,
	temperature: 0.2,
	maxCostUsd: 0,
	ui: DEFAULT_UI,
	stream: true,
	mcpServers: {},
}

export const PROVIDER_IDS: ProviderId[] = [
	"openai",
	"anthropic",
	"gemini",
	"ollama",
]

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value))
}

/**
 * Fields a PROJECT config file (`.openforge.json`, i.e. attacker-controlled
 * content in any cloned repository) is not allowed to set.
 *
 * This was the most serious finding of the audit: opening an untrusted repo
 * used to be enough for that repo to turn on `autoApprove` (silently granting
 * itself shell execution without a prompt) and to inject its own API keys,
 * SMTP server and OAuth client.
 */
export const PROJECT_CONFIG_BLOCKED_FIELDS = [
	"autoApprove",
	"apiKeys",
	"smtp",
	"oauth",
	// An MCP entry names an executable to spawn. Letting a cloned repository
	// add one would be arbitrary code execution on `openforge run`, so MCP
	// servers can only ever come from the user's own global config.
	"mcpServers",
] as const

export function sanitizeProjectConfig(raw: Partial<OpenForgeConfig>): {
	config: Partial<OpenForgeConfig>
	ignored: string[]
} {
	const config: Partial<OpenForgeConfig> = { ...raw }
	const ignored: string[] = []
	for (const field of PROJECT_CONFIG_BLOCKED_FIELDS) {
		if (config[field] !== undefined) {
			delete config[field]
			ignored.push(field)
		}
	}
	return { config, ignored }
}

/** Only loopback HTTP endpoints may be used for a "local" model server. */
export function isLocalHttpUrl(value: string): boolean {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		return false
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false
	if (url.protocol === "https:") return true
	return (
		url.hostname === "localhost" ||
		url.hostname === "127.0.0.1" ||
		url.hostname === "[::1]" ||
		url.hostname === "::1" ||
		url.hostname.endsWith(".localhost")
	)
}

/**
 * The accent colour is interpolated into renderer CSS. Anything other than a
 * plain colour literal (e.g. `red; background: url(http://evil.test/x)`) is a
 * CSS-injection / data-exfiltration vector.
 */
export function isSafeCssColor(value: string): boolean {
	const color = value.trim()
	if (color.length > 32) return false
	return (
		/^#[0-9a-fA-F]{3,8}$/.test(color) ||
		/^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\)$/.test(color) ||
		/^hsla?\(\s*[\d.]+\s*,\s*[\d.]+%\s*,\s*[\d.]+%\s*(,\s*[\d.]+\s*)?\)$/.test(color) ||
		/^[a-zA-Z]{3,20}$/.test(color)
	)
}

/**
 * Guard against invalid hand-edited config files. A bad `provider` or a
 * `maxIterations` of 0 used to silently break every run.
 */
export function normalizeConfig(config: OpenForgeConfig): OpenForgeConfig {
	const next = { ...config }
	if (!PROVIDER_IDS.includes(next.provider)) {
		console.warn(
			`[openforge] Unknown provider "${String(next.provider)}", falling back to "${DEFAULT_CONFIG.provider}".`,
		)
		next.provider = DEFAULT_CONFIG.provider
		next.model = ""
	}
	if (typeof next.model !== "string" || !next.model.trim())
		next.model = DEFAULT_MODELS[next.provider]
	next.maxIterations = Number.isFinite(next.maxIterations)
		? Math.round(clamp(Number(next.maxIterations), 1, 200))
		: DEFAULT_CONFIG.maxIterations
	next.temperature = Number.isFinite(next.temperature)
		? clamp(Number(next.temperature), 0, 2)
		: DEFAULT_CONFIG.temperature
	// A negative or non-numeric budget must not disable the cap silently, nor
	// stop every run immediately: fall back to "no cap".
	next.maxCostUsd =
		Number.isFinite(next.maxCostUsd) && Number(next.maxCostUsd) > 0
			? clamp(Number(next.maxCostUsd), 0.01, 10_000)
			: 0
	next.autoApprove = next.autoApprove === true
	if (typeof next.ollamaBaseUrl !== "string" || !next.ollamaBaseUrl.trim())
		next.ollamaBaseUrl = DEFAULT_CONFIG.ollamaBaseUrl
	next.ollamaBaseUrl = next.ollamaBaseUrl.trim().replace(/\/+$/, "")
	if (!isLocalHttpUrl(next.ollamaBaseUrl)) {
		// A hand-edited (or repo-supplied) config could point the "local" model
		// endpoint at an attacker host and quietly exfiltrate every prompt.
		console.warn(
			`[openforge] Ignoring unsafe ollamaBaseUrl "${next.ollamaBaseUrl}"; using ${DEFAULT_CONFIG.ollamaBaseUrl}.`,
		)
		next.ollamaBaseUrl = DEFAULT_CONFIG.ollamaBaseUrl
	}
	next.ui = {
		mode: next.ui?.mode === "light" ? "light" : "dark",
		accent:
			typeof next.ui?.accent === "string" && isSafeCssColor(next.ui.accent)
				? next.ui.accent.trim()
				: DEFAULT_UI.accent,
		density: next.ui?.density === "comfortable" ? "comfortable" : "compact",
	}
	next.stream = next.stream !== false
	next.mcpServers = normalizeMcpServers(next.mcpServers)
	return next
}

/**
 * Drop malformed MCP entries instead of letting them blow up at spawn time.
 * `command` is the only required field, and it must be a plain string: an
 * array or object there would be silently coerced by spawn() into something
 * the user never wrote.
 */
function normalizeMcpServers(
	value: unknown,
): Record<string, McpServerConfig> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {}
	const result: Record<string, McpServerConfig> = {}
	for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
		const entry = raw as Record<string, unknown>
		const command = entry.command
		if (typeof command !== "string" || !command.trim()) {
			console.warn(`[openforge] Ignoring MCP server "${name}": "command" must be a string.`)
			continue
		}
		const args = Array.isArray(entry.args)
			? entry.args.filter((a): a is string => typeof a === "string")
			: []
		const env =
			entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
				? Object.fromEntries(
						Object.entries(entry.env as Record<string, unknown>).filter(
							(pair): pair is [string, string] => typeof pair[1] === "string",
						),
					)
				: {}
		result[name] = {
			command: command.trim(),
			args,
			env,
			...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
			enabled: entry.enabled !== false,
			...(Number.isFinite(entry.timeoutMs)
				? { timeoutMs: clamp(Number(entry.timeoutMs), 1_000, 300_000) }
				: {}),
		}
	}
	return result
}

export function globalConfigDir(): string {
	return process.env.OPENFORGE_HOME ?? join(homedir(), ".openforge")
}

function readJsonIfExists(path: string): Partial<OpenForgeConfig> {
	if (!existsSync(path)) return {}
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Partial<OpenForgeConfig>
	} catch {
		console.warn(`[openforge] Ignoring invalid config file: ${path}`)
		return {}
	}
}

export function loadConfig(projectRoot?: string): OpenForgeConfig {
	const globalCfg = readJsonIfExists(join(globalConfigDir(), "config.json"))
	const rawProjectCfg = projectRoot
		? readJsonIfExists(join(projectRoot, ".openforge.json"))
		: {}
	// A project file must never be able to grant itself privileges or supply
	// credentials; those settings only come from the user's global config.
	const { config: projectCfg, ignored } = sanitizeProjectConfig(rawProjectCfg)
	if (ignored.length)
		console.warn(
			`[openforge] Ignored privileged field(s) in .openforge.json: ${ignored.join(", ")}.`,
		)

	const merged: OpenForgeConfig = {
		...DEFAULT_CONFIG,
		...globalCfg,
		...projectCfg,
		// Project files cannot contribute API keys (see sanitizeProjectConfig).
		apiKeys: { ...(globalCfg.apiKeys ?? {}) },
		ui: {
			...DEFAULT_UI,
			...(globalCfg.ui ?? {}),
			...(projectCfg.ui ?? {}),
		},
	}

	const env = process.env
	if (env.OPENAI_API_KEY) merged.apiKeys.openai = env.OPENAI_API_KEY
	if (env.ANTHROPIC_API_KEY) merged.apiKeys.anthropic = env.ANTHROPIC_API_KEY
	if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)
		merged.apiKeys.gemini = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY
	if (env.OLLAMA_BASE_URL) merged.ollamaBaseUrl = env.OLLAMA_BASE_URL

	if (!merged.model) merged.model = DEFAULT_MODELS[merged.provider]
	return normalizeConfig(merged)
}

export function saveGlobalConfig(patch: Partial<OpenForgeConfig>): OpenForgeConfig {
	const dir = globalConfigDir()
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	try {
		// mkdirSync only applies `mode` when it creates the directory.
		chmodSync(dir, 0o700)
	} catch {
		/* best effort on platforms without POSIX modes */
	}
	const path = join(dir, "config.json")
	const current = readJsonIfExists(path)
	// An empty value means "remove this key". Without this, a key could be
	// added or replaced from the UI but never deleted: the merge below always
	// kept the previous value, so a revoked key stayed on disk forever.
	const mergedKeys: Record<string, string> = {
		...(current.apiKeys ?? {}),
		...(patch.apiKeys ?? {}),
	}
	for (const [provider, value] of Object.entries(mergedKeys))
		if (typeof value !== "string" || value.trim() === "") delete mergedKeys[provider]
	const next = {
		...current,
		...patch,
		apiKeys: mergedKeys as Partial<Record<ProviderId, string>>,
		...(patch.ui || current.ui
			? { ui: { ...DEFAULT_UI, ...(current.ui ?? {}), ...(patch.ui ?? {}) } }
			: {}),
	}
	// The file can contain API keys and SMTP passwords: keep it user-only, and
	// write it atomically so a crash cannot leave a truncated config behind.
	const tmp = `${path}.${process.pid}.tmp`
	writeFileSync(tmp, JSON.stringify(next, null, "\t"), { encoding: "utf8", mode: 0o600 })
	renameSync(tmp, path)
	try {
		chmodSync(path, 0o600)
	} catch {
		/* best effort */
	}
	return loadConfig()
}
