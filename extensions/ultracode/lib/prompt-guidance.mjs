export function buildUltracodeContext({
  reason,
  state,
  bundledWorkflowNames = [],
  savedWorkflowNames = [],
  dynamicWorkflowsAvailable = true,
} = {}) {
  const trigger =
    reason === "keyword"
      ? "one-shot `ultracode` keyword trigger"
      : reason === "task"
        ? "`/ultracode <task>` invocation"
        : "session-wide `/ultracode` mode";

  const lines = [
    `<ultracode_mode active="true" trigger="${trigger}">`,
    "Decompose substantial multi-file, research, audit, review, or iterative-fix work into multi-agent workflows.",
    "Verify claims adversarially before reporting; label unverifiable claims `unverified` (use `refuted` only with direct contradicting evidence).",
    dynamicWorkflowsAvailable
      ? 'Prefer `run_dynamic_workflow` or `dynamic_workflows_manage` (call `dynamic_workflows_manage({ operation: "guide" })` before authoring); persist reusable workflows with `ultracode_save_workflow`.'
      : "Dynamic Workflows are unavailable in this runtime; apply parallel decomposition and adversarial verification with standard subagents.",
  ];

  if (dynamicWorkflowsAvailable && bundledWorkflowNames.length > 0) {
    lines.push(`Bundled workflows: ${bundledWorkflowNames.join(", ")}.`);
  }
  if (dynamicWorkflowsAvailable && savedWorkflowNames.length > 0) {
    lines.push(`Saved workflows: ${savedWorkflowNames.join(", ")}.`);
  }
  if (state?.reasoningEffortRequested === "xhigh") {
    lines.push("Reasoning effort requested: `xhigh` (apply deep, thorough analysis).");
  }

  lines.push("</ultracode_mode>");
  return lines.join("\n");
}
