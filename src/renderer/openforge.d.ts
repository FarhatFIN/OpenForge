import type { AgentEvent } from "../core/types"
import type { OpenForgeConfig } from "../core/config"

export interface FileNode {
	name: string
	path: string
	type: "file" | "dir"
	children?: FileNode[]
}

export interface AuditEntry {
	id: string
	sessionId: string
	action: string
	detail: string
	approved: boolean
	createdAt: string
}

export interface PublicUser {
	id: string
	email: string
	name?: string
	oauthProviders: string[]
}

export type AuthState =
	| { status: "signed_out" }
	| { status: "guest" }
	| { status: "signed_in"; user: PublicUser }

export interface CodeStepResult {
	ok: boolean
	error?: string
	devCode?: string
	message?: string
}

export interface AuthActionResult {
	ok: boolean
	error?: string
	state?: AuthState
}

export interface UsageTotals {
	inputTokens: number
	outputTokens: number
	requests: number
	costUsd: number
	byModel: Array<{
		provider: string
		model: string
		inputTokens: number
		outputTokens: number
		requests: number
		costUsd: number
	}>
}

export interface CheckpointEntry {
	id: string
	createdAt: string
	path: string
	action: string
	before: string | null
	tooLarge?: boolean
}

export interface RestoreResult {
	restored: string[]
	deleted: string[]
	failed: Array<{ path: string; error: string }>
}

export interface AgentRunResult {
	summary: string
	iterations: number
	toolCallCount: number
	stopped: "completed" | "max_iterations" | "error" | "cancelled" | "budget_exceeded"
	usage: { inputTokens: number; outputTokens: number; requests: number; costUsd: number }
	retries: number
}

export interface OpenForgeApi {
	openProject(): Promise<string | null>
	currentProject(): Promise<string | null>
	fileTree(): Promise<FileNode[]>
	readFile(path: string): Promise<string>
	runAgent(task: string): Promise<AgentRunResult>
	cancelAgent(): Promise<boolean>
	auditLog(): Promise<AuditEntry[]>
	usageStats(): Promise<UsageTotals>
	checkpoints(): Promise<CheckpointEntry[]>
	undo(options?: { steps?: number; path?: string; all?: boolean }): Promise<RestoreResult>
	gitDiff(): Promise<string>
	runTerminal(command: string): Promise<string>
	getConfig(): Promise<OpenForgeConfig>
	setConfig(patch: Partial<OpenForgeConfig>): Promise<boolean>
	onAgentEvent(listener: (event: AgentEvent) => void): () => void
	// accounts
	authState(): Promise<AuthState>
	authProviders(): Promise<string[]>
	authGuest(): Promise<AuthState>
	authLogout(): Promise<AuthState>
	authRegister(email: string, password: string): Promise<CodeStepResult>
	authConfirmRegister(email: string, code: string): Promise<AuthActionResult>
	authLoginPassword(email: string, password: string): Promise<CodeStepResult>
	authConfirmLogin(email: string, code: string): Promise<AuthActionResult>
	authRequestCode(email: string): Promise<CodeStepResult>
	authLoginCode(email: string, code: string): Promise<AuthActionResult>
	authOAuth(provider: "google" | "microsoft" | "apple"): Promise<AuthActionResult>
}

declare global {
	interface Window {
		openforge: OpenForgeApi
	}
}

export {}
