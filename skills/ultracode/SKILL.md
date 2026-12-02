---
name: ultracode
description: ultracode:, /ultracode, /workflows, /deep-research, and persistent Dynamic Workflows — orchestrate multi-agent research, audits, reviews, and iterative fixes with adversarial verification.
---

# Copilot Ultracode

Orchestrate complex, multi-file, research, audit, review, or iterative-fix work using Copilot's native **Dynamic Workflows** engine and persistent workflows.

## Activation

- **One-shot**: prefix a prompt with `ultracode: <task>`.
- **Session mode**: `/ultracode on`, `/ultracode xhigh`, `/ultracode off`, `/ultracode status`, or `/ultracode <task>`.
- **Workflows**: `/deep-research <question>`, `/workflows ...`, or `/<saved-workflow-name>`.

## Execution Paths

1. **Run an existing workflow** via `run_dynamic_workflow`:
   - `deep-research` (bundled) — multi-angle research with adversarial claim verification (`verified` / `unverified` / `refuted`) and a cited report.
   - Any discovered saved workflow (`dynamic_workflows_manage({ operation: "list" })`).
2. **Author a bespoke session workflow** when no existing workflow fits:
   - Call `dynamic_workflows_manage({ operation: "guide" })` first for full SDK rules, then author with `dynamic_workflows_manage({ operation: "author", meta, run })` and launch via `run_dynamic_workflow`.
   - Give every independent `ctx.agent(...)` call a unique `label`, guard results against `null`, place `ctx.phase(title)` at top-level transitions, use `additionalProperties: false` with all properties in `required` for structured output schemas, and omit `meta.limits` unless the user specifies a ceiling.
3. **Persist reusable workflows across sessions**:
   - Save validated `.mjs` workflows with `ultracode_save_workflow` (`scope: "personal"` writes `~/.copilot/workflows/`, `scope: "project"` writes `.copilot/workflows/`) and remove them with `ultracode_delete_workflow`.
   - Project workflows in `.copilot/workflows/` are opt-in: approve a repository with `/workflows trust` (revoke with `/workflows untrust`) before loading, then reload extensions (`extensions_reload`) or restart to register new workflows.
4. **Fallback without Dynamic Workflows**: apply the same parallel decomposition and adversarial verification discipline using standard subagents.

## Verification & Completion

- Verify findings and claims independently against primary sources or direct tool output before reporting.
- Classify claims with missing or ambiguous evidence as `unverified`, reserving `refuted` for direct contradicting evidence.
- Complete the task once all workflow phases finish (or a clear stop condition is reached), findings are verified and cited, and any requested saved workflow is written and validated.

See [references/workflow-patterns.md](references/workflow-patterns.md) for copy-ready pipeline, fan-out/fan-in, verification, convergence, and saved-module templates.
