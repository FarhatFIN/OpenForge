/**
 * Electron main process: creates the window and exposes the core engine
 * to the renderer over IPC. All privileged work (files, terminal, LLM
 * calls, accounts) happens here; the renderer is sandboxed UI only.
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron"
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, dirname, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { OpenForgeEngine } from "../core/engine.js"
import { loadConfig, saveGlobalConfig } from "../core/config.js"
import type { OpenForgeConfig } from "../core/config.js"
import type { AgentEvent, ApprovalRequest } from "../core/types.js"
import {
	AuthService,
	AuthStore,
	createMailer,
	allowedProviders,
	isProviderAllowed,
} from "../core/auth/index.js"
import type { OAuthProviderId } from "../core/auth/index.js"

const __dirname = dirname(fileURLToPath(import.meta.url))

let mainWindow: BrowserWindow | null = null
let engine: OpenForgeEngine | null = null
let projectRoot: string | null = null
let auth: AuthService | null = null

function getAuth(): AuthService {
	if (!auth) {
		const cfg = loadConfig(projectRoot ?? undefined)
		auth = new AuthService(new AuthStore(), createMailer(cfg.smtp), {
			oauthClients: cfg.oauth,
			openUrl: (url) => void shell.openExternal(url),
		})
	}
	return auth
}

function createWindow(): void {
	mainWindow = new BrowserWindow({
		width: 1360,
		height: 860,
		minWidth: 920,
		minHeight: 580,
		backgroundColor: loadConfig().ui.mode === "light" ? "#f6f8fa" : "#0d1117",
		title: "OpenForge",
		webPreferences: {
			preload: join(__dirname, "preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			// Defence in depth: even if the renderer is compromised (a malicious
			// dependency, injected script), it runs inside the OS sandbox with no
			// Node access and cannot reach other windows.
			sandbox: true,
			nodeIntegrationInWorker: false,
			nodeIntegrationInSubFrames: false,
			webviewTag: false,
			allowRunningInsecureContent: false,
			experimentalFeatures: false,
		},
	})
	hardenWebContents(mainWindow)
	const devServer = process.env.VITE_DEV_SERVER_URL
	if (devServer) {
		void mainWindow.loadURL(devServer)
		mainWindow.webContents.openDevTools({ mode: "detach" })
	} else {
		void mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
	}
}

/** Allowed navigation targets: the bundled app, or the dev server. */
function isAllowedNavigation(target: string): boolean {
	const devServer = process.env.VITE_DEV_SERVER_URL
	try {
		const url = new URL(target)
		if (url.protocol === "file:") return true
		return Boolean(devServer && target.startsWith(devServer))
	} catch {
		return false
	}
}

/**
 * Lock the window down:
 *  - no in-app navigation to remote origins (one malicious link in model
 *    output could otherwise turn the app window into a browser pointed at an
 *    attacker page, with the preload bridge still attached);
 *  - external links open in the real browser instead of a new window;
 *  - permission requests (camera, geolocation, ...) are denied;
 *  - a Content-Security-Policy is enforced at the session level, not only as
 *    a meta tag inside index.html (which a compromised page can bypass).
 */
function hardenWebContents(window: BrowserWindow): void {
	const contents = window.webContents
	contents.on("will-navigate", (event, url) => {
		if (!isAllowedNavigation(url)) event.preventDefault()
	})
	contents.on("will-attach-webview", (event) => event.preventDefault())
	contents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("https://")) void shell.openExternal(url)
		return { action: "deny" }
	})
	contents.session.setPermissionRequestHandler((_wc, _permission, callback) =>
		callback(false),
	)
	contents.session.setPermissionCheckHandler(() => false)
	const csp = process.env.VITE_DEV_SERVER_URL
		? "default-src 'self' 'unsafe-inline' data: ws: http://localhost:* http://127.0.0.1:*"
		: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
	contents.session.webRequest.onHeadersReceived((details, callback) => {
		callback({
			responseHeaders: {
				...details.responseHeaders,
				"Content-Security-Policy": [csp],
				"X-Content-Type-Options": ["nosniff"],
			},
		})
	})
}

/**
 * Only accept IPC from our own window. Without this check, any frame or popup
 * that manages to load inside the app can invoke privileged handlers such as
 * `terminal:run`.
 */
function assertTrustedSender(event: Electron.IpcMainInvokeEvent): void {
	if (!mainWindow || event.sender !== mainWindow.webContents)
		throw new Error("Rejected an IPC call from an untrusted sender.")
}

function sendEvent(event: AgentEvent): void {
	mainWindow?.webContents.send("agent:event", event)
}

/** Ask the user to approve a command via a native dialog. */
async function approvalHandler(request: ApprovalRequest): Promise<boolean> {
	if (!mainWindow) return false
	const { response } = await dialog.showMessageBox(mainWindow, {
		type: "warning",
		title: "OpenForge — approval required",
		message: request.reason,
		detail: request.detail,
		buttons: ["Reject", "Allow once"],
		defaultId: 0,
		cancelId: 0,
	})
	return response === 1
}

async function ensureEngine(): Promise<OpenForgeEngine> {
	if (!projectRoot) throw new Error("No project is open.")
	if (!engine) {
		engine = await OpenForgeEngine.create({
			projectRoot,
			approvalHandler,
			onEvent: sendEvent,
		})
	}
	return engine
}

const IGNORED = new Set(["node_modules", ".git", "dist", "build", "coverage"])

interface FileNode {
	name: string
	path: string
	type: "file" | "dir"
	children?: FileNode[]
}

function listTree(root: string, dir: string, depth: number): FileNode[] {
	if (depth > 6) return []
	let names: string[] = []
	try {
		names = readdirSync(dir).filter((n) => !n.startsWith(".") && !IGNORED.has(n))
	} catch {
		return []
	}
	const nodes: FileNode[] = []
	for (const name of names.sort()) {
		const full = join(dir, name)
		let isDir = false
		try {
			// lstat, not stat: a symlink to "/" would otherwise be walked and the
			// whole filesystem listed in the project tree.
			const stat = lstatSync(full)
			if (stat.isSymbolicLink()) continue
			if (!stat.isDirectory() && !stat.isFile()) continue
			isDir = stat.isDirectory()
		} catch {
			continue
		}
		const rel = relative(root, full).split(sep).join("/")
		nodes.push(
			isDir
				? { name, path: rel, type: "dir", children: listTree(root, full, depth + 1) }
				: { name, path: rel, type: "file" },
		)
	}
	nodes.sort((a, b) => (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1))
	return nodes
}

function registerIpc(): void {
	// Every privileged channel goes through the sender check first.
	const handle = (
		channel: string,
		listener: (event: Electron.IpcMainInvokeEvent, ...args: never[]) => unknown,
	): void => {
		ipcMain.handle(channel, (event, ...args) => {
			assertTrustedSender(event)
			return (listener as (e: Electron.IpcMainInvokeEvent, ...a: unknown[]) => unknown)(
				event,
				...args,
			)
		})
	}

	handle("project:open", async () => {
		if (!mainWindow) return null
		const result = await dialog.showOpenDialog(mainWindow, {
			properties: ["openDirectory"],
		})
		if (result.canceled || result.filePaths.length === 0) return null
		projectRoot = result.filePaths[0]
		try {
			engine?.close()
		} catch {
			/* already closed */
		}
		engine = null
		return projectRoot
	})

	handle("project:current", () => projectRoot)

	handle("files:tree", () => {
		if (!projectRoot) return []
		return listTree(projectRoot, projectRoot, 0)
	})

	handle("files:read", async (_event, relPath: string) => {
		if (!projectRoot) throw new Error("No project is open.")
		// Route through the security guard so secrets (.env, keys, ...) and
		// symlink escapes are blocked in the UI exactly as they are for the agent.
		if (typeof relPath !== "string" || relPath.length > 4096)
			throw new Error("Invalid file path.")
		const { SecurityGuard } = await import("../core/security/guard.js")
		const config = loadConfig(projectRoot)
		// Reuse the project's real policy instead of a throwaway guard with
		// autoApprove: true, which silently ignored the configured limits.
		const guard = new SecurityGuard(projectRoot, { autoApprove: config.autoApprove })
		const full = guard.resolvePath(relPath, "read")
		const stat = statSync(full)
		if (!stat.isFile()) throw new Error("Not a regular file.")
		if (stat.size > 5 * 1024 * 1024) throw new Error("This file is too large to preview.")
		return readFileSync(full, "utf8").slice(0, 500_000)
	})

	handle("agent:run", async (_event, task: string) => {
		const config = loadConfig(projectRoot ?? undefined)
		if (!isProviderAllowed(getAuth().state(), config.provider)) {
			throw new Error(
				"Guest mode is limited to local models (Ollama). Sign in to use all providers.",
			)
		}
		const eng = await ensureEngine()
		// One agent per engine: a second concurrent run would interleave into the
		// same transcript and produce an invalid message sequence.
		if (eng.isRunning)
			throw new Error("A task is already running. Stop it before starting another.")
		return eng.runTask(task)
	})

	handle("agent:cancel", () => {
		// No engine yet means nothing is running; never create one just to cancel.
		if (!engine) return false
		return engine.cancel()
	})

	handle("agent:audit", async () => {
		const eng = await ensureEngine()
		return eng.getAuditLog()
	})

	handle("agent:stats", async () => {
		const eng = await ensureEngine()
		return eng.getUsageTotals()
	})

	handle("agent:checkpoints", async () => {
		const eng = await ensureEngine()
		return eng.listCheckpoints()
	})

	handle(
		"agent:undo",
		async (_event, options: { steps?: number; path?: string; all?: boolean } = {}) => {
			const eng = await ensureEngine()
			return eng.undo(options)
		},
	)

	handle("git:diff", async () => {
		const eng = await ensureEngine()
		return (await eng.git.isRepo()) ? eng.git.diff() : ""
	})

	handle("terminal:run", async (_event, command: string) => {
		const eng = await ensureEngine()
		// Runs through the engine, so terminal activity lands in the same audit
		// log as the agent's commands (it used to use a throwaway no-op storage).
		return eng.runTerminalCommand(command)
	})

	handle("config:get", () => {
		const config = loadConfig(projectRoot ?? undefined)
		const mask = (value?: string) => (value ? "•••set•••" : "")
		return {
			...config,
			apiKeys: Object.fromEntries(
				Object.entries(config.apiKeys).map(([k, v]) => [k, mask(v)]),
			),
			smtp: config.smtp ? { ...config.smtp, pass: mask(config.smtp.pass) } : undefined,
			// The UI only needs to know WHETHER a provider is configured. Sending
			// clientSecret to the renderer put an OAuth secret one XSS away from
			// being stolen.
			oauth: config.oauth
				? (Object.fromEntries(
						Object.entries(config.oauth).map(([provider, value]) => [
							provider,
							{ clientId: value?.clientId ?? "", clientSecret: mask(value?.clientSecret) },
						]),
					) as typeof config.oauth)
				: undefined,
		}
	})

	handle("config:set", (_event, patch: Partial<OpenForgeConfig>) => {
		// Only persist keys the user actually typed (not the mask). An empty
		// string is kept on purpose: it is how the UI removes a stored key
		// (saveGlobalConfig deletes empty entries). Filtering it out here meant
		// a key could be added but never revoked.
		if (patch.apiKeys) {
			patch.apiKeys = Object.fromEntries(
				Object.entries(patch.apiKeys).filter(
					([, v]) => typeof v === "string" && !v.includes("•"),
				),
			)
		}
		if (patch.smtp?.pass?.includes("•")) {
			patch.smtp = { ...patch.smtp, pass: loadConfig().smtp?.pass ?? "" }
		}
		if (patch.oauth) {
			const current = (loadConfig().oauth ?? {}) as Record<string, { clientSecret?: string }>
			patch.oauth = Object.fromEntries(
				Object.entries(patch.oauth).map(([provider, value]) => [
					provider,
					{
						...value,
						clientSecret: value?.clientSecret?.includes("•")
							? current[provider]?.clientSecret
							: value?.clientSecret,
					},
				]),
			) as typeof patch.oauth
		}
		saveGlobalConfig(patch)
		try {
			engine?.close()
		} catch {
			/* already closed */
		}
		engine = null // recreate with the new config on next use
		auth = null // pick up new SMTP / OAuth settings
		return true
	})

	// ---- accounts ----

	handle("auth:state", () => getAuth().state())
	handle("auth:providers", () => allowedProviders(getAuth().state()))
	handle("auth:guest", () => getAuth().continueAsGuest())
	handle("auth:logout", () => getAuth().logout())
	handle("auth:register", (_e, email: string, password: string) =>
		getAuth().register(email, password),
	)
	handle("auth:confirmRegister", (_e, email: string, code: string) =>
		getAuth().confirmRegister(email, code),
	)
	handle("auth:loginPassword", (_e, email: string, password: string) =>
		getAuth().loginWithPassword(email, password),
	)
	handle("auth:confirmLogin", (_e, email: string, code: string) =>
		getAuth().confirmLogin(email, code),
	)
	handle("auth:requestCode", (_e, email: string) => getAuth().requestLoginCode(email))
	handle("auth:loginCode", (_e, email: string, code: string) =>
		getAuth().loginWithCode(email, code),
	)
	handle("auth:oauth", (_e, provider: OAuthProviderId) =>
		getAuth().loginWithOAuth(provider),
	)
}

app.whenReady().then(() => {
	registerIpc()
	createWindow()
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow()
	})
})

function closeEngine(): void {
	try {
		engine?.close()
	} catch (error) {
		console.warn("[openforge] Engine shutdown failed:", error)
	} finally {
		engine = null
	}
}

app.on("window-all-closed", () => {
	closeEngine()
	if (process.platform !== "darwin") app.quit()
})

// Flush the SQLite handle even when the app quits without closing the window
// first (Cmd+Q, OS shutdown, an auto-update restart).
app.on("before-quit", closeEngine)

// Any additional web contents (dev tools, popups) get the same restrictions.
app.on("web-contents-created", (_event, contents) => {
	contents.on("will-navigate", (navigationEvent, url) => {
		if (!isAllowedNavigation(url)) navigationEvent.preventDefault()
	})
	contents.setWindowOpenHandler(() => ({ action: "deny" }))
})
