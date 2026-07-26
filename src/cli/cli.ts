#!/usr/bin/env node
/**
 * OpenForge CLI: the headless way to use the agent.
 *
 *   openforge run "<task>"    run one task in the current project
 *   openforge chat            interactive session
 *   openforge index           print the project index summary
 *   openforge audit [json|csv]  print (or export) the audit log for this project
 *   openforge undo [list|N|--all|--path <p>]  revert the agent's file changes
 *   openforge stats            token usage and estimated cost
 *   openforge sessions         sessions recorded for this project
 *   openforge config          show effective config (keys masked)
 *
 * Flags: --project <dir>  --provider <id>  --model <name>  --yes (auto-approve
 * safe commands)  --dry-run (read-only)  --session <id>  --all  --path <p>
 */
import { createInterface } from "node:readline/promises"
import { join, resolve } from "node:path"
import { createStorage } from "../core/storage/database.js"
import { globalConfigDir } from "../core/config.js"
import { OpenForgeEngine } from "../core/engine.js"
import type { AgentResult } from "../core/agent/agent.js"
import { formatUsd } from "../core/usage/pricing.js"
import { loadConfig } from "../core/config.js"
import type { ProviderId } from "../core/config.js"
import { ProjectIndexer } from "../core/indexer/indexer.js"
import { expandSlashCommand, loadCustomCommands } from "../core/commands/commands.js"
import type { AgentEvent, ApprovalRequest } from "../core/types.js"
import { AuthService, AuthStore, createMailer, allowedProviders, assertProviderAllowed } from "../core/auth/index.js"
import { NoopProvider } from "../core/providers/index.js"
import type { OAuthProviderId } from "../core/auth/index.js"

const colors = {
	dim: (s: string) => `\u001b[2m${s}\u001b[0m`,
	cyan: (s: string) => `\u001b[36m${s}\u001b[0m`,
	green: (s: string) => `\u001b[32m${s}\u001b[0m`,
	yellow: (s: string) => `\u001b[33m${s}\u001b[0m`,
	red: (s: string) => `\u001b[31m${s}\u001b[0m`,
	bold: (s: string) => `\u001b[1m${s}\u001b[0m`,
}

interface CliArgs {
	command: string
	positional: string[]
	project: string
	provider?: ProviderId
	model?: string
	autoApprove: boolean
	/** Read-only run: the agent may read and plan, but never writes or executes. */
	dryRun: boolean
	/** Scope audit/stats to one recorded session. */
	session?: string
	/** `undo --all`: revert every change of the session. */
	all: boolean
	/** `undo --path <p>`: revert every change made to one file. */
	path?: string
	/** Continue the most recent session of this project instead of a new one. */
	continue: boolean
	/** Spending cap for this run in USD (0 = no cap). */
	budget?: number
}

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = {
		command: "",
		positional: [],
		project: process.cwd(),
		autoApprove: false,
		dryRun: false,
		all: false,
		continue: false,
	}
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === "--project") args.project = resolve(argv[++i] ?? ".")
		else if (arg === "--provider") args.provider = argv[++i] as ProviderId
		else if (arg === "--model") args.model = argv[++i]
		else if (arg === "--yes" || arg === "-y") args.autoApprove = true
		else if (arg === "--dry-run") args.dryRun = true
		else if (arg === "--session") args.session = argv[++i]
		else if (arg === "--all") args.all = true
		else if (arg === "--path") args.path = argv[++i]
		else if (arg === "--continue" || arg === "-c") args.continue = true
		else if (arg === "--budget") {
			const value = Number(argv[++i])
			if (Number.isFinite(value) && value > 0) args.budget = value
			else console.error(colors.yellow("Ignoring --budget: expected a positive number of dollars."))
		} else if (!args.command) args.command = arg
		else args.positional.push(arg)
	}
	return args
}

/** True while a streamed answer is mid-line, so status output can break it cleanly. */
let streaming = false

/** End the current streamed line before printing anything else. */
function endStream(): void {
	if (!streaming) return
	process.stdout.write("\n")
	streaming = false
}

function printEvent(event: AgentEvent): void {
	if (event.type !== "assistant_delta") endStream()
	switch (event.type) {
		case "status":
			console.log(colors.dim(`· ${event.message}`))
			break
		case "plan":
			console.log(colors.bold("\nPlan:"))
			event.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`))
			console.log("")
			break
		case "assistant_delta":
			// Written raw so the answer appears token by token instead of in one
			// lump when the model finishes.
			process.stdout.write(colors.cyan(event.delta))
			streaming = true
			break
		case "assistant":
			// Already shown as deltas: printing it again would duplicate it.
			if (!event.streamed) console.log(colors.cyan(event.content))
			break
		case "todos": {
			const mark = { pending: " ", in_progress: "~", completed: "x" }
			console.log(colors.bold("\nTasks:"))
			for (const item of event.items)
				console.log(
					`  [${mark[item.status]}] ${
						item.status === "completed" ? colors.dim(item.content) : item.content
					}`,
				)
			console.log("")
			break
		}
		case "subagent":
			console.log(
				event.phase === "start"
					? colors.yellow(`⤷ subagent: ${event.description}`)
					: colors.dim(`⤶ subagent done (${event.detail ?? "ok"})`),
			)
			break
		case "tool_call": {
			const preview = JSON.stringify(event.call.arguments).slice(0, 120)
			console.log(colors.yellow(`→ ${event.call.name} ${colors.dim(preview)}`))
			break
		}
		case "tool_result": {
			const firstLine = event.result.split("\n")[0].slice(0, 160)
			console.log(colors.dim(`  ↳ ${firstLine}`))
			break
		}
		case "approval_required":
			console.log(colors.red(`⚠ Dangerous: ${event.reason}`))
			break
		case "done":
			endStream()
			// A failed, stopped or truncated run must not be reported as a success.
			if (event.stopped === "completed")
				console.log(colors.green(`\n✔ Done in ${event.iterations} iteration(s).`))
			else
				console.log(
					colors.yellow(
						`\n▲ Ended after ${event.iterations} iteration(s): ${event.stopped.replace(/_/g, " ")}.`,
					),
				)
			break
		case "error":
			console.log(colors.red(`✖ ${event.message}`))
			break
		case "cancelled":
			console.log(colors.yellow(`■ ${event.message}`))
			break
	}
}

/** One-line report of what a finished run cost. */
function printRunSummary(result: AgentResult): void {
	const { usage } = result
	console.log(
		colors.dim(
			`  ${usage.requests} request(s), ${usage.inputTokens} in / ${usage.outputTokens} out, ~${formatUsd(usage.costUsd)}` +
				(result.retries ? `, ${result.retries} retry/retries` : ""),
		),
	)
}

/**
 * Engine for the read-only commands (audit / stats / sessions / undo).
 * These must never contact a model, so a real NoopProvider is injected instead
 * of the ad-hoc `{ id: "none" }` object literal that used to live inline.
 */
type EngineCreateOptions = Parameters<typeof OpenForgeEngine.create>[0]

async function readOnlyEngine(
	options: EngineCreateOptions,
): Promise<OpenForgeEngine> {
	return OpenForgeEngine.create({
		...options,
		provider: new NoopProvider(),
		skipAuthGate: true,
	})
}

/**
 * Ctrl+C stops the running task instead of killing the process, so the agent
 * can shut down cleanly (killing in-flight commands, saving the transcript).
 * Pressing it again with nothing running exits.
 * Returns a function that removes the handler.
 */
function withSigintCancel(engine: OpenForgeEngine): () => void {
	const onSigint = () => {
		if (engine.cancel()) {
			console.log(colors.yellow("\n■ Stopping… (Ctrl+C again to force quit)"))
			return
		}
		console.log(colors.dim("\nBye."))
		process.exit(130)
	}
	process.on("SIGINT", onSigint)
	return () => process.off("SIGINT", onSigint)
}

/**
 * Newest session recorded for this project, used by `--continue`.
 * Reads storage directly: creating an engine would start a NEW session and
 * defeat the purpose.
 */
async function latestSessionId(projectRoot: string): Promise<string | null> {
	try {
		const storage = await createStorage(join(globalConfigDir(), "openforge.db"))
		try {
			const sessions = storage
				.listSessions()
				.filter((session) => session.projectRoot === projectRoot)
			return sessions[0]?.id ?? null
		} finally {
			storage.close()
		}
	} catch {
		return null
	}
}

function makeAuth(args: CliArgs): AuthService {
	const cfg = loadConfig(args.project)
	return new AuthService(new AuthStore(), createMailer(cfg.smtp), {
		oauthClients: cfg.oauth,
		openUrl: (url) => {
			console.log(colors.bold("\nOpen this URL in your browser to sign in:"))
			console.log(colors.cyan(url) + "\n")
		},
	})
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2))
	const rl = createInterface({ input: process.stdin, output: process.stdout })

	const approvalHandler = async (request: ApprovalRequest): Promise<boolean> => {
		console.log(colors.red(`\nApproval required (${request.reason}):`))
		console.log(`  $ ${request.detail}`)
		const answer = await rl.question("Allow? [y/N] ")
		return answer.trim().toLowerCase() === "y"
	}

	/**
	 * `--continue` resumes the latest session of this project; `--session <id>`
	 * targets a specific one. Both replay the stored transcript into the agent.
	 */
	const resumeSessionId = await (async (): Promise<string | undefined> => {
		if (args.session) return args.session
		if (!args.continue) return undefined
		const previous = await latestSessionId(args.project)
		if (!previous)
			console.log(colors.dim("No previous session for this project; starting a new one."))
		return previous ?? undefined
	})()

	const engineOptions = {
		projectRoot: args.project,
		dryRun: args.dryRun,
		...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
		approvalHandler,
		onEvent: printEvent,
		config: {
			...(args.provider ? { provider: args.provider } : {}),
			...(args.model ? { model: args.model } : {}),
			...(args.autoApprove ? { autoApprove: true } : {}),
			...(args.budget !== undefined ? { maxCostUsd: args.budget } : {}),
		},
	}

	switch (args.command) {
		case "index": {
			const indexer = new ProjectIndexer(args.project)
			const files = indexer.index()
			console.log(indexer.summary(20_000))
			console.log(colors.dim(`\n${files.length} files indexed.`))
			break
		}
		case "config": {
			const config = loadConfig(args.project)
			const masked = {
				...config,
				apiKeys: Object.fromEntries(
					Object.entries(config.apiKeys).map(([k, v]) => [
						k,
						v ? `${v.slice(0, 6)}…` : v,
					]),
				),
			}
			console.log(JSON.stringify(masked, null, 2))
			break
		}
		case "run": {
			const task = args.positional.join(" ").trim()
			if (!task) {
				console.error('Usage: openforge run "<task>"')
				process.exitCode = 1
				break
			}
			assertProviderAllowed(makeAuth(args).state(), args.provider ?? loadConfig(args.project).provider)
			const engine = await OpenForgeEngine.create({
				...engineOptions,
				...(resumeSessionId ? { resume: true } : {}),
			})
			const stopOnSigint = withSigintCancel(engine)
			try {
				const result = await engine.runTask(task)
				printRunSummary(result)
				// A failed or stopped run must not look like a success to a script.
				if (result.stopped === "error" || result.stopped === "cancelled")
					process.exitCode = 1
			} finally {
				stopOnSigint()
				engine.close()
			}
			break
		}
		case "chat": {
			assertProviderAllowed(makeAuth(args).state(), args.provider ?? loadConfig(args.project).provider)
			const engine = await OpenForgeEngine.create({
				...engineOptions,
				...(resumeSessionId ? { resume: true } : {}),
			})
			const commands = loadCustomCommands(args.project)
			console.log(
				colors.bold("OpenForge chat.") +
					colors.dim(
						" Type a task, /exit to quit, /help for commands, Ctrl+C to stop a running task.\n",
					),
			)
			if (commands.length)
				console.log(
					colors.dim(
						`Custom commands: ${commands.map((c) => `/${c.name}`).join(", ")}\n`,
					),
				)
			const stopOnSigint = withSigintCancel(engine)
			for (;;) {
				const input = (await rl.question(colors.bold("you> "))).trim()
				if (!input) continue
				if (input === "/exit" || input === "/quit") break
				if (input === "/help") {
					console.log(colors.bold("Built-in: ") + "/exit, /quit, /help, /todos")
					if (commands.length)
						for (const command of commands)
							console.log(
								`  /${command.name.padEnd(14)} ${colors.dim(command.description)} ${colors.dim(`(${command.scope})`)}`,
							)
					else console.log(colors.dim("  No custom commands. Add .openforge/commands/<name>.md"))
					continue
				}
				if (input === "/todos") {
					const todos = engine.todos()
					if (todos.length === 0) console.log(colors.dim("No task list yet."))
					else
						printEvent({ type: "todos", items: todos })
					continue
				}
				// A slash command expands to its stored prompt; anything else is a
				// plain task. An unknown /name is reported rather than silently sent
				// to the model as prose.
				let task = input
				const expanded = expandSlashCommand(input, commands)
				if (expanded) {
					console.log(colors.dim(`(running /${expanded.command.name})`))
					task = expanded.prompt
				} else if (input.startsWith("/")) {
					console.log(colors.yellow(`Unknown command "${input.split(/\s+/)[0]}". Try /help.`))
					continue
				}
				try {
					printRunSummary(await engine.runTask(task))
				} catch (error) {
					console.error(colors.red(String(error)))
				}
			}
			stopOnSigint()
			engine.close()
			break
		}
		case "whoami": {
			const state = makeAuth(args).state()
			if (state.status === "signed_in")
				console.log(`Signed in as ${colors.bold(state.user.email)}. Providers: ${allowedProviders(state).join(", ")}`)
			else
				console.log(`${state.status === "guest" ? "Guest mode" : "Signed out"}. Providers: ${allowedProviders(state).join(", ")} (sign in to unlock all)`) 
			break
		}
		case "logout": {
			makeAuth(args).logout()
			console.log("Signed out.")
			break
		}
		case "login": {
			const auth = makeAuth(args)
			const method = (args.positional[0] ?? "code").toLowerCase()
			const showDev = (r: { devCode?: string; message?: string }) => {
				if (r.message) console.log(colors.dim(r.message))
				if (r.devCode) console.log(colors.yellow(`Dev-mode code: ${r.devCode}`))
			}
			if (method === "google" || method === "microsoft" || method === "apple") {
				const result = await auth.loginWithOAuth(method as OAuthProviderId)
				console.log(result.ok ? colors.green("Signed in.") : colors.red(result.error ?? "Sign-in failed."))
			} else if (method === "password" || method === "register") {
				const email = (await rl.question("Email: ")).trim()
				const password = (await rl.question("Password: ")).trim()
				const step = method === "register" ? await auth.register(email, password) : await auth.loginWithPassword(email, password)
				if (!step.ok) {
					console.log(colors.red(step.error ?? "Failed."))
					break
				}
				showDev(step)
				const code = (await rl.question("Confirmation code: ")).trim()
				const done = method === "register" ? auth.confirmRegister(email, code) : auth.confirmLogin(email, code)
				console.log(done.ok ? colors.green("Signed in. All providers unlocked.") : colors.red(done.error ?? "Failed."))
			} else {
				const email = (await rl.question("Email: ")).trim()
				const step = await auth.requestLoginCode(email)
				if (!step.ok) {
					console.log(colors.red(step.error ?? "Failed."))
					break
				}
				showDev(step)
				const code = (await rl.question("Code from email: ")).trim()
				const done = auth.loginWithCode(email, code)
				console.log(done.ok ? colors.green("Signed in. All providers unlocked.") : colors.red(done.error ?? "Failed."))
			}
			break
		}
		case "audit": {
			const engine = await readOnlyEngine(engineOptions)
			try {
				const format = (args.positional[0] ?? "").toLowerCase()
				if (format === "json" || format === "csv") {
					console.log(engine.exportAuditLog(format, args.session))
					break
				}
				const entries = engine.getAuditLog(
					args.session ? { sessionId: args.session } : {},
				)
				if (entries.length === 0) {
					console.log(colors.dim("No audit entries recorded for this project yet."))
					break
				}
				for (const entry of entries) {
					const verdict = entry.approved
						? colors.green("ALLOW")
						: colors.red("DENY ")
					console.log(
						`${entry.createdAt}  ${verdict}  ${entry.action}  ${entry.detail}`,
					)
				}
				console.log(
					colors.dim(
						`\n${entries.length} entr(ies). Export with: openforge audit json|csv`,
					),
				)
			} finally {
				engine.close()
			}
			break
		}
		case "undo": {
			const engine = await readOnlyEngine(engineOptions)
			try {
				const first = (args.positional[0] ?? "").toLowerCase()
				if (first === "list") {
					const entries = engine.listCheckpoints()
					if (entries.length === 0) {
						console.log(colors.dim("No checkpoints recorded for this project."))
						break
					}
					for (const entry of entries)
						console.log(
							`${entry.createdAt}  ${entry.action.padEnd(10)}  ${entry.path}${
								entry.tooLarge ? colors.dim(" (too large to restore)") : ""
							}`,
						)
					console.log(colors.dim(`\n${entries.length} checkpoint(s), oldest first.`))
					break
				}
				const steps = Number.parseInt(first, 10)
				const result = engine.undo({
					...(args.path ? { path: args.path } : {}),
					...(args.all ? { all: true } : {}),
					...(Number.isFinite(steps) && steps > 0 ? { steps } : {}),
				})
				for (const path of result.restored) console.log(colors.green(`restored ${path}`))
				for (const path of result.deleted) console.log(colors.yellow(`deleted  ${path}`))
				for (const failure of result.failed)
					console.log(colors.red(`failed   ${failure.path}: ${failure.error}`))
				if (
					result.restored.length + result.deleted.length + result.failed.length ===
					0
				)
					console.log(colors.dim("Nothing to undo."))
			} finally {
				engine.close()
			}
			break
		}
		case "stats": {
			const engine = await readOnlyEngine(engineOptions)
			try {
				const totals = engine.getUsageTotals(args.session)
				if (totals.requests === 0) {
					console.log(colors.dim("No model usage recorded yet."))
					break
				}
				console.log(colors.bold("Usage"))
				for (const row of totals.byModel)
					console.log(
						`  ${row.provider}/${row.model}: ${row.requests} request(s), ` +
							`${row.inputTokens} in / ${row.outputTokens} out, ` +
							`$${row.costUsd.toFixed(4)}`,
					)
				console.log(
					colors.bold(
						`  total: ${totals.requests} request(s), ${totals.inputTokens} in / ` +
							`${totals.outputTokens} out, $${totals.costUsd.toFixed(4)}`,
					),
				)
			} finally {
				engine.close()
			}
			break
		}
		case "sessions": {
			const engine = await readOnlyEngine(engineOptions)
			try {
				const sessions = engine.listSessions()
				if (sessions.length === 0) {
					console.log(colors.dim("No sessions recorded for this project."))
					break
				}
				for (const session of sessions)
					console.log(`${session.createdAt}  ${session.id}  ${session.title}`)
				console.log(
					colors.dim(
						`\n${sessions.length} session(s). Scope a command with --session <id>.`,
					),
				)
			} finally {
				engine.close()
			}
			break
		}
		default:
			console.log(`OpenForge — open-source AI coding assistant

Usage:
  openforge run "<task>"   Run one task in the current project (--continue to resume)
  openforge chat           Interactive session
  openforge index          Show the project index
  openforge config         Show effective configuration
  openforge audit [json|csv]  Show or export the audit log
  openforge undo [N|list]  Revert the agent's file changes (--all, --path <p>)
  openforge stats          Token usage and estimated cost
  openforge sessions       Sessions recorded for this project
  openforge login [code|password|register|google|microsoft|apple]
                           Sign in (guest mode allows only local Ollama models)
  openforge whoami         Show the current account and unlocked providers
  openforge logout         Sign out

Flags:
  --project <dir>   Project root (default: cwd)
  --provider <id>   openai | anthropic | gemini | ollama
  --model <name>    Model name for the provider
  --yes, -y         Auto-approve safe commands (dangerous ones still ask)
  --dry-run         Read-only: plan and read, but never write or execute
  --continue, -c    Continue the most recent session of this project
  --budget <usd>    Stop the run once the estimated cost reaches this amount
  --session <id>    Resume / scope to one recorded session
  --all             With undo: revert every change of the session
  --path <p>        With undo: revert every change made to this file

Press Ctrl+C during a run to stop the agent (the running command is killed too).`)
	}
	rl.close()
}

main().catch((error) => {
	console.error(colors.red(String(error)))
	process.exit(1)
})
