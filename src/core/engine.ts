/**
 * OpenForgeEngine: the composition root of the core. Wires config,
 * storage, indexer, git, security and the agent together. Both the CLI
 * and the Electron main process use this facade.
 */
import { join } from "node:path";
import { Agent, type AgentResult } from "./agent/agent.js";
import { buildSystemPrompt } from "./agent/prompts.js";
import { loadProjectInstructions } from "./agent/instructions.js";
import {
  CheckpointManager,
  type CheckpointEntry,
  type RestoreResult,
} from "./checkpoints/checkpoints.js";
import { estimateCost, type UsageTotals } from "./usage/pricing.js";
import { loadConfig, globalConfigDir, type OpenForgeConfig } from "./config.js";
import { assertProviderAllowed } from "./auth/gate.js";
import { AuthService } from "./auth/service.js";
import { AuthStore } from "./auth/store.js";
import { createMailer } from "./auth/mailer.js";
import { Git } from "./git/git.js";
import { ProjectIndexer } from "./indexer/indexer.js";
import { createProvider } from "./providers/index.js";
import { SecurityGuard } from "./security/guard.js";
import { createStorage, type Storage } from "./storage/database.js";
import { builtinToolDefinitions } from "./tools/definitions.js";
import { ToolExecutor } from "./tools/executor.js";
import type {
  AgentEvent,
  ApprovalHandler,
  ChatMessage,
  Provider,
  ToolCall,
} from "./types.js";

export interface EngineOptions {
  projectRoot: string;
  /** Override the loaded config (e.g. from the UI settings screen). */
  config?: Partial<OpenForgeConfig>;
  /** Storage path; defaults to ~/.openforge/openforge.db. ":memory:" for tests. */
  dbPath?: string;
  /** Called when a command needs user confirmation. */
  approvalHandler?: ApprovalHandler;
  onEvent?: (event: AgentEvent) => void;
  /** Inject a custom provider (used by tests). */
  provider?: Provider;
  /** Dry run: the agent may read and plan, but no write or command runs. */
  dryRun?: boolean;
  /** Disable the checkpoint journal (used by tests). */
  checkpoints?: boolean;
  /** Reuse an existing session id instead of creating a new one. */
  sessionId?: string;
  /**
   * Replay the stored transcript of `sessionId` into the agent, so the model
   * continues the earlier conversation instead of starting from scratch.
   */
  resume?: boolean;
  /**
   * Skip the sign-in / provider check. Only for tests and for read-only
   * commands that inject their own provider (audit, stats, sessions, undo).
   */
  skipAuthGate?: boolean;
}

export class OpenForgeEngine {
  readonly projectRoot: string;
  readonly config: OpenForgeConfig;
  readonly indexer: ProjectIndexer;
  readonly git: Git;
  readonly checkpoints: CheckpointManager;
  readonly dryRun: boolean;
  private storage!: Storage;
  private guard!: SecurityGuard;
  private sessionId!: string;
  private agent!: Agent;
  private executor!: ToolExecutor;
  private provider!: Provider;
  private readonly options: EngineOptions;
  /** Aborted by cancel(); recreated for every run. */
  private abortController: AbortController | null = null;
  private closed = false;

  private constructor(options: EngineOptions) {
    this.options = options;
    this.projectRoot = options.projectRoot;
    const loaded = loadConfig(options.projectRoot);
    this.config = {
      ...loaded,
      ...options.config,
      apiKeys: { ...loaded.apiKeys, ...(options.config?.apiKeys ?? {}) },
      ui: { ...loaded.ui, ...(options.config?.ui ?? {}) },
    };
    this.indexer = new ProjectIndexer(this.projectRoot);
    this.git = new Git(this.projectRoot);
    this.dryRun = options.dryRun ?? false;
    this.checkpoints = new CheckpointManager(this.projectRoot, {
      persist: options.checkpoints !== false,
    });
  }

  static async create(options: EngineOptions): Promise<OpenForgeEngine> {
    const engine = new OpenForgeEngine(options);
    await engine.init();
    return engine;
  }

  private async init(): Promise<void> {
    const dbPath =
      this.options.dbPath ?? join(globalConfigDir(), "openforge.db");
    this.storage = await createStorage(dbPath, {
      onFallback: (reason) =>
        this.options.onEvent?.({
          type: "status",
          message: `SQLite unavailable (${reason}); using the JSON storage backend.`,
        }),
    });
    this.sessionId =
      this.options.sessionId ??
      this.storage.createSession(this.projectRoot, "session").id;

    this.guard = new SecurityGuard(this.projectRoot, {
      approvalHandler: this.options.approvalHandler,
      autoApprove: this.config.autoApprove,
      readOnly: this.dryRun,
      onAudit: (action, detail, approved) =>
        this.storage.logAction(this.sessionId, action, detail, approved),
    });

    this.indexer.index();
    const executor = new ToolExecutor({
      guard: this.guard,
      indexer: this.indexer,
      git: this.git,
      storage: this.storage,
      sessionId: this.sessionId,
      onEvent: this.options.onEvent,
      checkpoints: this.checkpoints,
    });
    this.executor = executor;

    // Enforce the account gate here rather than only in the UI/CLI: a guest
    // session must not be able to reach hosted providers through any caller.
    if (!this.options.provider && !this.options.skipAuthGate) {
      const auth = new AuthService(new AuthStore(), createMailer(this.config.smtp), {
        oauthClients: this.config.oauth,
      });
      assertProviderAllowed(auth.state(), this.config.provider);
    }
    const provider = this.options.provider ?? createProvider(this.config);
    this.provider = provider;
    const gitBranch = (await this.git.isRepo())
      ? await this.git.currentBranch()
      : null;
    const history = this.loadHistory();
    const instructions = loadProjectInstructions(this.projectRoot);
    if (instructions)
      this.options.onEvent?.({
        type: "status",
        message: `Using project instructions from ${instructions.source}.`,
      });

    this.agent = new Agent({
      provider,
      executor,
      tools: builtinToolDefinitions(),
      storage: this.storage,
      sessionId: this.sessionId,
      systemPrompt: buildSystemPrompt({
        projectRoot: this.projectRoot,
        projectSummary: this.indexer.summary(),
        gitBranch,
        platform: process.platform,
        dryRun: this.dryRun,
        instructions,
      }),
      maxIterations: this.config.maxIterations,
      temperature: this.config.temperature,
      onEvent: this.options.onEvent,
      ...(this.config.maxCostUsd > 0
        ? { maxCostUsd: this.config.maxCostUsd }
        : {}),
      ...(history.length ? { history } : {}),
    });
    if (history.length)
      this.options.onEvent?.({
        type: "status",
        message: `Resumed session ${this.sessionId} with ${history.length} earlier message(s).`,
      });
  }

  /**
   * Rebuild the agent transcript from storage so `--continue` picks up where
   * the previous run stopped.
   */
  private loadHistory(): ChatMessage[] {
    if (!this.options.resume || !this.options.sessionId) return [];
    const messages: ChatMessage[] = [];
    for (const record of this.storage.getMessages(this.sessionId)) {
      if (record.role === "user" || record.role === "system") {
        messages.push({ role: record.role, content: record.content });
        continue;
      }
      if (record.role === "assistant") {
        let toolCalls: ToolCall[] | undefined;
        try {
          const parsed = record.toolCalls ? JSON.parse(record.toolCalls) : null;
          if (Array.isArray(parsed) && parsed.length) toolCalls = parsed as ToolCall[];
        } catch {
          /* a malformed row must not break the resume */
        }
        messages.push({
          role: "assistant",
          content: record.content,
          ...(toolCalls ? { toolCalls } : {}),
        });
        continue;
      }
      if (record.role === "tool") {
        let toolCallId: string | undefined;
        try {
          const meta = record.toolCalls ? JSON.parse(record.toolCalls) : null;
          if (meta && typeof meta.toolCallId === "string") toolCallId = meta.toolCallId;
        } catch {
          /* ignore */
        }
        messages.push({
          role: "tool",
          content: record.content,
          ...(toolCallId ? { toolCallId } : {}),
        });
      }
    }
    return messages;
  }

  /** Run one natural-language task through the agent. */
  async runTask(task: string): Promise<AgentResult> {
    if (this.closed) throw new Error("This engine has been closed.");
    // A fresh controller per run: an AbortSignal cannot be un-aborted, so
    // stopping one task must not poison every following one.
    const controller = new AbortController();
    this.abortController = controller;
    this.agent.setSignal(controller.signal);
    this.executor.setSignal(controller.signal);
    try {
      return await this.agent.run(task);
    } finally {
      if (this.abortController === controller) this.abortController = null;
      this.agent.setSignal(undefined);
      this.executor.setSignal(undefined);
    }
  }

  /**
   * Stop the running task: the in-flight model request is aborted and the
   * running command's whole process tree is killed. Returns false when
   * nothing was running.
   */
  cancel(): boolean {
    if (!this.abortController || this.abortController.signal.aborted) return false;
    this.abortController.abort();
    return true;
  }

  /** True while a task is running and has not been cancelled. */
  get isRunning(): boolean {
    return this.abortController !== null && !this.abortController.signal.aborted;
  }

  get session(): string {
    return this.sessionId;
  }

  /**
   * Run a command typed by the user in the built-in terminal.
   * It goes through the same guard and audit log as agent commands, so UI
   * terminal activity is no longer invisible in `openforge audit`.
   */
  async runTerminalCommand(
    command: string,
    cwd?: string,
  ): Promise<string> {
    return this.executor.execute({
      id: `terminal-${Date.now()}`,
      name: "run_terminal",
      arguments: cwd ? { command, cwd } : { command },
    });
  }

  /** Checkpoints recorded during this session (oldest first). */
  listCheckpoints(): CheckpointEntry[] {
    return this.checkpoints.list();
  }

  /** Undo the agent's file changes. */
  undo(options: { steps?: number; path?: string; all?: boolean } = {}): RestoreResult {
    const result = options.path
      ? this.checkpoints.undoPath(options.path)
      : options.all
        ? this.checkpoints.undoAll()
        : this.checkpoints.undoLast(options.steps ?? 1);
    this.indexer.index();
    return result;
  }

  /** Aggregated token usage and estimated cost. */
  getUsageTotals(sessionId?: string): UsageTotals & {
    byModel: Array<{ provider: string; model: string } & UsageTotals>;
  } {
    const records = this.storage.getUsage(sessionId);
    const groups = new Map<string, { provider: string; model: string } & UsageTotals>();
    const totals: UsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
      costUsd: 0,
    };
    for (const record of records) {
      const key = `${record.provider}/${record.model}`;
      const cost = estimateCost(record.provider, record.model, record);
      const group =
        groups.get(key) ??
        {
          provider: record.provider,
          model: record.model,
          inputTokens: 0,
          outputTokens: 0,
          requests: 0,
          costUsd: 0,
        };
      group.inputTokens += record.inputTokens;
      group.outputTokens += record.outputTokens;
      group.requests += 1;
      group.costUsd += cost;
      groups.set(key, group);
      totals.inputTokens += record.inputTokens;
      totals.outputTokens += record.outputTokens;
      totals.requests += 1;
      totals.costUsd += cost;
    }
    return { ...totals, byModel: [...groups.values()] };
  }

  /**
   * Audit entries. By default this returns entries for EVERY session of
   * this project: `init()` always starts a fresh session, so scoping to
   * the current one made `openforge audit` always print nothing.
   */
  getAuditLog(options: { sessionId?: string; currentOnly?: boolean } = {}) {
    if (options.sessionId) return this.storage.getAuditLog(options.sessionId);
    if (options.currentOnly) return this.storage.getAuditLog(this.sessionId);
    const projectSessions = new Set(
      this.storage
        .listSessions()
        .filter((s) => s.projectRoot === this.projectRoot)
        .map((s) => s.id),
    );
    return this.storage
      .getAuditLog()
      .filter((entry) => projectSessions.has(entry.sessionId));
  }

  /**
   * Export the audit log for archiving or review. JSON keeps every field; CSV
   * is quoted properly so a command containing commas or quotes cannot break
   * (or inject into) the exported file.
   */
  exportAuditLog(format: "json" | "csv" = "json", sessionId?: string): string {
    const entries = this.getAuditLog(sessionId ? { sessionId } : {});
    if (format === "json") return JSON.stringify(entries, null, 2);
    const escape = (value: unknown): string => {
      const text = value === null || value === undefined ? "" : String(value);
      // Neutralise spreadsheet formula injection (=, +, -, @ prefixes).
      const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const header = "createdAt,sessionId,action,approved,detail";
    const rows = entries.map((entry) =>
      [
        entry.createdAt,
        entry.sessionId,
        entry.action,
        entry.approved ? "ALLOW" : "DENY",
        entry.detail,
      ]
        .map(escape)
        .join(","),
    );
    return [header, ...rows].join("\n");
  }

  listSessions() {
    return this.storage
      .listSessions()
      .filter((s) => s.projectRoot === this.projectRoot);
  }

  getMessages() {
    return this.storage.getMessages(this.sessionId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Stop whatever is still running before the storage handle goes away,
    // otherwise a late tool result would try to write to a closed database.
    this.cancel();
    this.storage.close();
  }
}

export { builtinToolDefinitions } from "./tools/definitions.js";
export { loadConfig, saveGlobalConfig, DEFAULT_MODELS } from "./config.js";
export type { OpenForgeConfig, ProviderId } from "./config.js";
export type { AgentEvent, ApprovalHandler, ApprovalRequest } from "./types.js";
