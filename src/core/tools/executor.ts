/**
 * ToolExecutor: executes tool calls issued by the model.
 * Every filesystem access goes through the SecurityGuard;
 * every terminal command goes through approval screening.
 * Tool failures are returned to the model as text so it can recover.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { shellCommand, shellName } from "../platform/shell.js";
import { scrubEnvironment } from "../security/env.js";
import type { CheckpointManager } from "../checkpoints/checkpoints.js";
import type { Git } from "../git/git.js";
import type { ProjectIndexer } from "../indexer/indexer.js";
import type { SecurityGuard } from "../security/guard.js";
import type { Storage } from "../storage/database.js";
import {
  SecurityError,
  type AgentEvent,
  type TodoItem,
  type ToolCall,
} from "../types.js";

const MAX_READ_CHARS = 60_000;
/** Refuse to slurp huge files into memory (DoS guard). */
const MAX_READ_BYTES = 8 * 1024 * 1024;
/** Refuse absurdly large writes coming from a runaway model. */
const MAX_WRITE_CHARS = 5 * 1024 * 1024;
/** Globs longer than this, or with too many wildcards, can trigger catastrophic backtracking. */
const MAX_GLOB_LENGTH = 512;
const MAX_GLOB_WILDCARDS = 24;
const MAX_COMMAND_OUTPUT = 20_000;
/** A task list longer than this is a sign the model is planning, not working. */
const MAX_TODOS = 40;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export interface ToolContext {
  guard: SecurityGuard;
  indexer: ProjectIndexer;
  git: Git;
  storage: Storage;
  sessionId: string;
  onEvent?: (event: AgentEvent) => void;
  commandTimeoutMs?: number;
  /** Snapshots taken before every mutation, powering `revert_changes`. */
  checkpoints?: CheckpointManager;
  /** Stops a running command when the user cancels the task. */
  signal?: AbortSignal;
  /**
   * Routes MCP tool calls. Injected by the engine so the executor stays
   * unaware of how MCP servers are managed.
   */
  mcp?: {
    handles(name: string): boolean;
    call(
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<string>;
  };
  /**
   * Runs the `task` tool. Injected by the engine because building a subagent
   * needs the provider and the full tool list, which live a layer above.
   */
  spawnSubagent?: (request: {
    description: string;
    prompt: string;
    mode: "research" | "general";
  }) => Promise<string>;
}

interface EditOperation {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

/** Parse the `edits` argument of multi_edit. Throws with an actionable message. */
function parseEdits(value: unknown): EditOperation[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error('"edits" must be a non-empty array of edit objects.');
  if (value.length > 100)
    throw new Error(`"edits" has ${value.length} entries (max 100).`);
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object")
      throw new Error(`edits[${index}] must be an object.`);
    const edit = raw as Record<string, unknown>;
    const oldString = edit.old_string;
    const newString = edit.new_string;
    if (typeof oldString !== "string" || oldString.length === 0)
      throw new Error(`edits[${index}].old_string must be a non-empty string.`);
    if (typeof newString !== "string")
      throw new Error(`edits[${index}].new_string must be a string.`);
    return {
      oldString,
      newString,
      replaceAll: edit.replace_all === true,
    };
  });
}

function asString(value: unknown, name: string): string {
  if (typeof value !== "string")
    throw new Error(`Argument "${name}" must be a string.`);
  return value;
}

/** Turn a glob such as "src/**\/*.ts" into an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  // Guard against ReDoS: a pattern like "**a**a**a**a**a" compiles to nested
  // quantifiers whose match time grows exponentially with the input length.
  if (typeof glob !== "string" || glob.includes("\0"))
    throw new Error("Invalid glob pattern.");
  if (glob.length > MAX_GLOB_LENGTH)
    throw new Error(
      `Glob pattern is too long (${glob.length} chars, max ${MAX_GLOB_LENGTH}).`,
    );
  const wildcards = (glob.match(/[*?]/g) ?? []).length;
  if (wildcards > MAX_GLOB_WILDCARDS)
    throw new Error(
      `Glob pattern has too many wildcards (${wildcards}, max ${MAX_GLOB_WILDCARDS}).`,
    );
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        // "**/" matches any number of directories, including none.
        if (glob[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export class ToolExecutor {
  lastPlan: string[] = [];
  /** Live task list maintained by todo_write; survives across turns. */
  todos: TodoItem[] = [];

  constructor(private readonly ctx: ToolContext) {}

  /** Swap the cancellation signal between runs (see Agent.setSignal). */
  setSignal(signal: AbortSignal | undefined): void {
    this.ctx.signal = signal;
  }

  /** Execute one tool call and always return a string for the model. */
  async execute(call: ToolCall): Promise<string> {
    try {
      return await this.dispatch(call);
    } catch (error) {
      if (error instanceof SecurityError) return `SECURITY: ${error.message}`;
      const message = error instanceof Error ? error.message : String(error);
      return `ERROR: ${message}`;
    }
  }

  private async dispatch(call: ToolCall): Promise<string> {
    const args = call.arguments ?? {};
    switch (call.name) {
      case "read_file":
        return this.readFile(
          asString(args.path, "path"),
          typeof args.offset === "number" ? args.offset : 1,
          typeof args.limit === "number" ? args.limit : undefined,
        );
      case "write_file":
        return this.writeFile(
          asString(args.path, "path"),
          asString(args.content, "content"),
        );
      case "edit_file":
        return this.editFile(
          asString(args.path, "path"),
          asString(args.old_string, "old_string"),
          asString(args.new_string, "new_string"),
          args.replace_all === true,
        );
      case "multi_edit":
        return this.multiEdit(asString(args.path, "path"), parseEdits(args.edits));
      case "search_code":
        return this.searchCode(
          asString(args.query, "query"),
          args.regex === true,
          typeof args.path_filter === "string" ? args.path_filter : undefined,
          typeof args.context === "number" ? args.context : 0,
        );
      case "run_terminal":
        return this.runTerminal(
          asString(args.command, "command"),
          typeof args.cwd === "string" ? args.cwd : undefined,
        );
      case "git_diff":
        return this.gitDiff(
          args.staged === true,
          typeof args.path === "string" ? args.path : undefined,
        );
      case "git_status":
        return this.gitStatus();
      case "git_log":
        return this.gitLog(
          typeof args.limit === "number" ? args.limit : undefined,
        );
      case "list_files":
        return this.listFiles(
          typeof args.path === "string" ? args.path : ".",
          typeof args.glob === "string" ? args.glob : undefined,
          args.recursive !== false,
        );
      case "find_symbol":
        return this.findSymbol(asString(args.name, "name"));
      case "impact_of":
        return this.impactOf(asString(args.path, "path"));
      case "revert_changes":
        return this.revertChanges(
          typeof args.steps === "number" ? args.steps : undefined,
          typeof args.path === "string" ? args.path : undefined,
          args.all === true,
        );
      case "create_plan":
        return this.createPlan(args.steps);
      case "task":
        return this.runSubagent(
          asString(args.description, "description"),
          asString(args.prompt, "prompt"),
          args.mode === "general" ? "general" : "research",
        );
      case "todo_write":
        return this.writeTodos(args.todos);
      case "todo_read":
        return this.readTodos();
      default:
        // MCP tools are namespaced (mcp__server__tool) and resolved last, so a
        // server can never shadow a built-in.
        if (this.ctx.mcp?.handles(call.name))
          return this.ctx.mcp.call(call.name, args, this.ctx.signal);
        return `ERROR: Unknown tool "${call.name}".`;
    }
  }

  private readFile(path: string, offset: number, limit?: number): string {
    const absolute = this.ctx.guard.resolvePath(path, "read");
    if (!existsSync(absolute)) return `ERROR: File not found: ${path}`;
    const stat = statSync(absolute);
    if (stat.isDirectory())
      return `ERROR: ${path} is a directory. Use list_files instead.`;
    // Check the size BEFORE reading: reading first and truncating afterwards
    // still pulls the whole file into memory.
    if (stat.size > MAX_READ_BYTES)
      return `ERROR: ${path} is ${Math.round(stat.size / 1024)} KB, which exceeds the ${Math.round(MAX_READ_BYTES / 1024)} KB read limit. Use search_code to find the relevant part.`;
    const raw = readFileSync(absolute, "utf8");
    if (raw.length === 0) return "(empty file)";
    const lines = raw.split("\n");
    const start = Math.max(1, Math.floor(offset));
    if (start > lines.length)
      return `ERROR: offset ${start} is past the end of ${path} (${lines.length} lines).`;
    const safeLimit =
      limit !== undefined && limit > 0 ? Math.floor(limit) : undefined;
    const end = safeLimit
      ? Math.min(lines.length, start + safeLimit - 1)
      : lines.length;
    let output = "";
    for (let i = start; i <= end; i++) {
      output += `${String(i).padStart(5)}| ${lines[i - 1]}\n`;
      if (output.length > MAX_READ_CHARS) {
        output += `... truncated at line ${i} of ${lines.length}. Use offset=${i + 1} to continue.`;
        break;
      }
    }
    return output || "(empty file)";
  }

  private writeFile(path: string, content: string): string {
    if (content.length > MAX_WRITE_CHARS)
      return `ERROR: Refusing to write ${content.length} chars to ${path} (limit ${MAX_WRITE_CHARS}).`;
    const absolute = this.ctx.guard.resolvePath(path, "write");
    mkdirSync(dirname(absolute), { recursive: true });
    const existed = existsSync(absolute);
    if (existed && readFileSync(absolute, "utf8") === content)
      return `${path} already has exactly this content; nothing was written.`;
    this.ctx.checkpoints?.record(absolute, "write_file");
    writeFileSync(absolute, content, "utf8");
    // Keep project awareness correct after the agent creates a new file.
    // Refresh just this file: a full re-walk of the project after every single
    // write made large repositories crawl.
    this.ctx.indexer.refreshFile(absolute);
    return `${existed ? "Overwrote" : "Created"} ${path} (${content.length} chars). Revert with revert_changes.`;
  }

  private editFile(
    path: string,
    oldString: string,
    newString: string,
    replaceAll: boolean,
  ): string {
    if (oldString.length === 0)
      return "ERROR: old_string must not be empty. Provide an exact, non-empty anchor.";
    if (newString.length > MAX_WRITE_CHARS)
      return `ERROR: Refusing to write ${newString.length} chars to ${path} (limit ${MAX_WRITE_CHARS}).`;
    const absolute = this.ctx.guard.resolvePath(path, "write");
    if (!existsSync(absolute)) return `ERROR: File not found: ${path}`;
    if (statSync(absolute).size > MAX_READ_BYTES)
      return `ERROR: ${path} is too large to edit in place.`;
    const content = readFileSync(absolute, "utf8");
    const occurrences = content.split(oldString).length - 1;
    if (occurrences === 0)
      return `ERROR: old_string not found in ${path}. Read the file again and copy the text exactly.`;
    if (occurrences > 1 && !replaceAll)
      return `ERROR: old_string matches ${occurrences} times in ${path}. Provide a longer unique string or set replace_all=true.`;
    const updated = replaceAll
      ? content.split(oldString).join(newString)
      : content.replace(oldString, newString);
    this.ctx.checkpoints?.record(absolute, "edit_file");
    writeFileSync(absolute, updated, "utf8");
    this.ctx.indexer.refreshFile(absolute);
    return `Edited ${path}: replaced ${replaceAll ? occurrences : 1} occurrence(s).`;
  }

  /**
   * Apply several replacements to one file atomically.
   *
   * Each edit is validated and applied in order against the in-memory content;
   * if ANY of them fails (anchor missing or ambiguous) nothing is written at
   * all. A sequence of single edit_file calls could leave the file
   * half-modified when the third of five anchors did not match.
   */
  private multiEdit(path: string, edits: EditOperation[]): string {
    const absolute = this.ctx.guard.resolvePath(path, "write");
    if (!existsSync(absolute)) return `ERROR: File not found: ${path}`;
    if (statSync(absolute).size > MAX_READ_BYTES)
      return `ERROR: ${path} is too large to edit in place.`;
    const original = readFileSync(absolute, "utf8");
    let content = original;
    let replacements = 0;
    for (const [index, edit] of edits.entries()) {
      const occurrences = content.split(edit.oldString).length - 1;
      if (occurrences === 0)
        return `ERROR: edits[${index}].old_string was not found in ${path} (no edit was applied; the file is unchanged). Re-read the file and copy the text exactly.`;
      if (occurrences > 1 && !edit.replaceAll)
        return `ERROR: edits[${index}].old_string matches ${occurrences} times in ${path} (no edit was applied). Use a longer anchor or set replace_all=true.`;
      content = edit.replaceAll
        ? content.split(edit.oldString).join(edit.newString)
        : content.replace(edit.oldString, edit.newString);
      replacements += edit.replaceAll ? occurrences : 1;
    }
    if (content.length > MAX_WRITE_CHARS)
      return `ERROR: The result would be ${content.length} chars (limit ${MAX_WRITE_CHARS}); no edit was applied.`;
    if (content === original)
      return `${path} is unchanged after ${edits.length} edit(s); nothing was written.`;
    this.ctx.checkpoints?.record(absolute, "multi_edit");
    writeFileSync(absolute, content, "utf8");
    this.ctx.indexer.refreshFile(absolute);
    return `Applied ${edits.length} edit(s) to ${path} (${replacements} replacement(s)). Revert with revert_changes.`;
  }

  private searchCode(
    query: string,
    regex: boolean,
    pathFilter?: string,
    context = 0,
  ): string {
    const matches = this.ctx.indexer.searchCode(query, { regex, pathFilter });
    if (matches.length === 0) return `No matches for "${query}".`;

    const ctxLines = Math.max(0, Math.min(5, Math.floor(context)));
    if (ctxLines === 0) {
      return matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n");
    }

    // grep -C style: per file, merge overlapping [line-ctx, line+ctx] windows.
    const byFile = new Map<string, Set<number>>();
    for (const m of matches) {
      let set = byFile.get(m.path);
      if (!set) {
        set = new Set<number>();
        byFile.set(m.path, set);
      }
      set.add(m.line);
    }

    const out: string[] = [];
    const MAX_OUT_LINES = 400;
    for (const [path, hitLines] of byFile) {
      if (out.length >= MAX_OUT_LINES) break;
      let all: string[];
      try {
        const abs = this.ctx.guard.resolvePath(path, "read");
        if (!existsSync(abs)) continue;
        all = readFileSync(abs, "utf8").split(/\r?\n/);
      } catch {
        continue; // unreadable file: fall back to bare match lines below
      }

      const sorted = [...hitLines].sort((a, b) => a - b);
      const ranges: Array<[number, number]> = [];
      for (const ln of sorted) {
        const start = Math.max(1, ln - ctxLines);
        const end = Math.min(all.length, ln + ctxLines);
        const last = ranges[ranges.length - 1];
        if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
      }

      out.push(`${path}:`);
      for (const [s, e] of ranges) {
        if (s > 1 && out.push("…") > MAX_OUT_LINES) break;
        for (let i = s; i <= e; i++) {
          out.push(`${i}${hitLines.has(i) ? ":" : "-"} ${all[i - 1]}`);
          if (out.length >= MAX_OUT_LINES) break;
        }
        if (e < all.length) out.push("…");
      }
      out.push("");
    }

    const trimmed =
      out.length >= MAX_OUT_LINES
        ? `${out.slice(0, MAX_OUT_LINES).join("\n")}\n... output truncated`
        : out.join("\n").replace(/\n+$/, "");
    return trimmed || `No matches for "${query}".`;
  }

  private async runTerminal(command: string, cwd?: string): Promise<string> {
    if (typeof command !== "string" || !command.trim())
      return "ERROR: command must be a non-empty string.";
    // The working directory must be inside the project jail as well: a cwd of
    // "../../" would otherwise let a perfectly innocent-looking command run
    // anywhere on the machine.
    let workdir: string;
    try {
      workdir = cwd ? this.ctx.guard.resolvePath(cwd, "read") : this.ctx.guard.root;
      if (cwd && (!existsSync(workdir) || !statSync(workdir).isDirectory()))
        return `ERROR: Working directory not found: ${cwd}`;
    } catch (error) {
      if (error instanceof SecurityError) return `REJECTED: ${error.message}`;
      throw error;
    }
    const screening = this.ctx.guard.screenCommand(command);
    if (screening.forbidden)
      return `REJECTED: ${screening.reason}. This command cannot be approved; use a different approach.`;
    if (screening.reason) {
      this.ctx.onEvent?.({
        type: "approval_required",
        kind: "command",
        detail: command,
        reason: screening.reason,
      });
    }
    if (this.ctx.signal?.aborted)
      return "CANCELLED: the task was stopped before the command ran.";
    const approved = await this.ctx.guard.approveCommand(command);
    if (!approved)
      return "REJECTED: The command was not approved and did not run.";
    const outcome = await this.spawnCommand(command, workdir);
    if (outcome.reason === "timeout")
      return `ERROR: Command timed out after ${
        this.ctx.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
      } ms and its process tree was killed (shell: ${shellName()}).`;
    if (outcome.reason === "cancelled")
      return "CANCELLED: the user stopped the task; the command and its child processes were killed.";
    if (outcome.reason === "spawn_failed")
      return `ERROR: Could not start the shell (${shellName()}): ${outcome.error}`;
    return this.formatCommandOutput(outcome.stdout, outcome.stderr, outcome.code);
  }

  /**
   * Run one command in the platform shell.
   *
   * Uses spawn (not execFile) for two reasons the old code got wrong:
   *  - on POSIX the child is made a process-group leader and the whole GROUP
   *    is killed on timeout, so `npm test &` style grandchildren cannot
   *    survive as orphans (execFile's `timeout` only signals the shell itself);
   *  - the run can be cancelled while it is in flight.
   */
  private spawnCommand(
    command: string,
    workdir: string,
  ): Promise<
    | { reason: "exit"; stdout: string; stderr: string; code: number }
    | { reason: "timeout" }
    | { reason: "cancelled" }
    | { reason: "spawn_failed"; error: string }
  > {
    const shell = shellCommand(command);
    const timeoutMs = this.ctx.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const posix = process.platform !== "win32";
    const child = spawn(shell.file, shell.args, {
      cwd: workdir,
      // Never hand API keys, SMTP passwords or OAuth secrets to a child
      // process: a malicious postinstall script or an injected command
      // would otherwise be able to read and exfiltrate all of them.
      env: scrubEnvironment(process.env, {
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "echo",
        GCM_INTERACTIVE: "never",
        npm_config_yes: "true",
      }),
      detached: posix,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (
        value:
          | { reason: "exit"; stdout: string; stderr: string; code: number }
          | { reason: "timeout" }
          | { reason: "cancelled" }
          | { reason: "spawn_failed"; error: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ctx.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      /** Kill the shell and everything it started. */
      const killTree = () => {
        try {
          if (posix && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
      };
      const capture = (chunk: Buffer, target: "out" | "err") => {
        const text = chunk.toString("utf8");
        // Bound memory: a runaway command must not be able to fill the heap.
        if (target === "out") {
          if (stdout.length < MAX_COMMAND_OUTPUT * 2) stdout += text;
        } else if (stderr.length < MAX_COMMAND_OUTPUT * 2) stderr += text;
      };
      child.stdout?.on("data", (chunk: Buffer) => capture(chunk, "out"));
      child.stderr?.on("data", (chunk: Buffer) => capture(chunk, "err"));
      const timer = setTimeout(() => {
        killTree();
        finish({ reason: "timeout" });
      }, timeoutMs);
      const onAbort = () => {
        killTree();
        finish({ reason: "cancelled" });
      };
      this.ctx.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) =>
        finish({ reason: "spawn_failed", error: error.message }),
      );
      child.on("close", (code, signal) =>
        finish({
          reason: "exit",
          stdout,
          stderr,
          code: code ?? (signal ? 137 : 1),
        }),
      );
    });
  }

  private formatCommandOutput(
    stdout: string,
    stderr: string,
    code: number,
  ): string {
    const clip = (s: string) =>
      s.length > MAX_COMMAND_OUTPUT
        ? `${s.slice(0, MAX_COMMAND_OUTPUT)}\n...(truncated)`
        : s;
    const parts = [`exit code: ${code}`];
    if (stdout.trim()) parts.push(`stdout:\n${clip(stdout)}`);
    if (stderr.trim()) parts.push(`stderr:\n${clip(stderr)}`);
    return parts.join("\n");
  }

  private async gitDiff(staged: boolean, path?: string): Promise<string> {
    if (!(await this.ctx.git.isRepo()))
      return "Not a git repository. Initialize one with run_terminal: git init";
    const diff = await this.ctx.git.diff({ staged, path });
    return diff.trim() ? diff.slice(0, MAX_COMMAND_OUTPUT) : "(no changes)";
  }

  /** Branch plus porcelain status, wrapping the previously unused Git.status(). */
  private async gitStatus(): Promise<string> {
    if (!(await this.ctx.git.isRepo()))
      return "Not a git repository. Initialize one with run_terminal: git init";
    const branch = await this.ctx.git.currentBranch();
    const entries = await this.ctx.git.status();
    if (entries.length === 0) return `On branch ${branch}. Working tree clean.`;
    const lines = entries
      .slice(0, 500)
      .map((entry) => `${entry.status.padEnd(2)} ${entry.path}`);
    const extra =
      entries.length > 500 ? `\n… ${entries.length - 500} more entries` : "";
    return `On branch ${branch}. ${entries.length} changed path(s):\n${lines.join("\n")}${extra}`;
  }

  /** Recent commits, wrapping the previously unused Git.log(). */
  private async gitLog(limit?: number): Promise<string> {
    if (!(await this.ctx.git.isRepo()))
      return "Not a git repository. Initialize one with run_terminal: git init";
    const count = Math.min(100, Math.max(1, Math.trunc(limit ?? 10) || 10));
    const log = await this.ctx.git.log(count);
    return log.trim() ? log.slice(0, MAX_COMMAND_OUTPUT) : "(no commits yet)";
  }

  /** List project files, optionally filtered by a glob. */
  private listFiles(path: string, glob: string | undefined, recursive: boolean): string {
    this.ctx.guard.resolvePath(path, "read");
    const prefix = path === "." || path === "" ? "" : path.replace(/\/+$/, "");
    const matcher = glob ? globToRegExp(glob) : null;
    const files = this.ctx.indexer.files
      .map((f) => f.path)
      .filter((p) => (prefix ? p === prefix || p.startsWith(`${prefix}/`) : true))
      .filter((p) => {
        if (recursive) return true;
        const rest = prefix ? p.slice(prefix.length + 1) : p;
        return !rest.includes("/");
      })
      .filter((p) => !matcher || matcher.test(p))
      .sort();
    if (files.length === 0)
      return `No files found under "${path}"${glob ? ` matching ${glob}` : ""}.`;
    const shown = files.slice(0, 300);
    const extra =
      files.length > shown.length
        ? `\n... and ${files.length - shown.length} more files`
        : "";
    return `${files.length} file(s):\n${shown.join("\n")}${extra}`;
  }

  /** Locate a function/class/const declaration by name across the project. */
  private findSymbol(name: string): string {
    const hits = this.ctx.indexer.findSymbol(name);
    if (hits.length === 0)
      return `No symbol named "${name}" was found. Try search_code for a text search.`;
    return hits
      .map((h) => `${h.path}: ${h.symbol}${h.exported ? " (exported)" : ""}`)
      .join("\n");
  }

  /** Reverse dependency lookup: which files would a change here affect? */
  private impactOf(path: string): string {
    this.ctx.guard.resolvePath(path, "read");
    const normalized = path.replace(/^\.\//, "");
    const dependents = this.ctx.indexer.dependents(normalized);
    const symbols =
      this.ctx.indexer.files.find((f) => f.path === normalized)?.symbols ?? [];
    const lines = [
      `Impact analysis for ${normalized}:`,
      symbols.length ? `exports/symbols: ${symbols.join(", ")}` : "no symbols indexed",
    ];
    if (dependents.length === 0) {
      lines.push("No other indexed file imports this one (safe to change in isolation).");
    } else {
      lines.push(`${dependents.length} file(s) import it:`);
      lines.push(...dependents.slice(0, 100).map((d) => `  - ${d}`));
    }
    return lines.join("\n");
  }

  /** Undo previous write_file/edit_file operations from the checkpoint journal. */
  private revertChanges(
    steps: number | undefined,
    path: string | undefined,
    all: boolean,
  ): string {
    const checkpoints = this.ctx.checkpoints;
    if (!checkpoints) return "ERROR: Checkpoints are disabled for this session.";
    if (checkpoints.size === 0) return "Nothing to revert: no checkpoints recorded.";
    const result = path
      ? checkpoints.undoPath(path)
      : all
        ? checkpoints.undoAll()
        : checkpoints.undoLast(Math.max(1, Math.floor(steps ?? 1)));
    this.ctx.indexer.index();
    this.ctx.storage.logAction(
      this.ctx.sessionId,
      "revert_changes",
      [...result.restored, ...result.deleted].join(", ") || "(nothing)",
      true,
    );
    const parts: string[] = [];
    if (result.restored.length)
      parts.push(`restored: ${result.restored.join(", ")}`);
    if (result.deleted.length)
      parts.push(`deleted (were newly created): ${result.deleted.join(", ")}`);
    if (result.failed.length)
      parts.push(
        `failed: ${result.failed.map((f) => `${f.path} (${f.error})`).join(", ")}`,
      );
    return parts.length ? parts.join("\n") : "Nothing was reverted.";
  }

  private createPlan(steps: unknown): string {
    if (!Array.isArray(steps) || steps.some((s) => typeof s !== "string"))
      return 'ERROR: "steps" must be an array of strings.';
    this.lastPlan = steps as string[];
    this.ctx.onEvent?.({ type: "plan", steps: this.lastPlan });
    this.ctx.storage.logAction(
      this.ctx.sessionId,
      "create_plan",
      this.lastPlan.join(" | "),
      true,
    );
    return `Plan recorded (${this.lastPlan.length} steps). Proceed with step 1.`;
  }

  /* ------------------------------ task list ------------------------------ */

  /**
   * Replace the live task list. The whole list is sent every time, which is
   * what keeps the model's view and the user's view identical - an incremental
   * API would drift the moment one update was lost to a retry.
   */
  private writeTodos(value: unknown): string {
    if (!Array.isArray(value))
      return 'ERROR: "todos" must be an array of {content, status} objects.';
    if (value.length > MAX_TODOS)
      return `ERROR: too many todos (${value.length}, max ${MAX_TODOS}).`;
    const items: TodoItem[] = [];
    for (const [index, raw] of value.entries()) {
      if (!raw || typeof raw !== "object")
        return `ERROR: todos[${index}] must be an object.`;
      const entry = raw as Record<string, unknown>;
      const content = entry.content;
      const status = entry.status;
      if (typeof content !== "string" || !content.trim())
        return `ERROR: todos[${index}].content must be a non-empty string.`;
      if (status !== "pending" && status !== "in_progress" && status !== "completed")
        return `ERROR: todos[${index}].status must be pending, in_progress or completed.`;
      items.push({ content: content.trim(), status });
    }
    const active = items.filter((item) => item.status === "in_progress").length;
    // Not an error: nudging beats rejecting, because a rejected write would
    // leave the user looking at a stale list.
    const warning =
      active > 1
        ? ` Note: ${active} items are in_progress at once; work on one at a time.`
        : "";
    this.todos = items;
    this.ctx.onEvent?.({ type: "todos", items: [...items] });
    const done = items.filter((i) => i.status === "completed").length;
    return `Task list updated: ${done}/${items.length} complete.${warning}`;
  }

  private readTodos(): string {
    if (this.todos.length === 0)
      return "The task list is empty. Use todo_write if this task needs several steps.";
    const symbol = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
    return this.todos
      .map((item, index) => `${index + 1}. ${symbol[item.status]} ${item.content}`)
      .join("\n");
  }

  /* ------------------------------ subagents ------------------------------ */

  private async runSubagent(
    description: string,
    prompt: string,
    mode: "research" | "general",
  ): Promise<string> {
    if (!this.ctx.spawnSubagent)
      return "ERROR: subagents are not available in this session.";
    if (!prompt.trim())
      return 'ERROR: "prompt" must describe the assignment; the subagent sees nothing else.';
    this.ctx.storage.logAction(
      this.ctx.sessionId,
      "task",
      `${mode}: ${description}`,
      true,
    );
    return this.ctx.spawnSubagent({ description, prompt, mode });
  }
}
