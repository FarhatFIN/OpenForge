# OpenForge Security Model

OpenForge runs an LLM-driven agent with real filesystem and shell access, so the security model assumes the model output is **untrusted input**.

## Layers of defense

### 1. Project jail (file access restriction)

Every path used by `read_file`, `write_file`, `edit_file` and `run_terminal`'s `cwd` is resolved by `SecurityGuard.resolvePath`:

- Paths that resolve outside the opened project root are rejected (`../`, absolute paths, symlink-style tricks resolved via `path.resolve`).
- A deny-list blocks secret-looking files even inside the project: `.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `.ssh/`, `.aws/credentials`, `.git/config`.
- Rejections are returned to the model as `SECURITY:` messages and logged as denied actions.

### 2. Command screening and confirmation

`run_terminal` commands are classified against a dangerous-pattern list (recursive deletion, `sudo`, disk tools, `curl | sh`, force-push, destructive git, fork bombs, `chmod 777`, publishing, …).

- **Dangerous commands always require explicit user approval**, even with auto-approve enabled — readline prompt in the CLI, native dialog in the desktop app.
- Safe commands require approval too unless the user opted into `autoApprove`.
- A rejected command never runs; the model receives `REJECTED:` and must adapt.
- Commands run with a timeout (default 120 s) and truncated output to bound resource use. On timeout or cancellation the **whole process group** is killed on POSIX, so background children spawned by the command cannot outlive it.
- Screening is platform-aware. Windows uses PowerShell by default, where none of the POSIX patterns match, so there is a parallel rule set for it: `Remove-Item -Recurse/-Force`, `rd /s`, `del /f`, `Format-Volume`, `Stop-Computer`, `Set-ExecutionPolicy`, `reg delete`, registry writes, `icacls`/`takeown`, `iwr … | iex`, `Start-Process -Verb RunAs`, `Register-ScheduledTask`, Defender preference changes, `vssadmin delete` and `bcdedit`.
- **Strict allowlist mode** (`allowedCommands`) is a hard boundary, not a prompt: a command whose executable is not on the list is refused outright and never offered for approval.

### 3. Audit log (agent action journal)

Every decision — file read/write, command (with its full text), plan, approval or denial — is written to the `audit_log` table in SQLite with a timestamp and session id. The desktop app shows it in the *Audit log* panel; the CLI via `openforge audit`.

### 4. Process isolation

- The Electron renderer is fully sandboxed: `contextIsolation: true`, `nodeIntegration: false`, a strict CSP, and a minimal typed preload bridge. UI code cannot touch Node APIs.
- All privileged operations live in the main process behind explicit IPC handlers that re-validate paths.
- Agent-spawned commands run as child processes of the app, jailed by the guard. For stronger isolation, run OpenForge itself inside a container/VM — recommended for untrusted repositories (see below).

### 5. API keys

- Keys are stored locally in `~/.openforge/config.json` (never in the project, never committed — `.openforge.json` is gitignored by default).
- Keys are sent only to the provider you selected; there is no telemetry of any kind.
- The UI never displays a stored key back (masked as set/unset), and a stored key can be **revoked** from Settings (an empty value deletes it from disk).
- `maxCostUsd` caps the estimated spend of a single task; the run stops cleanly when it is reached.

## Known limitations (honest notes)

- The command sandbox is policy-based (screen + approve + jail), not a kernel-level sandbox. A user who approves a malicious command is still executing it. Run untrusted projects in a container.
- Regex-based command screening can be bypassed by sufficiently creative encodings; that is why *every* command (not only dangerous ones) requires approval unless you opt in to `autoApprove`.
- Prompt injection from files inside the project can steer the model. The jail, the approval gate and the audit log are the mitigations: the blast radius is limited to the project directory and approved commands.

## Reporting a vulnerability

Please do not open a public issue. Email the maintainers (see repository profile) with reproduction details; we aim to respond within 72 hours.

## Hardening pass (security audit)

See `SECURITY_AUDIT.md` in the repository root for the full findings list. The
most important guarantees added there:

- A project's `.openforge.json` can never enable `autoApprove` or supply
  credentials; those come from the user's global config only.
- Commands are de-obfuscated and split into segments before the dangerous-command
  screening, and file paths are validated after `realpath` resolution.
- Child processes receive a scrubbed environment: API keys and tokens are never
  inherited by commands the agent runs.
- Passwords and one-time codes use scrypt; session tokens are stored only as
  SHA-256 hashes.
- The undo journal is validated and can never write outside the project root.
- OAuth uses PKCE plus 256-bit `state`/`nonce`, validated ID-token claims and a
  strict loopback redirect.
- Renderer windows are sandboxed, navigation is allowlisted, and every IPC call
  verifies its sender.

Environment switches: `OPENFORGE_PASSWORD_PEPPER` (extra password pepper),
`OPENFORGE_DISABLE_DEV_CODES=1` (never print one-time codes locally).
