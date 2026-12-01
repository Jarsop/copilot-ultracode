/**
 * Build concise, high-signal additionalContext injected into the model turn
 * when Ultracode mode is active (via keyword trigger, /ultracode session toggle,
 * or /ultracode <task>).
 */
export function buildUltracodeContext({
  reason,
  state,
  bundledWorkflowNames = [],
  savedWorkflowNames = [],
  dynamicWorkflowsAvailable = true,
}) {
  const triggerLabel =
    reason === "keyword"
      ? "one-shot `ultracode` keyword trigger"
      : reason === "task"
        ? "`/ultracode <task>` invocation"
        : "session-wide `/ultracode` mode";

  const lines = [
    `<ultracode_mode active="true" trigger="${triggerLabel}">`,
    "Ultracode orchestration mode is active for this turn.",
    "",
    "Orchestration discipline:",
    "- Decompose substantial, multi-file, research, audit, review, or iterative-fix work into structured multi-agent workflows rather than doing everything sequentially in one context.",
    "- Prefer Copilot Dynamic Workflows (`run_dynamic_workflow` / `dynamic_workflows_manage`) when available; otherwise parallelize cleanly with focused subagents (`task`) and verify results adversarially.",
    "- Verify claims and findings independently before reporting them. Label unverifiable claims as `unverified` rather than `refuted` unless direct contradicting evidence is found.",
    "- For reusable workflows the user wants to keep across sessions, save them with `ultracode_save_workflow` into `~/.copilot/workflows/` (personal) or `.copilot/workflows/` (project).",
  ];

  if (dynamicWorkflowsAvailable) {
    if (bundledWorkflowNames.length > 0) {
      lines.push(
        "",
        `Bundled Dynamic Workflows ready via \`run_dynamic_workflow\`: ${bundledWorkflowNames.join(", ")}.`
      );
    }
    if (savedWorkflowNames.length > 0) {
      lines.push(
        `Saved Dynamic Workflows ready via \`run_dynamic_workflow\`: ${savedWorkflowNames.join(", ")}.`
      );
    }
    lines.push(
      "",
      "Dynamic Workflow authoring rules (when authoring a bespoke workflow with `dynamic_workflows_manage`):",
      "1. Call `dynamic_workflows_manage({ operation: \"guide\" })` first.",
      "2. Assign a unique `label` to every independent `ctx.agent(...)` call — identical `(prompt, options)` calls are memoized.",
      "3. Always guard `ctx.agent(...)` results against `null` (`v => v !== null`, not `Boolean`).",
      "4. Call `ctx.phase(title)` only at top-level transitions (never inside `ctx.parallel`/`ctx.pipeline`) and match titles declared in `meta.phases`.",
      "5. Prefer `ctx.pipeline` for multi-stage per-item work; use `ctx.parallel` only for true barriers.",
      "6. Stick strictly to Copilot's `WorkflowJsonSchema` subset (`type`, `required`, `enum`, `const`, `properties`, `items`, `anyOf`/`oneOf`/`allOf`). Do not guess `meta.limits` unless the user specifies a ceiling."
    );
  } else {
    lines.push(
      "",
      "Note: Native Dynamic Workflows (`defineWorkflow` / `session.workflow`) are not available in this CLI runtime version. Apply Ultracode decomposition, parallel fan-out, and adversarial verification directly using standard subagents."
    );
  }

  if (state?.reasoningEffortRequested === "xhigh") {
    lines.push("", "Reasoning effort requested: `xhigh` (apply deep, thorough analysis).");
  }

  lines.push("</ultracode_mode>");
  return lines.join("\n");
}
