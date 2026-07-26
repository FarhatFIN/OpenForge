# Contributing to OpenForge

Thanks for your interest in improving OpenForge! This document explains how to get set up and what we expect from contributions.

## Getting started

```bash
git clone <your-fork>
cd openforge
npm install
npm test          # must pass before and after your change
npm run typecheck
```

Useful during development:

- `npm run cli -- chat` — exercise the agent from the terminal.
- `npm run dev` — Electron + Vite with hot reload.
- `tsx --test tests/agent.test.ts` — run a single test file.

## Project layout

- `src/core` — the engine. **No UI imports, no runtime dependencies.** Everything here must be testable headlessly.
- `src/cli` — thin CLI over the engine.
- `src/main` / `src/renderer` — Electron shell and React UI. All privileged work stays in the main process; the renderer talks only through the preload bridge.
- `tests` — `node:test` suite. New core features need tests; use `MockProvider` instead of real APIs.

## Rules of the road

1. **Security first.** Any new tool or IPC handler must go through `SecurityGuard` (path jail + command screening) and write to the audit log. PRs that bypass the guard will not be merged.
2. **Keep the core dependency-free.** Providers use `fetch`; storage uses `node:sqlite`. Think twice before adding a package.
3. **Tests are offline.** The suite must run with no network and no API keys.
4. **Small, focused PRs** with a clear description of what and why.
5. **Style:** TypeScript strict mode, tabs, no `any` unless unavoidable, meaningful names over comments, but do comment non-obvious decisions.

## Adding a provider

1. Create `src/core/providers/<name>.ts` implementing the `Provider` interface (translate the neutral message log + tool schemas to the vendor API and back).
2. Register it in `src/core/providers/index.ts` and add a default model in `config.ts`.
3. Add factory tests in `tests/providers.test.ts`.
4. Document it in the README.

## Adding a tool

1. Add the JSON schema to `src/core/tools/definitions.ts` (write a precise description — it is the model's manual).
2. Implement it in `ToolExecutor.dispatch`, going through `SecurityGuard` for any side effect.
3. Add tests in `tests/tools.test.ts`, including at least one failure/security case.

## Reporting bugs & security issues

- Bugs: open an issue with reproduction steps and your OS/Node version.
- Security vulnerabilities: please do **not** open a public issue; contact the maintainers privately first (see docs/SECURITY.md).

## Commit messages

Use the conventional prefix style: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`.
