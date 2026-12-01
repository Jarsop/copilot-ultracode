import { applyXhighReasoningEffort } from "./commands.mjs";
import {
  deleteWorkflow,
  discoverSavedWorkflows,
  saveWorkflow,
} from "./saved-workflows.mjs";

function ok(payload) {
  return {
    textResultForLlm: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
    resultType: "success",
  };
}

function fail(message) {
  return {
    textResultForLlm: String(message),
    resultType: "failure",
  };
}

/**
 * Create the 5 Ultracode agent tools:
 * - ultracode_save_workflow
 * - ultracode_list_saved_workflows
 * - ultracode_delete_workflow
 * - ultracode_status
 * - ultracode_set_mode
 */
export function createUltracodeTools({
  getSession,
  state,
  workflowRegistry,
  dynamicWorkflowsAvailable,
  cwd,
  personalDir,
  projectDirs,
  projectDir,
}) {
  return [
    {
      name: "ultracode_save_workflow",
      description:
        "Save a reusable Dynamic Workflow (.mjs) into ~/.copilot/workflows/ (personal) or .copilot/workflows/ (project). Validates WorkflowJsonSchema subset, symlink safety, and JS syntax.",
      parameters: {
        type: "object",
        required: ["name", "description", "phases", "runBody"],
        properties: {
          name: {
            type: "string",
            description: "Workflow name (alphanumerics, hyphens, underscores; e.g. 'release-audit')",
          },
          description: {
            type: "string",
            description: "Human-readable description of what the workflow does and its expected args",
          },
          phases: {
            type: "array",
            description: "Declared progress phases matching ctx.phase(title) calls",
            items: {
              type: "object",
              required: ["title"],
              properties: {
                title: { type: "string" },
                detail: { type: "string" },
              },
            },
          },
          argsSchema: {
            type: "object",
            description:
              "Optional WorkflowJsonSchema subset (type, required, enum, const, properties, items, anyOf/oneOf/allOf)",
          },
          limits: {
            type: "object",
            description:
              "Optional explicit resource ceilings (only set when the user requested ceilings)",
          },
          runBody: {
            type: "string",
            description:
              "Complete JS function expression for run(ctx), e.g. 'async (ctx) => { ctx.phase(\"Run\"); return { ok: true }; }'",
          },
          scope: {
            type: "string",
            enum: ["personal", "project"],
            description: "Where to save: 'personal' (~/.copilot/workflows) or 'project' (.copilot/workflows). Defaults to 'personal'.",
          },
        },
      },
      handler: async (args) => {
        try {
          const saved = await saveWorkflow({
            name: args?.name,
            description: args?.description,
            phases: args?.phases,
            argsSchema: args?.argsSchema,
            limits: args?.limits,
            runBody: args?.runBody,
            scope: args?.scope || "personal",
            cwd,
            personalDir,
            projectDir,
          });
          return ok({
            saved: true,
            ...saved,
            note: "Reload extensions (extensions_reload) or restart the session to register the newly saved workflow as a native Dynamic Workflow and slash command.",
          });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },

    {
      name: "ultracode_list_saved_workflows",
      description:
        "List discovered saved workflows across personal (~/.copilot/workflows) and project (.copilot/workflows) directories, plus bundled Ultracode workflows and any validation/symlink warnings.",
      parameters: {
        type: "object",
        properties: {
          includeBundled: {
            type: "boolean",
            description: "Include bundled workflows in the response (default: true)",
          },
        },
      },
      handler: async (args) => {
        try {
          const liveDiscovery = await discoverSavedWorkflows({
            cwd,
            personalDir,
            projectDirs,
          });
          const includeBundled = args?.includeBundled !== false;
          const bundled = includeBundled
            ? Array.from(workflowRegistry.values())
                .filter((w) => w.scope === "bundled")
                .map((w) => ({
                  name: w.name,
                  scope: "bundled",
                  description: w.definition.meta.description,
                  phases: w.definition.meta.phases,
                  slashCommand: w.slashCommand || null,
                }))
            : [];

          const saved = liveDiscovery.workflows.map((w) => ({
            name: w.name,
            scope: w.scope,
            filePath: w.filePath,
            description: w.definition.meta.description,
            phases: w.definition.meta.phases,
            argsSchema: w.definition.meta.argsSchema ?? null,
            slashCommandEligible: w.slashCommandEligible,
          }));

          return ok({
            personalDir: liveDiscovery.personalDir,
            projectDirs: liveDiscovery.projectDirs,
            bundled,
            saved,
            overridden: liveDiscovery.overridden,
            warnings: liveDiscovery.warnings,
          });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },

    {
      name: "ultracode_delete_workflow",
      description:
        "Delete a saved workflow by name from personal (~/.copilot/workflows) or project (.copilot/workflows). Refuses symlinks.",
      parameters: {
        type: "object",
        required: ["name"],
        properties: {
          name: {
            type: "string",
            description: "Saved workflow name to delete",
          },
          scope: {
            type: "string",
            enum: ["personal", "project"],
            description: "Scope to delete from ('personal' or 'project'; defaults to 'personal')",
          },
        },
      },
      handler: async (args) => {
        try {
          const result = await deleteWorkflow({
            name: args?.name,
            scope: args?.scope || "personal",
            cwd,
            personalDir,
            projectDir,
          });
          if (!result.deleted) {
            return fail(result.reason || `Workflow "${args?.name}" not found`);
          }
          return ok(result);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },

    {
      name: "ultracode_status",
      description:
        "Inspect current session Ultracode mode, reasoning effort state, Dynamic Workflows availability, and registered bundled/saved workflows.",
      parameters: {
        type: "object",
        properties: {},
      },
      handler: async () => {
        const session = getSession();
        let activeModel = null;
        try {
          const current = await session?.rpc?.model?.getCurrent?.();
          if (current) {
            activeModel = {
              modelId: current.modelId ?? null,
              reasoningEffort: current.reasoningEffort ?? null,
            };
          }
        } catch {
          // Optional capability
        }

        const bundledWorkflows = [];
        const savedWorkflows = [];
        for (const entry of workflowRegistry.values()) {
          if (entry.scope === "bundled") {
            bundledWorkflows.push(entry.name);
          } else {
            savedWorkflows.push({
              name: entry.name,
              scope: entry.scope,
              filePath: entry.filePath,
              slashCommand: entry.slashCommand || null,
            });
          }
        }

        return ok({
          ...state.snapshot(),
          sessionOnly: true,
          dynamicWorkflowsAvailable,
          activeModel,
          cwd,
          bundledWorkflows,
          savedWorkflows,
        });
      },
    },

    {
      name: "ultracode_set_mode",
      description:
        "Enable or disable session-wide Ultracode mode (session-only). Optionally request reasoningEffort 'xhigh' when enabling.",
      parameters: {
        type: "object",
        required: ["enabled"],
        properties: {
          enabled: {
            type: "boolean",
            description: "Whether to enable or disable session-wide Ultracode mode",
          },
          reasoningEffort: {
            type: "string",
            enum: ["unchanged", "xhigh"],
            description:
              "When enabling: 'unchanged' (default, matching Claude Code v2.1.284+) or 'xhigh' to also request xhigh reasoning effort via session.setModel",
          },
        },
      },
      handler: async (args) => {
        if (typeof args?.enabled !== "boolean") {
          return fail("`enabled` must be a boolean.");
        }
        const session = getSession();
        const requestXhigh = args.enabled && args.reasoningEffort === "xhigh";
        const snap = state.setEnabled(args.enabled, {
          reasoningEffort: requestXhigh ? "xhigh" : null,
        });

        let effortOutcome = null;
        if (requestXhigh) {
          effortOutcome = await applyXhighReasoningEffort(session);
        }

        if (typeof state?.recordNotice === "function") {
          const msg = args.enabled
            ? requestXhigh
              ? `Ultracode mode set to ON (xhigh) via tool.`
              : `Ultracode mode set to ON via tool.`
            : `Ultracode mode set to OFF via tool.`;
          state.recordNotice({ command: "ultracode_set_mode", message: msg, level: "info" });
        }

        return ok({
          ...snap,
          sessionOnly: true,
          effortOutcome,
        });
      },
    },
  ];
}
