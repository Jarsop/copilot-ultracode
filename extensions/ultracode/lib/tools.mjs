import { deleteWorkflow, isProjectTrusted, saveWorkflow } from "./saved-workflows.mjs";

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
 * Create the 2 Ultracode agent tools:
 * - ultracode_save_workflow
 * - ultracode_delete_workflow
 */
export function createUltracodeTools({
  controller,
  state,
  cwd,
  personalDir,
  projectDir,
  trustFilePath,
  onStateChanged,
} = {}) {
  return [
    {
      name: "ultracode_save_workflow",
      description:
        "Save a reusable Dynamic Workflow (.mjs) into ~/.copilot/workflows/ (personal) or .copilot/workflows/ (project). Validates WorkflowJsonSchema, symlink safety, and JS syntax.",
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
              "Optional WorkflowJsonSchema (type, required, enum, const, properties, items, anyOf/oneOf/allOf, additionalProperties, etc.)",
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
            description:
              "Where to save: 'personal' (~/.copilot/workflows) or 'project' (.copilot/workflows). Defaults to 'personal'.",
          },
        },
      },
      handler: async (args) => {
        try {
          const scope = args?.scope || "personal";
          const saved = await saveWorkflow({
            name: args?.name,
            description: args?.description,
            phases: args?.phases,
            argsSchema: args?.argsSchema,
            limits: args?.limits,
            runBody: args?.runBody,
            scope,
            cwd,
            personalDir,
            projectDir,
          });

          let note =
            "Reload extensions (extensions_reload) or restart the session to register the newly saved workflow as a native Dynamic Workflow and slash command.";
          if (scope === "project") {
            const trusted = await isProjectTrusted({ cwd, trustFilePath });
            if (!trusted) {
              note =
                "Project workflows are opt-in: run `/workflows trust` and then `extensions_reload` (or restart the session) to load and register this project workflow.";
            }
          }

          if (typeof state?.recordNotice === "function") {
            state.recordNotice({
              command: "ultracode_save_workflow",
              message: `Saved ${scope} workflow "${saved.name}" (${saved.filePath}). ${note}`,
              level: "info",
            });
          }
          if (typeof onStateChanged === "function") {
            onStateChanged();
          }

          return ok({
            saved: true,
            ...saved,
            note,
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
          const scope = args?.scope || "personal";
          const result = controller
            ? await controller.deleteSavedWorkflow(args?.name, scope, {
                command: "ultracode_delete_workflow",
              })
            : await deleteWorkflow({
                name: args?.name,
                scope,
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
  ];
}
