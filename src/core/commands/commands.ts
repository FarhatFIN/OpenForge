/**
 * Custom slash commands.
 *
 * A project (or the user's home config) can ship reusable prompts as markdown
 * files, so a workflow that would otherwise be retyped every time becomes
 * `/review` or `/release`. Precedence: project commands override global ones
 * of the same name, because the repository knows its own workflow best.
 *
 *   .openforge/commands/review.md   ->  /review
 *   ~/.openforge/commands/pr.md     ->  /pr
 *
 * Inside the file, `$ARGUMENTS` is replaced with whatever followed the command,
 * and `$1`, `$2`, … with individual whitespace-separated arguments. A file may
 * start with an optional `---` front-matter block carrying `description:`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { globalConfigDir } from "../config.js"

export interface CustomCommand {
	/** Invocation name without the leading slash. */
	name: string
	description: string
	/** Raw markdown body, before argument substitution. */
	template: string
	source: string
	scope: "project" | "global"
}

/** Command files larger than this are ignored; they would swamp the prompt. */
const MAX_COMMAND_CHARS = 32_000
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/

function parseFrontMatter(raw: string): { description: string; body: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
	if (!match) return { description: "", body: raw }
	const description = /^description:\s*(.+)$/m.exec(match[1])?.[1]?.trim() ?? ""
	return { description, body: raw.slice(match[0].length) }
}

function readDirectory(
	dir: string,
	scope: CustomCommand["scope"],
): CustomCommand[] {
	if (!existsSync(dir)) return []
	let entries: string[]
	try {
		entries = readdirSync(dir)
	} catch {
		return []
	}
	const commands: CustomCommand[] = []
	for (const entry of entries) {
		if (!entry.toLowerCase().endsWith(".md")) continue
		const name = entry.slice(0, -3)
		if (!NAME_PATTERN.test(name)) continue
		const path = join(dir, entry)
		try {
			if (!statSync(path).isFile()) continue
			const raw = readFileSync(path, "utf8")
			if (raw.length > MAX_COMMAND_CHARS || !raw.trim()) continue
			const { description, body } = parseFrontMatter(raw)
			commands.push({
				name,
				description: description || `Custom command from ${entry}`,
				template: body.trim(),
				source: path,
				scope,
			})
		} catch {
			/* unreadable file: skip it rather than failing the whole load */
		}
	}
	return commands
}

/** Load project commands layered over the global ones. */
export function loadCustomCommands(projectRoot: string): CustomCommand[] {
	const byName = new Map<string, CustomCommand>()
	for (const command of readDirectory(join(globalConfigDir(), "commands"), "global"))
		byName.set(command.name, command)
	// Project wins on conflict.
	for (const command of readDirectory(join(projectRoot, ".openforge", "commands"), "project"))
		byName.set(command.name, command)
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Substitute `$ARGUMENTS` and positional `$1..$9` in a command template. */
export function renderCommand(command: CustomCommand, argumentLine: string): string {
	const trimmed = argumentLine.trim()
	const parts = trimmed ? trimmed.split(/\s+/) : []
	return command.template
		.replace(/\$ARGUMENTS\b/g, trimmed)
		.replace(/\$([1-9])\b/g, (_, digit: string) => parts[Number(digit) - 1] ?? "")
}

/**
 * Expand `/name rest…` into the command's prompt.
 * Returns null when the input is not a slash command or the name is unknown,
 * so the caller can treat it as an ordinary task.
 */
export function expandSlashCommand(
	input: string,
	commands: CustomCommand[],
): { command: CustomCommand; prompt: string } | null {
	if (!input.startsWith("/")) return null
	const match = /^\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\s*([\s\S]*)$/.exec(input)
	if (!match) return null
	const command = commands.find((c) => c.name === match[1])
	if (!command) return null
	return { command, prompt: renderCommand(command, match[2] ?? "") }
}
