# Improvements

This round focused on two things: fixing real bugs found by auditing every
core module, and adding capabilities that make OpenForge distinct from a
plain "LLM + file tools" wrapper.

All changes are covered by the offline test suite: **56 tests, 0 failures**
(`npm test`).

---

## Bug fixes

| # | Area | Bug | Fix |
|---|------|-----|-----|
| 1 | Agent loop | On hitting the iteration limit the summary was persisted but never appended to the in-memory transcript, so the history ended on a dangling `tool` message and any follow-up run was rejected by strict providers (Anthropic). | The summary is pushed into the transcript, and a `done` event is emitted alongside the `error` event. |
| 2 | Agent loop | A single transient provider error (429, 5xx, timeout, dropped socket) killed the whole task. | Bounded retries with exponential backoff, surfaced as `status` events; permanent errors end the run cleanly with a readable summary instead of an exception. |
| 3 | Agent loop | Long tasks grew the transcript until the model rejected the request. | The transcript is compacted automatically: old, bulky tool output is trimmed while the system prompt, the original task and recent turns are kept verbatim. |
| 4 | CLI `audit` | `engine.init()` always creates a *new* session, and the command read the audit log of that empty session, so it always printed nothing. | Audit defaults to all sessions of the current project, with `--session <id>` to narrow it down, and an explicit "(no audit entries yet)" message. |
| 5 | Electron main | The terminal panel built a throwaway `ToolExecutor` with a no-op storage shim, so commands run from the UI never appeared in the audit log. | The terminal goes through `engine.runTerminalCommand()`, sharing the engine's guard, session and audit log. |
| 6 | Electron main | `files:read` joined paths by hand and only checked for `..`, bypassing the secret-file rules and symlink checks the agent is subject to. | Routed through `SecurityGuard.resolvePath()`. |
| 7 | Electron main | `engine?.close()` could throw on an already-closed database and leave a stale engine reference. | Close is wrapped and the reference is always reset. |
| 8 | Indexer | `summary()` had an off-by-one and could exceed the requested character budget. | Rewritten with an explicit written-bytes counter. |
| 9 | Indexer | `searchCode()` threw on user input that is not a valid regular expression (e.g. `add(`). | Invalid patterns are caught and reported as a friendly message. |
| 10 | Indexer | Every `index()` re-read and re-parsed the whole project. | Incremental indexing with an mtime/size cache; unchanged files reuse the previous parse. |
| 11 | Storage (JSON backend) | `getMessages()` returned insertion order rather than creation order, unlike SQLite. | Both backends now sort by `createdAt`. |
| 12 | Storage (JSON backend) | A crash during `flush()` truncated the file and lost the whole history. | Atomic write to a temp file followed by a rename. |
| 13 | Storage | `createStorage()` swallowed every SQLite error, so a locked or corrupted database silently looked like "SQLite is unavailable". | The fallback reason is reported to the caller and shown as a status event. |
| 14 | Providers | No request timeout: a hung connection blocked the agent forever. | Shared HTTP layer with timeouts, retries, `Retry-After` support and `ProviderError` wrapping for all four providers. |
| 15 | Anthropic provider | An empty `system` field was sent, which the API rejects. | The field is omitted when empty. |
| 16 | Tools | `read_file` crashed on directories, returned confusing output for empty files, and accepted a nonsense `offset`/`limit`. | Explicit, actionable error messages for each case. |
| 17 | Tools | Writing identical content still rewrote the file and dirtied git. | Identical writes short-circuit. |
| 18 | Security | Secret-file patterns were matched against absolute paths, so `.env` rules could be missed depending on where the project lived. | Matching is done on project-relative paths. |
| 19 | Config | A hand-edited config with an unknown provider, `maxIterations: 0` or a wild temperature broke every run with an obscure error. | `normalizeConfig()` validates and clamps values, falling back to defaults with a warning. |
| 20 | Config | `config.json` holds API keys and SMTP passwords but was written with default permissions. | Written with mode `0600`. |

## New features

### 1. Checkpoints and undo
Every `write_file` / `edit_file` snapshots the previous file state first
(`src/core/checkpoints/`). You can roll back from the CLI:

```bash
openforge undo               # last change
openforge undo --steps 3
openforge undo --path src/math.ts
openforge undo --all
openforge undo list          # what would be undone
```

The agent has the same power through the new `revert_changes` tool, so it can
repair its own mistakes instead of layering fixes on top of a bad edit.
Files created by the agent are removed on undo; modified files are restored
byte-for-byte. The journal is persisted per project under `~/.openforge/checkpoints/`.

### 2. Impact analysis (`impact_of`)
Before a refactor the agent can ask which modules import a file, derived from
the indexer's dependency graph. This turns blind edits into informed ones and
is a capability most "chat with your repo" tools lack.

### 3. Symbol search (`find_symbol`)
Jump straight to where a function, class, interface or type is declared,
with exact matches ranked above partial ones — much cheaper in context than
grepping and reading whole files.

### 4. Directory and glob listing (`list_files`)
List a directory or match a glob (`src/**/*.ts`) without spending a terminal
call (and without needing approval).

### 5. Dry-run mode
`openforge run "..." --dry-run` puts the security guard in read-only mode:
reads work, every write and every command is blocked, and the system prompt
tells the model to produce a plan and the exact diffs it *would* apply.
Perfect for reviewing what an agent intends to do on an unfamiliar codebase.

### 6. Token and cost accounting
Usage is recorded per provider/model in a new `usage` table, priced with a
built-in table of public list prices (`src/core/usage/pricing.ts`; local
Ollama models are free):

```bash
openforge stats
#   openai/gpt-4o-mini  12 call(s)  84,201 in / 6,930 out  ~$0.017
```

Each `run` also prints the tokens and estimated cost of that task.

### 7. `.openforgeignore` and `.gitignore` support
A full gitignore-style matcher (comments, negation with `!`, directory rules,
anchored rules, `*`, `**`, `?`) keeps generated code out of the index, out of
the project map and out of the model's context.

### 8. Hardened command screening
Fourteen new dangerous-command rules, covering force branch deletion, hard
resets/checkouts, remote branch deletion, `find -delete`, `truncate`, `shred`,
container and Kubernetes deletions, `DROP DATABASE/TABLE`, `npm unpublish`,
history wiping, reading secrets (`cat .env`, `*.pem`, `*.key`), piping the
environment into `curl`/`nc`, and hijacking git hooks. Plus a
`deniedCommandPatterns` option for project-specific bans.

### 9. Robust provider transport
One shared HTTP layer for all providers: configurable timeouts, retry on
408/409/425/429/5xx, `Retry-After` support (capped), and consistent error
messages instead of raw `fetch` failures.

### 10. New IPC surface for the desktop app
`agent:stats`, `agent:checkpoints` and `agent:undo` expose the same
capabilities to the UI.

## Testing

```bash
npm test
```

38 original tests still pass unchanged; 18 new tests cover checkpoints and
undo, the three navigation tools, tool declaration/implementation parity,
dry-run enforcement, ignore-file handling, invalid-regex search, incremental
indexing helpers, usage recording and pricing, config normalization, the
max-iteration transcript fix, provider retries and token accounting.

## Security audit & hardening round

- Full security audit documented in `SECURITY_AUDIT.md` (7 critical, 12 high /
  medium findings, all fixed).
- Bug/glitch fixes: ignore-rule matching for directory patterns, colliding
  checkpoint ids, non-atomic writes of `auth.json` / `config.json` / journal,
  throwing hash verification, leaking SMTP and OAuth sockets, symlink traversal
  in the file tree, stale one-time codes.
- Stubs replaced with real code: shared `NoopProvider`, the documented CLI
  commands (`undo`, `stats`, `sessions`, `audit json|csv`, `--dry-run`,
  `--session`), real external-URL opener, real scrypt password hashing, and the
  previously unused `Git.status()` / `Git.log()` now exposed as `git_status` and
  `git_log` tools.
- New features: audit-log export (JSON/CSV), strict command allowlist mode,
  environment secret scrubbing, one-time-code rate limiting and password
  lockout, engine-level guest gating.
- New regression suite `tests/hardening.test.ts`; 68/68 tests pass.

---

# Round 3 — control, correctness and platform parity

**93 tests, 0 failures** (`npm test`; 2 symlink tests skip automatically when the
OS does not permit creating symlinks, e.g. Windows without Developer Mode).

## Bug fixes

| # | Area | Bug | Fix |
|---|------|-----|-----|
| 1 | Desktop app | `agent:stats`, `agent:checkpoints` and `agent:undo` were registered in the main process but missing from the preload bridge, so usage stats, the checkpoint list and undo were unreachable from the UI — three documented features that could never run. | Added to `OpenForgeApi` (preload + renderer typings) and surfaced in a new **Usage & checkpoints** panel with one-click undo. |
| 2 | Security (Windows) | Every dangerous-command rule was POSIX-only, while the default shell on Windows is PowerShell. `Remove-Item -Recurse -Force`, `rd /s /q`, `reg delete`, `iwr … \| iex`, `Set-ExecutionPolicy`, `vssadmin delete`, `takeown` and friends were classified as *safe* and auto-approved. | 17 new Windows rules; verified by tests that they are flagged and that ordinary commands (`npm test`, `Get-ChildItem`) still are not. |
| 3 | Security | Strict allowlist mode was documented as "refused outright (not even an approval prompt)" but actually fell through to the approval handler, so any command could still be approved. | `screenCommand()` returns a `forbidden` verdict; forbidden commands never reach the user and are reported to the model with the reason. |
| 4 | Tool executor | `execFile`'s `timeout` only signals the shell itself: a command that spawned background children left orphaned processes behind after a timeout, and a run could not be interrupted at all. | Commands are spawned directly; on POSIX the child is a process-group leader and the whole **group** is killed (SIGKILL) on timeout or cancellation. Covered by tests that kill a 30 s command in ~300 ms. |
| 5 | Agent loop | A provider failure returned `stopped: "completed"`, so the CLI printed “✔ Done” and scripts saw a success for a run that never happened. | New `StopReason` union (`completed`/`max_iterations`/`error`/`cancelled`/`budget_exceeded`); the CLI exits with code 1 on error or cancellation. |
| 6 | Agent loop | Compaction only trimmed *old tool output*. A transcript made of long assistant turns (or already-trimmed results) stayed over budget forever and every subsequent request was rejected by the provider. | After trimming, whole oldest turns are dropped — assistant turns together with their tool results — until the transcript fits; the system prompt and the original task are always kept. |
| 7 | Storage (SQLite) | Every query ordered by `created_at`, an ISO timestamp with millisecond resolution. An assistant turn and its tool results share a millisecond, so a replayed transcript could come back with results before the call that produced them. | All queries break ties on `rowid` (insertion order). |
| 8 | Config / desktop | An API key could be added or replaced from Settings but never removed: empty values were filtered out in the IPC handler and `saveGlobalConfig` always merged the old value back. | Empty value now means “delete”; a **Remove stored key** button was added to Settings. |
| 9 | Indexer | Every `write_file`/`edit_file` triggered a full project walk, which dominated the runtime of any multi-file task on a real repository. | New `refreshFile()` updates (inserts/removes) exactly one entry, keeping the index sorted, the symbol table current and the search cache warm. |
| 10 | Tests | Two symlink tests failed with `EPERM` on Windows without Developer Mode, which made a clean checkout look broken. | `canSymlink()` probes the capability once and the tests skip with an explanation instead of failing. |

## New features

### 1. Cancellation that actually cancels
`engine.cancel()` aborts the in-flight model request (through an `AbortSignal`
threaded into all four providers and the shared HTTP layer), kills the running
command's process tree, and closes the transcript with every pending tool call
answered — so the conversation stays valid and the session can be continued.

- Desktop: the Send button becomes **Stop** while the agent works.
- CLI: **Ctrl+C** stops the task (a second press exits).
- A cancelled provider call is never retried, and a fresh signal is issued for
  every run, so cancelling once does not poison the engine.

### 2. Resumable sessions
`openforge run "…" --continue` (or `--session <id>`) replays the stored
transcript into the agent. Hydration is defensive: orphaned tool results and a
trailing assistant turn with unanswered tool calls are dropped, because strict
providers reject those shapes.

### 3. Per-task cost budget
`--budget <usd>` / `maxCostUsd` in the config (and in Settings). The loop stops
with `budget_exceeded` and a readable summary as soon as the estimated spend
reaches the cap, instead of burning through a budget on a task it cannot finish.

### 4. `multi_edit` — atomic batch editing
Several replacements against one file, validated in order and written only if
*all* of them apply. A missing or ambiguous anchor leaves the file byte-identical
instead of half-refactored, and a single checkpoint covers the whole batch.

### 5. Usage & checkpoints panel
Token spend per model with estimated cost, and the full checkpoint history with
**Undo last**, **Undo all** and per-file **Revert**.

### 6. Honest exit codes and run summaries
Both the CLI and the chat panel print requests, tokens and estimated cost after
each run, plus the reason it ended.

---

## Follow-up pass

Three more findings and the features that came out of them
(**101 tests, 0 failures**, 2 skipped where the OS forbids symlinks).

| # | Area | Bug | Fix |
|---|------|-----|-----|
| 11 | Indexer (ignore rules) | `**/` compiled to `.*`, so a `.gitignore` rule like `**/build` also excluded `mybuild` and `notbuild/x.ts` — files silently missing from the index, the project map and code search, with no way to tell why. | `**/` now compiles to `(?:.*/)?`, matching whole path segments as git does. |
| 12 | Storage (JSON backend) | Every message rewrote the entire history file, so a long session did quadratic I/O on the fallback backend. | Writes are coalesced (50 ms, unref'd timer) and always flushed on `close()`. Audit entries stay write-through: a crash must not erase the record of what the agent did. |
| 13 | Desktop terminal | No command history — every re-run had to be retyped. | ↑/↓ recall the last 100 commands, shell-style. |

## Closing the gap with OpenCode

Five capabilities that OpenCode had and OpenForge did not
(**127 tests, 0 failures**, 26 of them new).

### MCP client
JSON-RPC 2.0 over a child process's stdio. External tools appear to the agent
as `mcp__<server>__<tool>`; the tested failure modes are the ones that actually
bite in production — a server that prints a banner before speaking protocol, one
that never answers, one that dies mid-session, and one bad server among several
good ones. None of them can take the run down.

Security: `mcpServers` joined `PROJECT_CONFIG_BLOCKED_FIELDS`. An entry names an
executable to spawn, so allowing a project-level `.openforge.json` to add one
would have meant arbitrary code execution just from opening a cloned repository —
the same class of bug the earlier audit found in `autoApprove`. Results from an
MCP server are framed in the prompt as untrusted data with an explicit
instruction to refuse commands embedded in them.

### Streaming
`postSse` plus `Provider.stream()` for Anthropic and OpenAI. Retries stop once
the first byte arrives, because replaying a half-consumed stream duplicates
output the user has already read. The final `assistant` event carries
`streamed: true` so renderers do not print the answer a second time.

### Subagents
The `task` tool delegates open-ended investigation to a nested agent that
reports back a summary. Recursion is impossible by construction (the subagent's
tool list has `task` removed), `research` mode is read-only, and the subagent
inherits the parent's abort signal and cost budget.

### Live task list
`todo_write` / `todo_read`. The whole list is sent on every update — an
incremental API would drift the moment one write was lost to a retry. Two items
`in_progress` produces a nudge rather than a rejection, because rejecting the
write would leave the user staring at a stale list.

### Custom commands
`.openforge/commands/*.md` → `/name`, with `$ARGUMENTS` and `$1..$9`
substitution, optional front-matter description, and project files overriding
global ones.

### 7. Project instructions (`OPENFORGE.md` / `AGENTS.md`)
A repository can ship its conventions, test command and no-go areas, and the
agent follows them on every task instead of rediscovering them. The first of
`OPENFORGE.md`, `.openforge/instructions.md`, `AGENTS.md`,
`.github/copilot-instructions.md` wins; the content is size-capped and clearly
delimited in the prompt.

Security-wise this is untrusted repository content, so the prompt states
explicitly that instructions are guidance and can never grant permissions,
disable approvals or exfiltrate anything — and the guard is not affected by
them at all. OpenForge ships its own `OPENFORGE.md` as a worked example.
