---
name: sdd-forge
description: Deterministic Spec-Driven Development (SDD) workflow for software repositories. Use when the user asks to run SDD Forge, grill requirements before coding, initialize engineering docs (constitution, architecture, coding-standards), compute deterministic review scope and high-risk complexity scores, run read-only dual-axis code reviews (Spec + Standards), or validate changes through a fail-fast stop gate.
---
# sdd-forge

A deterministic, zero-dependency Spec-Driven Development (SDD) workflow combining minimal human checkpoints, dual-axis read-only code review, and fail-fast boundary verification.

## When to Use

- The user asks to follow SDD Forge or spec-driven development on a repository.
- The user wants to clarify tricky requirements (state machines, concurrency, high-risk paths, or cross-module contracts) before writing code.
- The user asks to initialize static engineering docs (`docs/constitution.md`, `docs/architecture.md`, `docs/coding-standards.md`).
- The user asks to score change complexity, detect high-risk diffs, or perform a read-only dual-axis review (Standards + Spec).
- The user wants to run a fail-fast verification gate with 2-round circuit breaking before finishing a coding task.

## Steps

### 1. Inspect Workspace & Load Docs On Demand

Read only what the current step requires rather than dumping all repository docs into context:

- Read `docs/architecture.md` and `GLOSSARY.md` before planning or designing.
- Read `docs/coding-standards.md` and `docs/constitution.md` during review.
- If the user asks to initialize docs in a Git repository, scaffold missing templates from `assets/templates/` into `docs/` without overwriting existing files (use `scripts/doc-contract.js` `scaffoldDocs`).

### 2. Route Work by Risk (Two-Track Interface)

Choose the smallest sufficient workflow based on scope and risk:

- **Micro-edit**: Exactly 1 file, at most 1 hunk, no contract or behavior change, and no high-risk paths (`db-migration`, `auth`, `api-contract`, `secrets`, `ci-config`). Edit directly and run targeted tests.
- **Substantive change**:
  - If the change involves state-machine transitions, concurrency races, high-risk paths, cross-module contract changes, or unclear edge cases, run an adversarial grilling step first: ask only about business rules and failure states (verify technical facts yourself), do not write code until confirmed, and record decisions in `GLOSSARY.md` or `docs/adr/`.
  - If boundaries are already clear and low-risk, proceed directly to TDD implementation.

### 3. Implement with Minimal, Verifiable Units

- Define data structures and expose assumptions before writing logic.
- Keep edits surgical and avoid unrelated refactors.
- Prefer behavior tests that assert user-visible outcomes rather than internal implementation details.

### 4. Run Deterministic Review Scope & Dual-Axis Review

Do not estimate diff complexity mentally. Run the bundled deterministic script on the target repository:

```bash
node scripts/review-scope.js --cwd <repo-path> --with-diff
```

Use the script output (`complexity`, `highRiskHits`, `route`, `diff`) together with `references/review-router.md`, `references/standards-reviewer.md`, and `references/spec-reviewer.md`:

- **`single-axis`** (complexity `≤3` and no high-risk hits): Run Standards review only and note that Spec axis was skipped for small edits.
- **`dual-axis`** (complexity `4–6` and no high-risk hits): Review both Standards and Spec axes in read-only mode.
- **`dual-axis-high-risk`** (complexity `≥7` or any high-risk hit): Review both axes and identify "The One Safety Fact" proving the change is safe, rated on the L1 to L5 evidence ladder (L1 claim, L2 file:line, L3 unreachable proof, L4 runnable test/script, L5 live reproduction). Any high-risk item at `≤ L2` must be marked `Unproven` and verified at `L4`.

### 5. Enforce Fail-Fast Gate & Circuit Breaker

Run the repository verification gate (`scripts/stop-gate.js` `evaluateStopGate`), which resolves commands in priority order:

1. `.sdd-forge.json` (`gate` array of `[bin, ...args]` or `{ bin, args, label }`).
2. `package.json` (`sddForge.gate` array).
3. Fallback to `package.json` `scripts["lint:boundaries"]` (auto-detecting `pnpm`, `yarn`, `bun`, or `npm`).

If the same failure repeats for 2 rounds, stop blind retries immediately: state the shared hidden premise of both failed attempts in one sentence, invalidate it, and decide whether to redesign, revert to a clean checkpoint, or escalate to the user.

## Gotchas

- Never modify files while executing a read-only review phase; if the host lacks read-only subagent isolation, explicitly label the review output as degraded to single-session read-only mode.
- Every Blocker or Major review finding must cite `file:line`, trigger path, and a minimal fix.
- Never hard-code `sh -c` shell strings in `.sdd-forge.json` gate entries; always pass explicit `[bin, ...args]` arrays so execution stays safe and cross-platform.
- Do not repeat or copy long documentation blocks across files; keep a single source of truth (`scripts/contract.js` for constants) and link to it.
