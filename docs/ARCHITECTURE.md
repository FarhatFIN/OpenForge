# OpenForge Architecture

## Overview

OpenForge is split into four layers with strict one-way dependencies:

```
┌─────────────────────────────────────────────────────┐
│  renderer (React)      — sandboxed UI, no Node APIs │
└──────────────▲──────────────────────────────────────┘
               │ IPC via preload bridge (contextBridge)
┌──────────────┴──────────────────────────────────────┐
│  main (Electron)       — windows, dialogs, IPC      │
├─────────────────────────────────────────────────────┤
│  cli (Node)            — same engine, no Electron   │
└──────────────▲──────────────────────────────────────┘
               │ OpenForgeEngine facade
┌──────────────┴──────────────────────────────────────┐
│  core                  — the engine (zero deps)     │
│  agent · providers · tools · indexer · security ·   │
│  storage · git · config                             │
└─────────────────────────────────────────────────────┘
```

`src/core` never imports from `cli`, `main` or `renderer`. Both frontends consume the same `OpenForgeEngine` facade, so every feature is available headlessly and is testable without Electron.

## The agent loop (`core/agent`)

```
task ──▶ [ system prompt + message log + tool schemas ]
              │
              ▼
        provider.complete()
              │
     ┌────────┴─────────┐
     │ tool calls?      │ no ──▶ final summary ──▶ done
     └────────┬─────────┘
              ▼ yes
        ToolExecutor.execute() per call   (guarded, audited)
              │
              ▼
        tool results appended as messages ──▶ loop (≤ maxIterations)
```

Design decisions:

- **Neutral message format.** The loop speaks one internal `ChatMessage`/`ToolCall` dialect; each provider adapter translates to/from the vendor wire format (OpenAI `tool_calls`, Anthropic `tool_use`/`tool_result` blocks, Gemini `functionCall`/`functionResponse` parts, Ollama tool calls).
- **Errors are data.** Tool failures (missing file, non-unique edit anchor, rejected command) are returned to the model as `ERROR:`/`SECURITY:`/`REJECTED:` strings so it can self-correct instead of crashing the run.
- **Iteration cap** prevents infinite loops; the run then ends with an explicit "may be incomplete" summary. A **cost cap** (`maxCostUsd`) does the same for spend.
- **Events, not logs.** The loop emits typed `AgentEvent`s (`plan`, `tool_call`, `tool_result`, `approval_required`, `cancelled`, `done`, …) consumed identically by the CLI printer and the React chat. `done` carries the stop reason, so a failed run is never rendered as a success.
- **Cancellation is first-class.** `engine.cancel()` aborts the in-flight HTTP request (an `AbortSignal` reaches every provider) and kills the running command's process group. The run always ends with a valid transcript: pending tool calls get a `CANCELLED:` result and the last message is an assistant summary — that is what makes `--continue` safe after an interruption.
- **Every exit path is one function.** `Agent.finish()` persists the summary, emits the closing events and guarantees the transcript never ends on a dangling tool message (strict providers reject that shape).
- **Bounded context.** When the transcript exceeds the token budget, old tool output is trimmed first; if that is not enough, whole oldest turns (an assistant turn together with its tool results) are dropped until it fits. The system prompt and the original task always survive.

## Codebase awareness (`core/indexer`)

- Walks the project (skipping `node_modules`, `.git`, build output, binaries > 1 MB).
- Extracts symbols (functions/classes/exports) and import specifiers per language with lightweight regex parsers — fast, dependency-free, good enough for a project map.
- `dependencyGraph()` resolves relative imports to real files.
- `summary(maxChars)` renders the map that goes into the system prompt — this is the "context window of the project".
- `searchCode()` provides substring/regex search with `path:line` results and powers the `search_code` tool.

Change tracking is delegated to git (`core/git` + the `git_diff` tool + the Changes panel).

## Project instructions (`core/agent/instructions.ts`)

`OPENFORGE.md` / `.openforge/instructions.md` / `AGENTS.md` / `.github/copilot-instructions.md` (first match wins) are loaded at engine start and injected into the system prompt inside a `<project_instructions>` block. They are repository content, therefore untrusted: the prompt frames them as guidance that can never widen the agent's permissions, and they are size-capped so a large file cannot crowd out the project map.

## MCP (`core/mcp`)

`McpClient` is a JSON-RPC 2.0 client over a child process's stdio (newline-framed, per the MCP stdio transport). `McpManager` runs several of them, namespaces their tools as `mcp__<server>__<tool>` and routes calls back. The engine resolves MCP tools *after* the built-in switch, so a server can never shadow a built-in tool.

Failure is contained by design: a server that will not start, answers too slowly or dies mid-session loses its tools and is reported through a `status` event plus an `mcp_connect_failed` audit row — the run continues on the built-ins. `mcpServers` is in `PROJECT_CONFIG_BLOCKED_FIELDS`, because an entry names an executable and a project-level config is attacker-controlled in any cloned repository.

## Subagents (`core/agent/subagent.ts`)

The `task` tool runs a nested `Agent` with its own transcript and returns only a summary, trading a second model call for context the parent keeps. Recursion is bounded by construction — the subagent's tool list has `task` filtered out — and `research` mode further restricts it to read-only tools. It shares the parent's abort signal and storage, so Stop and the cost budget still apply.

## Streaming (`core/providers/http.ts`)

`postSse` consumes a Server-Sent Events response, reassembling frames across chunk boundaries. Unlike `postJson` it only retries failures that happen *before* the first byte: replaying a partially consumed stream would duplicate output the user already saw. `Provider.stream()` is optional; the agent falls back to `complete()` when a provider does not implement it, and marks the final `assistant` event `streamed: true` so a renderer does not print the answer twice.

## Tool system (`core/tools`)

`definitions.ts` holds the JSON schemas (the model's manual); `executor.ts` implements them. Every filesystem path passes through `SecurityGuard.resolvePath` and every command through `SecurityGuard.approveCommand`. Adding a tool = one schema + one dispatch case + tests.

## Security (`core/security`) — see docs/SECURITY.md

- Path jail to the project root; deny-list for secret files.
- Dangerous-command classifier covering both POSIX shells and PowerShell/cmd; approvals via a pluggable `ApprovalHandler` (readline prompt in the CLI, native dialog in Electron).
- `screenCommand()` separates *needs approval* from *forbidden*: an allowlist violation is refused outright and never reaches the approval handler.
- Central audit sink → `audit_log` table.

## Storage (`core/storage`)

SQLite via the built-in `node:sqlite` (no native compilation). Tables: `sessions`, `messages`, `audit_log`, `usage`. A JSON-file backend with the same interface is the automatic fallback for runtimes without `node:sqlite`. `:memory:` is used in tests.

Ordering matters here: `created_at` is an ISO string with millisecond resolution, so a burst of inserts shares a timestamp. Every query breaks ties on `rowid`, which is what makes `--continue` replay a transcript in the order it was written.

## Electron integration (`src/main`, `src/renderer`)

- Main process owns the engine, the filesystem and the terminal; the renderer is `contextIsolation: true`, `nodeIntegration: false` and talks only through the typed `window.openforge` API exposed by the preload script.
- Agent events are streamed over `agent:event`; command approvals surface as native dialogs.
- The renderer panels: file explorer, chat, diff viewer, terminal, audit log, usage & checkpoints, settings — all thin views over IPC calls.
- Every IPC handler exposed by the main process must also be listed in `preload.cts` and in `renderer/openforge.d.ts`; a handler without a bridge entry is dead code the UI can never reach.

## Testing strategy

- `node:test` + `tsx`, fully offline.
- `MockProvider` replays scripted completions, enabling a true end-to-end agent test: plan → read → edit (file really changes on disk) → verify via shell → summary, with assertions on persistence and audit.
- Security tests assert the jail, secret blocking, dangerous-command approvals and audit trail.
