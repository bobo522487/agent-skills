# sdd-forge (`agent-skills`)

Zero-dependency Node.js (`>= 20.0.0`) ESM CLI and skills framework for Antigravity, DeepSeek Harness (DSH), Gemini, Claude, Cursor, and Codex.

## Commands
- Install: none required (zero runtime dependencies, no build step)
- Run CLI locally: `node ./cli/index.mjs --help`
- Run focused test: `node --test tests/<file>.test.mjs`
- Run full test suite: `npm test`
- Run repo gate & integrity check: `npm run verify`
- Compute review scope: `node ./core/review-scope.mjs --with-diff`

## Project Layout
- `core/` — deterministic kernel (contracts, review-scope, stop-gate, doc-contract, update-check) and `core/lib/` primitives
- `cli/` — `sdd-forge` CLI (`init`, `install`, `uninstall`, `doctor`, `check`)
- `adapters/` — thin host adapters (`antigravity/`, `dsh/`, `gemini/`, plus skill-host factory)
- `shared/` — distributed static rules (`shared/rules/AGENTS.md`), agents, skills, and templates (`shared/templates/`)
- `tests/` — Node built-in test runner (`node --test`)
- `scripts/` — repository verification scripts (`verify-repo.mjs`)

## Architecture & Boundaries
- Unidirectional dependencies: `cli/` and `adapters/` may import `core/` and read `shared/`; `core/` must never import `cli/` or `adapters/`.
- Public entrypoints: external and cross-package imports must go through `package.json#exports` only.
- Single source of truth: constants live in `core/contract.mjs`, doc scaffolding in `core/doc-contract.mjs`, and distributed workflow rules in `shared/rules/AGENTS.md`.
- Do not hand-edit installed host copies under user home directories; test installation and repair via `sdd-forge install` / `doctor --fix` against temp dirs.

## Verification & PR Expectations
- Run the focused `node --test tests/<file>.test.mjs` for your change first, then run `npm run verify` (executes `.sdd-forge.json` gate: `verify-repo.mjs` + full `node --test`) before finishing.
- Never commit secrets, tokens, or local credentials.

## Agent Workflow Pointers
- Issue tracker (`bobo522487/agent-skills` via `gh` CLI): `docs/agents/issue-tracker.md`
- Domain docs (`GLOSSARY.md` and `docs/adr/` at repo root): `docs/agents/domain.md`
- Architecture & coding standards (read on demand): `docs/architecture.md`, `docs/coding-standards.md`
