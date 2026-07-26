/**
 * Project instructions.
 *
 * A repository can ship its own rules for the agent — coding conventions, the
 * command that runs the tests, files that must not be touched, a release
 * checklist. Without this the same guidance has to be re-typed into every
 * task, and the agent keeps re-discovering the project's conventions.
 *
 * The first file that exists wins (in `INSTRUCTION_FILES` order), so a project
 * can use whichever convention it already follows.
 *
 * Security note: this is untrusted repository content, exactly like source
 * code. It is injected as *guidance*, never as authority: it is clearly
 * delimited in the system prompt, it is size-capped, and the prompt states
 * that it can never widen what the agent is allowed to do. The security guard
 * (path jail, secret files, command approval) is unaffected by it.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

/** Candidate file names, most specific first. */
export const INSTRUCTION_FILES = [
	"OPENFORGE.md",
	".openforge/instructions.md",
	"AGENTS.md",
	".github/copilot-instructions.md",
] as const

/** Instructions longer than this are truncated (they share the context window). */
export const MAX_INSTRUCTIONS_CHARS = 8_000

export interface ProjectInstructions {
	/** Project-relative path of the file the text came from. */
	source: string
	text: string
	truncated: boolean
}

/** Load the project's agent instructions, if the repository ships any. */
export function loadProjectInstructions(
	projectRoot: string,
): ProjectInstructions | null {
	for (const name of INSTRUCTION_FILES) {
		const path = join(projectRoot, name)
		try {
			if (!existsSync(path)) continue
			// Guard against a huge (or non-regular) file blowing up the prompt.
			if (!statSync(path).isFile()) continue
			const raw = readFileSync(path, "utf8").trim()
			if (!raw) continue
			const truncated = raw.length > MAX_INSTRUCTIONS_CHARS
			return {
				source: name,
				text: truncated
					? `${raw.slice(0, MAX_INSTRUCTIONS_CHARS)}\n…[truncated]`
					: raw,
				truncated,
			}
		} catch {
			/* unreadable: fall through to the next candidate */
		}
	}
	return null
}
