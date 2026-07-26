/**
 * Thin git wrapper (spawns the system `git`). All operations are
 * read-only except nothing: OpenForge never mutates git state itself;
 * the agent must use run_terminal (with approval) for that.
 */
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export interface GitStatusEntry {
	status: string
	path: string
}

export class Git {
	constructor(readonly root: string) {}

	private async run(args: string[]): Promise<string> {
		try {
			const { stdout } = await execFileAsync("git", args, {
				cwd: this.root,
				maxBuffer: 10 * 1024 * 1024,
			})
			return stdout
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			throw new Error(`git ${args[0]} failed: ${message}`)
		}
	}

	async isRepo(): Promise<boolean> {
		try {
			const out = await this.run(["rev-parse", "--is-inside-work-tree"])
			return out.trim() === "true"
		} catch {
			return false
		}
	}

	async currentBranch(): Promise<string> {
		return (await this.run(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
	}

	async status(): Promise<GitStatusEntry[]> {
		const out = await this.run(["status", "--porcelain"])
		return out
			.split("\n")
			.filter(Boolean)
			.map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3) }))
	}

	async diff(options: { staged?: boolean; path?: string } = {}): Promise<string> {
		const args = ["diff"]
		if (options.staged) args.push("--cached")
		if (options.path) args.push("--", options.path)
		return this.run(args)
	}

	async log(limit = 10): Promise<string> {
		return this.run(["log", `--max-count=${limit}`, "--oneline"])
	}
}
