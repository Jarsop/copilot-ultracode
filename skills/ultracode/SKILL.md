---
name: ultracode
description: Orchestrate complex, multi-file, research, audit, code review, or iterative-fix work using Copilot Ultracode mode and native Dynamic Workflows (`defineWorkflow`, `dynamic_workflows_manage`, `run_dynamic_workflow`, saved workflows in `~/.copilot/workflows/` and `.copilot/workflows/`). Activate when the user invokes Ultracode (`ultracode`, `/ultracode`, `/workflows`, `/deep-research`) or requests structured multi-agent workflow orchestration.
---

# Copilot Ultracode

Ultracode brings Claude Code's structured multi-agent orchestration discipline to GitHub Copilot CLI and Copilot Desktop on top of Copilot's native **Dynamic Workflows** engine.

## When Ultracode Applies

Ultracode activates when:
- The user includes the standalone word `ultracode` in a prompt (one-shot turn activation),
- The user enables session-wide mode with `/ultracode on` / `/ultracode xhigh` or dispatches `/ultracode <task>` (bare `/ultracode` opens the UI without toggling mode),
- The user invokes `/workflows`, `/deep-research`, or a saved `/<workflow-name>` command, or
- The user explicitly asks to orchestrate multi-agent research, security/code audits, parallel reviews, or iterative fix loops.

## Choosing the Right Execution Path

1. **Run a bundled or saved Dynamic Workflow first** via `run_dynamic_workflow`:
   - `deep-research` — multi-angle research with adversarial claim verification (`verified` / `unverified` / `refuted`, never marking unverifiable claims as `refuted`) and a cited report.
   - `audit-and-verify` — discovers target files, audits each file and adversarially verifies candidate findings via `ctx.pipeline`, then deduplicates and ranks confirmed findings.
   - `parallel-review` — reviews changed or target files concurrently via `ctx.parallel`, then merges and ranks findings into one concise report.
   - `fix-until-green` — runs a verification command via an agent, diagnoses & applies minimal fixes, and iterates until green or 2 consecutive rounds make no progress.
   - Any discovered personal (`~/.copilot/workflows/`) or project (`.copilot/workflows/`) saved workflow (check with `ultracode_list_saved_workflows` or `dynamic_workflows_manage({ operation: "list" })`).

2. **Author a bespoke session workflow** when no existing workflow fits:
   - ALWAYS call `dynamic_workflows_manage({ operation: "guide" })` first.
   - Author with `dynamic_workflows_manage({ operation: "author", meta, run })`.
   - Start with `run_dynamic_workflow({ name, args })` (omit `limits` unless the user specified a ceiling).
   - Inspect progress/results with `dynamic_workflows_manage({ operation: "inspect-run", runId })`.
   - Resume paused/halted/limit-reached runs with `run_dynamic_workflow({ resumeFromRunId: runId })`.

3. **Save reusable workflows across sessions**:
   - Use `ultracode_save_workflow` to write a validated `.mjs` workflow into `~/.copilot/workflows/` (`scope: "personal"`) or `.copilot/workflows/` (`scope: "project"`).
   - Project workflows override personal workflows of the same name (walking up from `cwd` to git root).
   - Reload extensions (`extensions_reload`) or restart the session so newly saved workflows register as native Dynamic Workflows and `/<name>` slash commands.

4. **Fallback on older CLI runtimes without Dynamic Workflows**:
   - If `defineWorkflow` / `session.workflow` is unavailable (e.g. older standalone CLI releases), apply the exact same Ultracode decomposition, parallel fan-out, and adversarial verification discipline using standard subagents.

## Non-Negotiable Copilot Dynamic Workflows Rules

Memorize and enforce every rule below when authoring or reviewing workflows:

1. **Unique `label` per independent `ctx.agent(...)` call**
   - `ctx.agent(prompt, options)` memoizes identical `(prompt, options)` calls — even when issued concurrently.
   - Five calls with the same prompt and no distinct `label` execute **one** subagent awaited five times!
   - Always assign a distinct `label` (for example `audit:${i}:${file}`, `research:${i}`, `verify:${i}`, `fix:round-${round}`).

2. **Guard every `ctx.agent(...)` result against `null`**
   - Ordinary subagent failures, empty replies, and schema mismatches after 2 correction turns resolve to `null` (they do NOT throw).
   - Always check `result !== null` before reading properties, and filter arrays with `.filter((v) => v !== null)` — never `.filter(Boolean)` when `false`, `0`, or `""` are valid values.

3. **`ctx.phase(title)` is run-global**
   - Call `ctx.phase(title)` ONLY at top-level phase transitions, NEVER inside `ctx.parallel(...)` or `ctx.pipeline(...)` callbacks.
   - Every `title` passed to `ctx.phase(title)` MUST match a title declared in `meta.phases`.

4. **Prefer `ctx.pipeline` over `ctx.parallel` for multi-stage per-item work**
   - `ctx.pipeline(items, stage1, stage2, ...)` advances each item immediately when its own prior stage finishes (no barrier latency).
   - Use `ctx.parallel(thunks)` only when a true barrier is required (e.g. merging/deduplicating across the entire set, global ranking, or cross-item comparison).

5. **Stick strictly to Copilot's `WorkflowJsonSchema` subset**
   - Honored keywords in `meta.argsSchema` and `options.schema`: `type`, `required`, `enum`, `const`, recursive `properties` and `items`, and `anyOf` / `oneOf` / `allOf` (`oneOf` behaves like `anyOf`).
   - Do NOT rely on `additionalProperties`, `pattern`, `minLength`/`maxLength`, `format`, `minimum`/`maximum`, or boolean schemas — validate semantic constraints in JS inside `run(ctx)`.

6. **Never guess `meta.limits`**
   - Omit `meta.limits` (and per-run `limits` overrides) unless the user explicitly specified a ceiling. Guessed limits cause premature `workflow_limit_reached` failures after spending credits.

7. **Durable steps & checkpoints**
   - `ctx.step(key, producer)` journals by `key` alone; version the key (`"discover-v2"`) if its meaning or inputs change, and always return JSON-serializable values (never `undefined`).
   - `ctx.pause(key)` is top-level only (never inside `ctx.parallel`/`ctx.pipeline`).

8. **Self-contained authored workflows & no stdout**
   - Define every schema, constant, and helper inside the `run` function when using `dynamic_workflows_manage({ operation: "author" })`, and load modules with `await import(...)`.
   - Never call `console.log()` in extension/workflow code — use `ctx.log(...)` (or `session.log(...)`).

9. **Adversarial verification honesty**
   - Verify findings and research claims independently before reporting them.
   - Label unverifiable claims as `unverified` (explaining what evidence is missing); mark a claim `refuted` ONLY with direct contradicting evidence.

## Reference Patterns

See [references/workflow-patterns.md](references/workflow-patterns.md) for concrete, copy-ready patterns for:
- Multi-stage pipeline (`audit -> verify -> rank`)
- Fan-out / fan-in research with `verified` / `unverified` / `refuted` verdicts
- Iterative convergence loop (`fix-until-green` with 2-round no-progress stop)
- Durable step journaling and `ctx.pause` checkpoints
- Saved workflow `.mjs` file template for `~/.copilot/workflows/` and `.copilot/workflows/`
