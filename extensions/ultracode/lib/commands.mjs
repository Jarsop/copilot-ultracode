import {
  applyXhighReasoningEffort,
  createUltracodeController,
  formatRunDetail,
  formatRunSummaryLine,
  parseWorkflowCommandArgs,
} from "./controller.mjs";

export { applyXhighReasoningEffort, formatRunDetail, parseWorkflowCommandArgs };

async function safeLog(session, message, options) {
  if (session && typeof session.log === "function") {
    try {
      await session.log(message, options);
    } catch {
      // Never let timeline logging failures interrupt slash commands.
    }
  }
}

/**
 * Create all Ultracode slash command definitions as thin adapters over `controller.mjs`:
 * - /ultracode [on|off|status|xhigh|<task>]
 * - /workflows [list|runs|inspect|pause|resume|cancel|run|trust|untrust|delete|help]
 * - /deep-research <question>
 * - /<saved-workflow-name> for each eligible discovered saved workflow
 */
export function createUltracodeCommands({
  getSession,
  state,
  controller: providedController,
  workflowRegistry,
  dynamicWorkflowsAvailable,
  savedDiscovery,
  cwd,
  personalDir,
  projectDirs,
  projectDir,
  trustFilePath,
  onOutput,
}) {
  const controller =
    providedController ||
    createUltracodeController({
      getSession,
      state,
      workflowRegistry,
      dynamicWorkflowsAvailable,
      discoveryState: savedDiscovery || null,
      cwd,
      personalDir,
      projectDirs,
      projectDir,
      trustFilePath,
    });

  async function notifyCanvas({ command, message, level = "info", view, runId, focus = true }) {
    if (typeof onOutput === "function") {
      await onOutput({ command, message, level, view, runId, focus });
    }
  }

  async function emitOutput(
    session,
    { command, message, options, view, runId, openCanvas = true, focus = true }
  ) {
    await safeLog(session, message, options);
    const level = options?.level || "info";
    if (typeof state?.recordNotice === "function") {
      state.recordNotice({ command, message, level });
    }
    if (runId && typeof state?.setSelectedRunId === "function") {
      state.setSelectedRunId(runId);
    }
    if (openCanvas) {
      await notifyCanvas({ command, message, level, view, runId, focus });
    }
  }

  const ultracodeCommand = {
    name: "ultracode",
    description:
      "Open the Ultracode UI or control session mode: /ultracode [on|off|status|xhigh|<task>]",
    handler: async (context) => {
      const session = getSession();
      const rawArgs = typeof context?.args === "string" ? context.args.trim() : "";
      const lower = rawArgs.toLowerCase();

      if (!rawArgs) {
        const snap = state.snapshot();
        await emitOutput(session, {
          command: "/ultracode",
          message: `Ultracode mode is currently ${snap.enabled ? "ON" : "OFF"} for this session. Use /ultracode on or /ultracode off to change mode.`,
          view: snap.activeView || "workflows",
          focus: true,
        });
        return;
      }

      if (lower === "on" || lower === "off" || lower === "xhigh") {
        const result = await controller.setMode(lower, { command: `/ultracode ${lower}` });
        await notifyCanvas({
          command: `/ultracode ${lower}`,
          message: result.message,
          level: result.level,
          view: state.activeView || "workflows",
          focus: false,
        });
        return;
      }

      if (lower === "status") {
        const snap = state.snapshot();
        const modelInfo = await controller.getModelInfo();
        const bundledNames = Array.from(workflowRegistry.values())
          .filter((w) => w.scope === "bundled")
          .map((w) => w.name);
        const savedNames = Array.from(workflowRegistry.values())
          .filter((w) => w.scope !== "bundled")
          .map((w) => `${w.name} (${w.scope})`);

        const untrustedCount = Array.isArray(savedDiscovery?.untrustedProjectWorkflows)
          ? savedDiscovery.untrustedProjectWorkflows.length
          : 0;
        const trustSummary = savedDiscovery?.projectTrusted
          ? "trusted"
          : untrustedCount > 0
            ? `untrusted (${untrustedCount} project workflow file(s) awaiting /workflows trust)`
            : "untrusted (opt-in)";

        const lines = [
          `Ultracode status: ${snap.enabled ? "ON" : "OFF"} (session-only)`,
          `Requested effort override: ${snap.reasoningEffortRequested ?? "none"}`,
          `Active model: ${modelInfo.label}`,
          `Dynamic Workflows runtime: ${dynamicWorkflowsAvailable ? "available" : "unavailable (fallback mode)"}`,
          `Project workflows trust: ${trustSummary}`,
          `Bundled workflows (${bundledNames.length}): ${bundledNames.join(", ") || "none"}`,
          `Saved workflows (${savedNames.length}): ${savedNames.join(", ") || "none"}`,
          `Activations this session: keyword=${snap.activations.keyword}, session=${snap.activations.session}, task=${snap.activations.task}`,
        ];
        await emitOutput(session, {
          command: "/ultracode status",
          message: lines.join("\n"),
          view: "journal",
          focus: true,
        });
        return;
      }

      // Any other argument is treated as a one-shot Ultracode task.
      state.armNextTurn();
      await emitOutput(session, {
        command: "/ultracode",
        message: `Dispatching Ultracode task: ${rawArgs}`,
        options: { ephemeral: true },
        openCanvas: false,
      });
      if (session && typeof session.send === "function") {
        await session.send({ prompt: rawArgs });
      }
    },
  };

  const workflowsCommand = {
    name: "workflows",
    description:
      "Manage Ultracode Dynamic Workflows: /workflows [list|runs|inspect|pause|resume|cancel|run|trust|untrust|delete|help]",
    handler: async (context) => {
      const session = getSession();
      const rawArgs = typeof context?.args === "string" ? context.args.trim() : "";
      const [subcommandRaw = "list", ...restTokens] = rawArgs ? rawArgs.split(/\s+/) : ["list"];
      const subcommand = subcommandRaw.toLowerCase();
      const restRaw = rawArgs.slice(subcommandRaw.length).trim();

      if (subcommand === "help") {
        await emitOutput(session, {
          command: "/workflows help",
          message: [
            "Usage: /workflows <subcommand>",
            "  list                       List bundled and saved workflows",
            "  runs [limit]               List recent Dynamic Workflow runs in this session",
            "  inspect <runId>            Inspect phases, agents, and progress for a run",
            "  pause <runId>              Pause an active workflow run",
            "  resume <runId>             Resume a paused/halted/errored workflow run (non-blocking)",
            "  cancel <runId>             Cancel a workflow run",
            "  run <name> [args]          Start a registered workflow with JSON or text args",
            "  trust                      Trust project-scoped .copilot/workflows/ for this repository",
            "  untrust                    Revoke trust for project-scoped .copilot/workflows/",
            "  delete <name> [scope]      Delete a saved workflow (scope: personal | project)",
          ].join("\n"),
          view: "workflows",
        });
        return;
      }

      if (subcommand === "list") {
        const entries = Array.from(workflowRegistry.values());
        const lines = [`Registered Ultracode workflows (${entries.length}):`];
        for (const entry of entries) {
          const slashNote = entry.slashCommand ? ` [/${entry.slashCommand}]` : "";
          lines.push(
            `- ${entry.name} (${entry.scope})${slashNote}: ${entry.definition.meta.description}`
          );
        }
        const untrustedFiles = Array.isArray(savedDiscovery?.untrustedProjectWorkflows)
          ? savedDiscovery.untrustedProjectWorkflows
          : [];
        if (!savedDiscovery?.projectTrusted && untrustedFiles.length > 0) {
          lines.push(
            "",
            `Untrusted project workflows (${untrustedFiles.length}) — run "/workflows trust" then reload extensions to load:`
          );
          for (const file of untrustedFiles) {
            lines.push(`  • ${file.fileName} (${file.filePath})`);
          }
        }
        if (savedDiscovery?.warnings?.length) {
          lines.push("", `Warnings (${savedDiscovery.warnings.length}):`);
          for (const warn of savedDiscovery.warnings) {
            lines.push(`  ! [${warn.scope}] ${warn.path}: ${warn.reason}`);
          }
        }
        await emitOutput(session, {
          command: "/workflows list",
          message: lines.join("\n"),
          view: "workflows",
        });
        return;
      }

      if (subcommand === "trust") {
        try {
          const res = await controller.trustCurrentProject({ command: "/workflows trust" });
          await notifyCanvas({
            command: "/workflows trust",
            message: res.message,
            view: "workflows",
          });
        } catch (err) {
          await emitOutput(session, {
            command: "/workflows trust",
            message: `/workflows trust failed: ${err instanceof Error ? err.message : String(err)}`,
            options: { level: "error" },
            view: "workflows",
          });
        }
        return;
      }

      if (subcommand === "untrust") {
        try {
          const res = await controller.untrustCurrentProject({ command: "/workflows untrust" });
          await notifyCanvas({
            command: "/workflows untrust",
            message: res.message,
            view: "workflows",
          });
        } catch (err) {
          await emitOutput(session, {
            command: "/workflows untrust",
            message: `/workflows untrust failed: ${err instanceof Error ? err.message : String(err)}`,
            options: { level: "error" },
            view: "workflows",
          });
        }
        return;
      }

      if (subcommand === "delete") {
        const workflowName = restTokens[0];
        const scope = restTokens[1] || "personal";
        if (!workflowName) {
          await emitOutput(session, {
            command: "/workflows delete",
            message: "Usage: /workflows delete <name> [personal|project]",
            options: { level: "warning" },
            view: "workflows",
          });
          return;
        }
        try {
          const res = await controller.deleteSavedWorkflow(workflowName, scope, {
            command: `/workflows delete ${workflowName}`,
          });
          if (!res.deleted) {
            await emitOutput(session, {
              command: `/workflows delete ${workflowName}`,
              message: res.message,
              options: { level: "warning" },
              view: "workflows",
            });
            return;
          }
          await notifyCanvas({
            command: `/workflows delete ${workflowName}`,
            message: res.message,
            view: "workflows",
          });
        } catch (err) {
          await emitOutput(session, {
            command: `/workflows delete ${workflowName}`,
            message: `/workflows delete failed: ${err instanceof Error ? err.message : String(err)}`,
            options: { level: "error" },
            view: "workflows",
          });
        }
        return;
      }

      if (!session?.workflow) {
        await emitOutput(session, {
          command: `/workflows ${subcommand}`,
          message: `Cannot execute "/workflows ${subcommand}": Dynamic Workflows (\`session.workflow\`) are not available in this Copilot CLI runtime.`,
          options: { level: "warning" },
          view: "runs",
        });
        return;
      }

      try {
        if (subcommand === "runs") {
          const limitNum = restTokens[0] ? Number.parseInt(restTokens[0], 10) : NaN;
          const opts = Number.isInteger(limitNum) && limitNum > 0 ? { limit: limitNum } : {};
          const runs = await controller.listRuns(opts);

          if (runs.length === 0) {
            await emitOutput(session, {
              command: "/workflows runs",
              message: "No Dynamic Workflow runs recorded in this session.",
              view: "runs",
            });
          } else {
            await emitOutput(session, {
              command: "/workflows runs",
              message: [`Workflow runs (${runs.length}):`, ...runs.map(formatRunSummaryLine)].join(
                "\n"
              ),
              view: "runs",
            });
          }
          return;
        }

        if (
          subcommand === "inspect" ||
          subcommand === "pause" ||
          subcommand === "resume" ||
          subcommand === "cancel"
        ) {
          const runId = restTokens[0];
          if (!runId) {
            await emitOutput(session, {
              command: `/workflows ${subcommand}`,
              message: `Usage: /workflows ${subcommand} <runId>`,
              options: { level: "warning" },
              view: "runs",
            });
            return;
          }
          const result = await controller.controlRun({
            action: subcommand,
            runId,
            command: `/workflows ${subcommand} ${runId}`,
          });
          await notifyCanvas({
            command: `/workflows ${subcommand} ${runId}`,
            message: result.message,
            view: "runs",
            runId: result.runId,
          });
          return;
        }

        if (subcommand === "run") {
          const workflowName = restTokens[0];
          if (!workflowName) {
            await emitOutput(session, {
              command: "/workflows run",
              message: "Usage: /workflows run <name> [json-or-text-args]",
              options: { level: "warning" },
              view: "workflows",
            });
            return;
          }
          const argStr = restRaw.slice(workflowName.length).trim();
          const result = await controller.startWorkflow(workflowName, argStr, {
            command: `/workflows run ${workflowName}`,
          });
          await notifyCanvas({
            command: `/workflows run ${workflowName}`,
            message: result.message,
            view: "runs",
            runId: result.runId,
          });
          return;
        }

        await emitOutput(session, {
          command: `/workflows ${subcommand}`,
          message: `Unknown /workflows subcommand "${subcommand}". Run "/workflows help" for usage.`,
          options: { level: "warning" },
          view: "workflows",
        });
      } catch (err) {
        await emitOutput(session, {
          command: `/workflows ${subcommand}`,
          message: `/workflows ${subcommand} failed: ${err instanceof Error ? err.message : String(err)}`,
          options: { level: "error" },
          view: "runs",
        });
      }
    },
  };

  const deepResearchCommand = {
    name: "deep-research",
    description: "Run the bundled deep-research workflow: /deep-research <question>",
    handler: async (context) => {
      const session = getSession();
      const rawArgs = typeof context?.args === "string" ? context.args.trim() : "";
      if (!rawArgs) {
        await emitOutput(session, {
          command: "/deep-research",
          message: "Usage: /deep-research <question>",
          options: { level: "warning" },
          view: "workflows",
        });
        return;
      }

      try {
        const result = await controller.startWorkflow("deep-research", rawArgs, {
          command: "/deep-research",
        });
        await notifyCanvas({
          command: "/deep-research",
          message: result.message,
          view: "runs",
          runId: result.runId,
        });
      } catch (err) {
        await emitOutput(session, {
          command: "/deep-research",
          message: `/deep-research failed: ${err instanceof Error ? err.message : String(err)}`,
          options: { level: "error" },
          view: "runs",
        });
      }
    },
  };

  const commands = [ultracodeCommand, workflowsCommand, deepResearchCommand];
  const registeredCommandNames = new Set(commands.map((c) => c.name.toLowerCase()));

  // Auto-register /<name> slash commands for eligible saved workflows.
  for (const entry of workflowRegistry.values()) {
    if (entry.scope === "bundled") continue;
    if (!entry.slashCommandEligible) continue;
    const lowerName = entry.name.toLowerCase();
    if (registeredCommandNames.has(lowerName)) continue;

    registeredCommandNames.add(lowerName);
    entry.slashCommand = entry.name;

    commands.push({
      name: entry.name,
      description: `Run saved ${entry.scope} workflow: ${entry.definition.meta.description}`,
      handler: async (context) => {
        const session = getSession();
        try {
          const result = await controller.startWorkflow(entry.name, context?.args || "", {
            command: `/${entry.name}`,
          });
          await notifyCanvas({
            command: `/${entry.name}`,
            message: result.message,
            view: "runs",
            runId: result.runId,
          });
        } catch (err) {
          await emitOutput(session, {
            command: `/${entry.name}`,
            message: `/${entry.name} failed: ${err instanceof Error ? err.message : String(err)}`,
            options: { level: "error" },
            view: "runs",
          });
        }
      },
    });
  }

  return commands;
}
