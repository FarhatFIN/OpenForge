# OpenForge — Security Audit & Hardening Report

Scope: the whole repository (core engine, tool executor, security guard, auth
stack, Electron main/preload, renderer, CLI, tests).
Method: manual code review of every source file, followed by targeted fixes,
new regression tests, a full type-check and the complete test suite.

Result: **68/68 tests pass**, core type-check clean, zero runtime dependencies
preserved.

---

## 1. Critical findings

| # | Area | Issue | Fix |
|---|------|-------|-----|
| C-1 | `config.ts` | A cloned repository's `.openforge.json` could set `autoApprove: true`, its own `apiKeys`, `smtp` and `oauth`. Opening an untrusted project was therefore remote code execution without any prompt, plus credential theft. | `sanitizeProjectConfig()` strips all privileged fields from project files; only the user's global config may set them. |
| C-2 | `security/guard.ts` | Command classification looked at the raw string, so `git status; rm -rf /`, `$(rm -rf ~)`, backticks, `\r`-separated commands, `b""ash`, `r'm'` and `$IFS` tricks bypassed the dangerous-command list. Path checks were also vulnerable to symlink/TOCTOU races. | Commands are split into segments (`;`, `&&`, `||`, `|`, newlines, substitutions), de-obfuscated (quote/escape/`$IFS` normalisation) before matching; the deny list grew to 36 patterns and 15 secret-file patterns; paths are resolved with `realpath` and re-validated after resolution; an optional strict `allowedCommands` allowlist mode was added. |
| C-3 | `checkpoints.ts` | The undo journal lives in the shared `~/.openforge` directory and was trusted blindly: a tampered entry (`path: "../../.ssh/authorized_keys"`) made `undo` write attacker-controlled content anywhere on disk. | Entries are shape-validated, the journal's recorded root must match, every path must resolve inside the project, symlinked targets are refused, and the journal is written atomically with mode `0600`. |
| C-4 | `auth/store.ts` | Session bearer tokens were stored in plaintext in `auth.json`; reading the file was enough to impersonate the user. | Only SHA-256 hashes are persisted; comparisons are constant-time; added `userForToken()`; atomic `0600` writes in a `0700` directory. |
| C-5 | `auth/crypto.ts` | Passwords and one-time codes were hashed with a single fast digest and compared with `===`. | scrypt (N=32768, r=8, p=1, 64-byte key) with parameters recorded in the hash string, an optional `OPENFORGE_PASSWORD_PEPPER`, transparent rehash of legacy hashes, and a constant-time `safeEqual()` that never throws and never treats empty input as a match. |
| C-6 | `main/main.ts` | `BrowserWindow` was created without an explicit sandbox/navigation policy, IPC handlers trusted any sender frame, `files:read` did not validate paths, and `config:get` returned API keys and SMTP passwords to the renderer. | `sandbox: true`, `contextIsolation`, `nodeIntegration: false`, webview/window-open blocked, navigation allowlist, `assertTrustedSender()` on every IPC call, path-validated and size-capped `files:read`, secrets masked in `config:get` and mask-echo restored on `config:set`, plus a global `web-contents-created` lockdown and clean engine shutdown on quit. |
| C-7 | `auth/oauth.ts` | The loopback callback compared `state` with `===`, accepted any issuer, never validated the ID token's `iss`/`aud`/`exp`, had no `nonce`, and the HTTP server could leak/hang. | 256-bit `state` and `nonce`, constant-time state comparison, `validateIdTokenClaims()` (issuer allowlist, audience, expiry, nonce), `email_verified` enforcement, hardened response headers, single-settle server shutdown and 30 s fetch timeouts. |

## 2. High / medium findings

- **SMTP header injection** (`auth/mailer.ts`): recipient and subject went into the
  wire protocol unescaped, allowing extra `Bcc:`/`RCPT TO` lines. Added
  `sanitizeHeaderValue()` / `sanitizeAddress()`, mandatory certificate
  validation (`rejectUnauthorized: true`, TLS ≥ 1.2), STARTTLS support, socket
  timeouts, response-size caps, dot-stuffing and proper socket teardown.
- **Account enumeration & brute force** (`auth/service.ts`): distinct error
  messages revealed which addresses had accounts, and password sign-in was
  unlimited. Now a single generic error, constant-ish timing for unknown
  accounts, a neutral registration reply, 5-attempt lockout for 15 minutes,
  length limits, e-mail normalisation, and dev-mode codes disableable via
  `OPENFORGE_DISABLE_DEV_CODES=1`.
- **Code flooding** (`auth/store.ts`): one-time codes could be requested in a
  loop (mail bombing, attempt-counter reset). Added a 30 s resend interval and
  5 codes/hour per address, surfaced as a friendly rate-limit error.
- **Secret leakage to child processes** (`security/env.ts`, `tools/executor.ts`):
  every spawned command inherited `OPENAI_API_KEY` & friends, so a single
  `env`-style command exfiltrated all keys. Added `scrubEnvironment()` with
  name- and value-based detection; child processes now get a minimal env,
  detached process groups and `SIGKILL` escalation on timeout.
- **ReDoS** (`indexer.ts`, `tools/executor.ts`): `search_code` compiled
  model-supplied regexes directly and globs were unbounded. Added
  `assertSafeRegex()` (nested-quantifier detection, quantifier budget), query
  length limits, per-line truncation, and glob length/wildcard caps.
- **Shell hijacking** (`platform/shell.ts`): `OPENFORGE_SHELL` was passed to the
  spawn call verbatim, so it could inject an arbitrary binary and arguments.
  It is now validated against a per-platform allowlist, and PowerShell is
  invoked with `-NoProfile -NonInteractive`.
- **Unsafe URL opening** (new `platform/browser.ts`): OAuth URLs were handed to
  the OS opener without validation (`file:`, `javascript:`, leading `-`).
  Added `assertOpenableUrl()` (https, or http only on loopback) and a
  shell-free, env-scrubbed `openExternalUrl()`.
- **CSS injection** (`config.ts`): the UI accent colour was interpolated into
  renderer styles; `isSafeCssColor()` now restricts it to real colour literals.
- **SSRF / prompt exfiltration** (`config.ts`): `ollamaBaseUrl` could point at
  any host; only loopback HTTP (or HTTPS) is accepted now.
- **Resource exhaustion** (`tools/executor.ts`): added an 8 MB read cap and a
  5 MB write cap on top of the existing output truncation.
- **Guest gating bypass** (`engine.ts`): the account gate was enforced only in
  the UI and CLI. The engine itself now calls `assertProviderAllowed()` unless a
  provider is injected explicitly.

## 3. Bugs and glitches fixed

1. `IgnoreMatcher` ignored directory-only rules incorrectly
   (`rule.dirOnly && !isDir && !rule.re.test(path)` is a no-op), so `build/`
   rules were applied to plain files and negations (`!keep.ts`) were
   short-circuited.
2. Checkpoint ids were `Date.now()-<length>` and collided after an undo;
   they now carry 4 random bytes.
3. `auth.json`, `config.json` and the checkpoint journal were written
   non-atomically — a crash truncated them. All three now use temp file +
   rename, with `0600`/`0700` modes.
4. `verifySecret()` threw on malformed stored hashes instead of returning
   `false`, turning a corrupted record into an unhandled exception.
5. The mailer never removed socket listeners and could hang forever without a
   timeout; the OAuth server could settle twice and leak a listening port.
6. `listTree` in the Electron main process followed symlinks out of the project.
7. Expired one-time codes were never purged from `auth.json`.

## 4. Stubs replaced with real implementations

- **Inline fake provider in the CLI** (`{ id: "none", complete: async () => … }`)
  → real, shared `NoopProvider` (`core/providers/noop.ts`) used by all
  read-only commands.
- **Documented but missing CLI commands** → implemented: `undo` (with `list`,
  `N`, `--all`, `--path`), `stats`, `sessions`, `audit json|csv`, and the
  `--dry-run` / `--session <id>` flags.
- **Unused `Git.status()` / `Git.log()`** → exposed to the agent as the new
  `git_status` and `git_log` tools.
- **Ad-hoc external-URL opening** → real `openExternalUrl()` implementation with
  per-platform handling.
- **Password/code hashing helper** → real scrypt KDF instead of a placeholder
  digest.

## 5. New features

- `git_status` and `git_log` agent tools.
- Audit-log export (`engine.exportAuditLog("json" | "csv")`, `openforge audit
  json|csv`) with CSV formula-injection escaping.
- Strict command-allowlist mode in the security guard (`allowedCommands`).
- Secret scrubbing utility (`core/security/env.ts`) reusable by any spawn site.
- Rate-limited one-time codes and password lockout.
- New environment switches: `OPENFORGE_PASSWORD_PEPPER`,
  `OPENFORGE_DISABLE_DEV_CODES`.
- `tests/hardening.test.ts`: 12 regression tests covering every class of issue
  above.

## 6. Verification

```
npx tsc -p tsconfig.core.json --noEmit   # clean
npx tsx --test tests/*.test.ts           # 68 passed, 0 failed
```

(The renderer type-check still requires `@types/react`, which is a
dev-dependency install, not a code issue.)

## 7. Recommended next steps

- Sign and notarise release builds; enable Electron's `fuses` to disable
  `run-as-node`.
- Move `auth.json` secrets to the OS keychain.
- Add a CI job running `npm run typecheck && npm test` on every push.
