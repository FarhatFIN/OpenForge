# Project instructions for the OpenForge agent

These conventions are read automatically by OpenForge (and by any other agent
that supports `AGENTS.md`-style instruction files) and injected into the system
prompt. Keep them short — they cost context on every task.

## Conventions

- TypeScript, ESM, **tabs** for indentation, no semicolon-only style changes.
- The core (`src/core`) has **zero runtime dependencies**: use the Node.js
  standard library only. Do not add a package to solve something the stdlib can
  do — that constraint is a feature of this project, not an oversight.
- Imports inside `src/` use the `.js` extension (NodeNext resolution).
- Comments explain *why*, not *what*. A comment that restates the code is noise;
  a comment that records the bug a line prevents is worth keeping.

## Layering

- `src/core` is UI-agnostic and must never import from `src/main` or
  `src/renderer`. Both of those consume `OpenForgeEngine`.
- Every filesystem path goes through `SecurityGuard.resolvePath`, every command
  through `SecurityGuard.approveCommand`. Never call `fs`/`child_process`
  directly from a tool.
- Adding a tool = one schema in `tools/definitions.ts` + one dispatch case in
  `tools/executor.ts` + a test. The tool-parity test fails otherwise.
- Adding an IPC handler = `main.ts` + `preload.cts` + `renderer/openforge.d.ts`.
  A handler without a bridge entry is unreachable dead code.

## Verification

```bash
npm test          # node:test, offline, no API keys required
npm run typecheck # core + renderer
npm run build     # main + renderer bundles
```

- New behaviour needs a test. Bug fixes need a regression test that fails
  before the fix.
- Tests must run offline: use `MockProvider`, `:memory:` storage and
  `makeFixtureProject()`. Never hit the network.
- Skip (do not fail) tests for capabilities the OS denies — see `canSymlink()`.
