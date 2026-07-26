/**
 * Preload script: the only bridge between the sandboxed renderer and the
 * main process. Compiled to CommonJS (preload.cjs) as Electron requires.
 */
import { contextBridge, ipcRenderer } from "electron"

export interface OpenForgeApi {
	openProject(): Promise<string | null>
	currentProject(): Promise<string | null>
	fileTree(): Promise<unknown[]>
	readFile(path: string): Promise<string>
	runAgent(task: string): Promise<unknown>
	cancelAgent(): Promise<boolean>
	auditLog(): Promise<unknown[]>
	usageStats(): Promise<unknown>
	checkpoints(): Promise<unknown[]>
	undo(options?: { steps?: number; path?: string; all?: boolean }): Promise<unknown>
	gitDiff(): Promise<string>
	runTerminal(command: string): Promise<string>
	getConfig(): Promise<unknown>
	setConfig(patch: unknown): Promise<boolean>
	onAgentEvent(listener: (event: unknown) => void): () => void
	// accounts
	authState(): Promise<unknown>
	authProviders(): Promise<string[]>
	authGuest(): Promise<unknown>
	authLogout(): Promise<unknown>
	authRegister(email: string, password: string): Promise<unknown>
	authConfirmRegister(email: string, code: string): Promise<unknown>
	authLoginPassword(email: string, password: string): Promise<unknown>
	authConfirmLogin(email: string, code: string): Promise<unknown>
	authRequestCode(email: string): Promise<unknown>
	authLoginCode(email: string, code: string): Promise<unknown>
	authOAuth(provider: string): Promise<unknown>
}

const api: OpenForgeApi = {
	openProject: () => ipcRenderer.invoke("project:open"),
	currentProject: () => ipcRenderer.invoke("project:current"),
	fileTree: () => ipcRenderer.invoke("files:tree"),
	readFile: (path) => ipcRenderer.invoke("files:read", path),
	runAgent: (task) => ipcRenderer.invoke("agent:run", task),
	cancelAgent: () => ipcRenderer.invoke("agent:cancel"),
	auditLog: () => ipcRenderer.invoke("agent:audit"),
	// These three main-process handlers existed but had no bridge, so the
	// desktop app could never reach usage stats, checkpoints or undo.
	usageStats: () => ipcRenderer.invoke("agent:stats"),
	checkpoints: () => ipcRenderer.invoke("agent:checkpoints"),
	undo: (options) => ipcRenderer.invoke("agent:undo", options ?? {}),
	gitDiff: () => ipcRenderer.invoke("git:diff"),
	runTerminal: (command) => ipcRenderer.invoke("terminal:run", command),
	getConfig: () => ipcRenderer.invoke("config:get"),
	setConfig: (patch) => ipcRenderer.invoke("config:set", patch),
	onAgentEvent: (listener) => {
		const wrapped = (_event: unknown, payload: unknown) => listener(payload)
		ipcRenderer.on("agent:event", wrapped)
		return () => {
			ipcRenderer.removeListener("agent:event", wrapped)
		}
	},
	authState: () => ipcRenderer.invoke("auth:state"),
	authProviders: () => ipcRenderer.invoke("auth:providers"),
	authGuest: () => ipcRenderer.invoke("auth:guest"),
	authLogout: () => ipcRenderer.invoke("auth:logout"),
	authRegister: (email, password) => ipcRenderer.invoke("auth:register", email, password),
	authConfirmRegister: (email, code) => ipcRenderer.invoke("auth:confirmRegister", email, code),
	authLoginPassword: (email, password) => ipcRenderer.invoke("auth:loginPassword", email, password),
	authConfirmLogin: (email, code) => ipcRenderer.invoke("auth:confirmLogin", email, code),
	authRequestCode: (email) => ipcRenderer.invoke("auth:requestCode", email),
	authLoginCode: (email, code) => ipcRenderer.invoke("auth:loginCode", email, code),
	authOAuth: (provider) => ipcRenderer.invoke("auth:oauth", provider),
}

contextBridge.exposeInMainWorld("openforge", api)
