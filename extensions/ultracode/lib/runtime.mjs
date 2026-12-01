import { BUNDLED_WORKFLOW_DEFINITIONS } from "./bundled-workflows.mjs";
import { createUltracodeCanvasController } from "./canvas.mjs";
import { createUltracodeCommands } from "./commands.mjs";
import { hasUltracodeKeyword } from "./keyword-trigger.mjs";
import { buildUltracodeContext } from "./prompt-guidance.mjs";
import { discoverSavedWorkflows } from "./saved-workflows.mjs";
import { createUltracodeState } from "./state.mjs";
import { createUltracodeTools } from "./tools.mjs";

/**
 * Assemble and start the Ultracode extension runtime against a Copilot SDK
 * surface (`joinSession`, optional `defineWorkflow`, optional `createCanvas`).
 *
 * Uses legacy top-level `joinSession({ tools, commands, hooks, workflows })`
 * keys which Copilot SDK 1.0.115-7 automatically migrates while preserving
 * compatibility with older CLIs (such as 1.0.109), and conditionally attaches
 * `canvases` when `sdk.createCanvas` is available.
 */
export async function startUltracodeExtension({
  sdk,
  cwd = process.cwd(),
  personalDir,
  projectDirs,
  projectDir,
} = {}) {
  if (!sdk || typeof sdk.joinSession !== "function") {
    throw new Error("startUltracodeExtension requires an sdk object with joinSession()");
  }

  const defineWorkflowFn = typeof sdk.defineWorkflow === "function" ? sdk.defineWorkflow : null;
  const dynamicWorkflowsAvailable = defineWorkflowFn !== null;

  const state = createUltracodeState();
  const savedDiscovery = await discoverSavedWorkflows({ cwd, personalDir, projectDirs });

  // Build unified workflow registry: bundled first, then saved workflows (saved overrides bundled by name).
  const workflowRegistry = new Map();
  for (const def of BUNDLED_WORKFLOW_DEFINITIONS) {
    workflowRegistry.set(def.meta.name, {
      name: def.meta.name,
      scope: "bundled",
      filePath: null,
      definition: def,
      slashCommand: def.meta.name === "deep-research" ? "deep-research" : null,
      slashCommandEligible: def.meta.name === "deep-research",
    });
  }

  for (const saved of savedDiscovery.workflows) {
    workflowRegistry.set(saved.name, {
      name: saved.name,
      scope: saved.scope,
      filePath: saved.filePath,
      definition: saved.definition,
      slashCommand: saved.name === "deep-research" ? "deep-research" : null,
      slashCommandEligible: saved.slashCommandEligible,
    });
  }

  const workflowHandles = [];
  const registrationWarnings = [...savedDiscovery.warnings];

  if (defineWorkflowFn) {
    for (const entry of workflowRegistry.values()) {
      try {
        workflowHandles.push(defineWorkflowFn(entry.definition));
      } catch (err) {
        registrationWarnings.push({
          scope: entry.scope,
          path: entry.filePath || entry.name,
          reason: `defineWorkflow(${entry.name}) failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  let sessionRef = null;
  let unsubscribeRunUpdates = null;
  const getSession = () => sessionRef;

  const canvasController = createUltracodeCanvasController({
    sdk,
    getSession,
    state,
    workflowRegistry,
    dynamicWorkflowsAvailable,
  });

  const commands = createUltracodeCommands({
    getSession,
    state,
    workflowRegistry,
    dynamicWorkflowsAvailable,
    savedDiscovery: { ...savedDiscovery, warnings: registrationWarnings },
    onOutput: async ({ view, runId, message }) => {
      await canvasController.openPanel({ view, runId, message });
    },
  });

  const tools = createUltracodeTools({
    getSession,
    state,
    workflowRegistry,
    dynamicWorkflowsAvailable,
    cwd,
    personalDir,
    projectDirs,
    projectDir,
  });

  const bundledWorkflowNames = Array.from(workflowRegistry.values())
    .filter((w) => w.scope === "bundled")
    .map((w) => w.name);

  const savedWorkflowNames = Array.from(workflowRegistry.values())
    .filter((w) => w.scope !== "bundled")
    .map((w) => w.name);

  const hooks = {
    onUserPromptSubmitted: async (input) => {
      const prompt = typeof input?.prompt === "string" ? input.prompt : "";
      if (prompt.trimStart().startsWith("/")) {
        return undefined;
      }

      const armedByTask = state.consumeNextTurn();
      const keywordMatched = !armedByTask && hasUltracodeKeyword(prompt);

      if (!armedByTask && !keywordMatched && !state.enabled) {
        return undefined;
      }

      const reason = armedByTask ? "task" : keywordMatched ? "keyword" : "session";
      state.recordActivation(reason);

      if (reason === "keyword" && sessionRef && typeof sessionRef.log === "function") {
        // Ephemeral timeline notice; do not block hook return if logging fails.
        sessionRef
          .log("Ultracode active for this turn (keyword trigger).", { ephemeral: true })
          .catch(() => {});
      }

      return {
        additionalContext: buildUltracodeContext({
          reason,
          state: state.snapshot(),
          bundledWorkflowNames,
          savedWorkflowNames,
          dynamicWorkflowsAvailable,
        }),
      };
    },
    onSessionEnd: async () => {
      if (typeof unsubscribeRunUpdates === "function") {
        try {
          unsubscribeRunUpdates();
        } catch {
          // Ignore unsubscribe errors during teardown.
        }
        unsubscribeRunUpdates = null;
      }
      await canvasController.closeAll().catch(() => {});
    },
  };

  const joinConfig = {
    tools,
    commands,
    hooks,
  };

  if (dynamicWorkflowsAvailable && workflowHandles.length > 0) {
    joinConfig.workflows = workflowHandles;
  }

  if (canvasController.canvas) {
    joinConfig.canvases = {
      definitions: [canvasController.canvas],
    };
  }

  sessionRef = await sdk.joinSession(joinConfig);

  if (typeof sessionRef?.on === "function") {
    const unsub = sessionRef.on("workflow.run_updated", () => {
      canvasController.broadcastUpdate();
    });
    if (typeof unsub === "function") {
      unsubscribeRunUpdates = unsub;
    }
  }

  if (registrationWarnings.length > 0 && typeof sessionRef?.log === "function") {
    const summary = registrationWarnings
      .map((w) => `[${w.scope}] ${w.path}: ${w.reason}`)
      .join("\n");
    sessionRef
      .log(`Ultracode workflow discovery warnings:\n${summary}`, {
        level: "warning",
        ephemeral: true,
      })
      .catch(() => {});
  }

  return {
    session: sessionRef,
    state,
    workflowRegistry,
    workflowHandles,
    canvasController,
    commands,
    tools,
    hooks,
    warnings: registrationWarnings,
    dynamicWorkflowsAvailable,
  };
}
