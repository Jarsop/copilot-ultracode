/**
 * Parse raw slash-command arguments into a workflow args object.
 * - Empty string -> `{}`
 * - Starts with `{` -> parsed JSON object (throws descriptive error on invalid JSON)
 * - Otherwise -> maps raw text to the workflow's first required string property
 *   in `argsSchema` (e.g. `question`, `command`), or `{ input: rawText }`.
 */
export function parseWorkflowCommandArgs(rawArgs, argsSchema) {
  const trimmed = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (!trimmed) {
    return {};
  }

  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Workflow JSON arguments must be a JSON object.");
    }
    return parsed;
  }

  const required = Array.isArray(argsSchema?.required) ? argsSchema.required : [];
  const props = argsSchema?.properties && typeof argsSchema.properties === "object"
    ? argsSchema.properties
    : {};

  for (const field of required) {
    if (props[field]?.type === "string") {
      return { [field]: trimmed };
    }
  }

  for (const [field, schema] of Object.entries(props)) {
    if (schema?.type === "string") {
      return { [field]: trimmed };
    }
  }

  return { input: trimmed };
}

/**
 * Attempt to set reasoningEffort to `xhigh` on the current session model.
 */
export async function applyXhighReasoningEffort(session) {
  if (!session || typeof session.setModel !== "function") {
    return {
      applied: false,
      reason: "This Copilot runtime does not expose session.setModel().",
    };
  }

  let currentModelId = null;
  try {
    const current = await session.rpc?.model?.getCurrent?.();
    currentModelId = current?.modelId || null;
  } catch (err) {
    return {
      applied: false,
      reason: `Could not read current model via session.rpc.model.getCurrent(): ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!currentModelId) {
    return {
      applied: false,
      reason: "Current model ID is unavailable; cannot apply reasoningEffort 'xhigh'.",
    };
  }

  try {
    await session.setModel(currentModelId, { reasoningEffort: "xhigh" });
    return { applied: true, modelId: currentModelId };
  } catch (err) {
    return {
      applied: false,
      modelId: currentModelId,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function safeLog(session, message, options) {
  if (session && typeof session.log === "function") {
    await session.log(message, options);
  }
}

async function startOrRunWorkflow(session, name, args) {
  const wf = session?.workflow;
  if (!wf) {
    throw new Error(
      "Native Dynamic Workflows (`session.workflow`) are unavailable in this Copilot CLI version."
    );
  }
  const runOptions = {
    args,
    notifyOnComplete: true,
    logPhaseNames: true,
  };
  if (typeof wf.start === "function") {
    return await wf.start(name, runOptions);
  }
  if (typeof wf.run === "function") {
    return await wf.run(name, runOptions);
  }
  throw new Error("Session workflow API exposes neither start() nor run().");
}

function formatRunSummaryLine(run) {
  const id = run.runId || run.id || "unknown";
  const name = run.workflowName || run.name || "unknown";
  const status = run.status || "unknown";
  return `- ${id}  ${name}  [${status}]`;
}

function formatRunDetail(detail) {
  const lines = [
    `Workflow run: ${detail.runId || detail.id || "unknown"}`,
    `Workflow: ${detail.workflowName || detail.name || "unknown"}`,
    `Status: ${detail.status || "unknown"}`,
  ];

  if (Array.isArray(detail.phases) && detail.phases.length > 0) {
    lines.push("Phases:");
    for (const phase of detail.phases) {
      lines.push(`  - ${phase.title}: ${phase.status || "unknown"}`);
    }
  }

  if (Array.isArray(detail.agents) && detail.agents.length > 0) {
    lines.push(`Agents (${detail.agents.length}):`);
    for (const agent of detail.agents.slice(0, 12)) {
      const label = agent.label || agent.agentId || "agent";
      const status = agent.status || "unknown";
      lines.push(`  - ${label}: ${status}`);
    }
    if (detail.agents.length > 12) {
      lines.push(`  ... and ${detail.agents.length - 12} more`);
    }
  }

  const progressLines = detail.progress?.lines || detail.progressLines || [];
  if (Array.isArray(progressLines) && progressLines.length > 0) {
    lines.push("Recent progress:");
    for (const entry of progressLines.slice(-8)) {
      const msg = typeof entry === "string" ? entry : entry.message || JSON.stringify(entry);
      lines.push(`  • ${msg}`);
    }
  }

  if (detail.failure) {
    lines.push(`Failure: ${JSON.stringify(detail.failure)}`);
  } else if (detail.error) {
    lines.push(`Error: ${String(detail.error)}`);
  }

  return lines.join("\n");
}

/**
 * Create all Ultracode slash command definitions:
 * - /ultracode [on|off|status|xhigh|<task>]
 * - /workflows [list|runs|inspect|pause|resume|cancel|run]
 * - /deep-research <question>
 * - /<saved-workflow-name> for each eligible discovered saved workflow
 */
export function createUltracodeCommands({
  getSession,
  state,
  workflowRegistry,
  dynamicWorkflowsAvailable,
  savedDiscovery,
  onOutput,
}) {
  async function emitOutput(session, { command, message, options, view, runId, openCanvas = true }) {
    await safeLog(session, message, options);
    const level = options?.level || "info";
    if (typeof state?.recordNotice === "function") {
      state.recordNotice({ command, message, level });
    }
    if (runId && typeof state?.setSelectedRunId === "function") {
      state.setSelectedRunId(runId);
    }
    if (openCanvas && typeof onOutput === "function") {
      await onOutput({ command, message, level, view, runId });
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
          view: "overview",
        });
        return;
      }

      if (lower === "on") {
        state.setEnabled(true);
        await emitOutput(session, {
          command: "/ultracode on",
          message:
            "Ultracode mode is now ON for this session (session-only; reasoning effort unchanged).",
          view: "overview",
        });
        return;
      }

      if (lower === "off") {
        state.setEnabled(false);
        await emitOutput(session, {
          command: "/ultracode off",
          message: "Ultracode mode is now OFF for this session.",
          view: "overview",
        });
        return;
      }

      if (lower === "xhigh") {
        state.setEnabled(true, { reasoningEffort: "xhigh" });
        const effortResult = await applyXhighReasoningEffort(session);
        if (effortResult.applied) {
          await emitOutput(session, {
            command: "/ultracode xhigh",
            message: `Ultracode mode is now ON with reasoningEffort="xhigh" on model ${effortResult.modelId} (session-only).`,
            view: "overview",
          });
        } else {
          await emitOutput(session, {
            command: "/ultracode xhigh",
            message: `Ultracode mode is now ON (session-only), but could not apply reasoningEffort="xhigh": ${effortResult.reason}`,
            options: { level: "warning" },
            view: "overview",
          });
        }
        return;
      }

      if (lower === "status") {
        const snap = state.snapshot();
        let modelLine = "unknown";
        try {
          const currentModel = await session?.rpc?.model?.getCurrent?.();
          if (currentModel?.modelId) {
            modelLine = currentModel.reasoningEffort
              ? `${currentModel.modelId} (effort: ${currentModel.reasoningEffort})`
              : currentModel.modelId;
          }
        } catch {
          // Ignore if runtime does not expose model.getCurrent.
        }

        const bundledNames = Array.from(workflowRegistry.values())
          .filter((w) => w.scope === "bundled")
          .map((w) => w.name);
        const savedNames = Array.from(workflowRegistry.values())
          .filter((w) => w.scope !== "bundled")
          .map((w) => `${w.name} (${w.scope})`);

        const lines = [
          `Ultracode status: ${snap.enabled ? "ON" : "OFF"} (session-only)`,
          `Requested effort override: ${snap.reasoningEffortRequested ?? "none"}`,
          `Active model: ${modelLine}`,
          `Dynamic Workflows runtime: ${dynamicWorkflowsAvailable ? "available" : "unavailable (fallback mode)"}`,
          `Bundled workflows (${bundledNames.length}): ${bundledNames.join(", ") || "none"}`,
          `Saved workflows (${savedNames.length}): ${savedNames.join(", ") || "none"}`,
          `Activations this session: keyword=${snap.activations.keyword}, session=${snap.activations.session}, task=${snap.activations.task}`,
        ];
        await emitOutput(session, {
          command: "/ultracode status",
          message: lines.join("\n"),
          view: "overview",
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
      "Manage Ultracode Dynamic Workflows: /workflows [list|runs|inspect|pause|resume|cancel|run]",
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
            "  list                     List bundled and saved workflows",
            "  runs [limit]             List recent Dynamic Workflow runs in this session",
            "  inspect <runId>          Inspect phases, agents, and progress for a run",
            "  pause <runId>            Pause an active workflow run",
            "  resume <runId>           Resume a paused/halted/errored workflow run",
            "  cancel <runId>           Cancel a workflow run",
            "  run <name> [args]        Start a registered workflow with JSON or text args",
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
          lines.push(`- ${entry.name} (${entry.scope})${slashNote}: ${entry.definition.meta.description}`);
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

      const wfApi = session?.workflow;
      if (!wfApi) {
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
          let runs;
          if (Number.isInteger(limitNum) && limitNum > 0) {
            const page = await wfApi.listRuns({ limit: limitNum });
            runs = Array.isArray(page) ? page : page?.runs || [];
          } else {
            const res = await wfApi.listRuns();
            runs = Array.isArray(res) ? res : res?.runs || [];
          }

          if (runs.length === 0) {
            await emitOutput(session, {
              command: "/workflows runs",
              message: "No Dynamic Workflow runs recorded in this session.",
              view: "runs",
            });
          } else {
            await emitOutput(session, {
              command: "/workflows runs",
              message: [`Workflow runs (${runs.length}):`, ...runs.map(formatRunSummaryLine)].join("\n"),
              view: "runs",
            });
          }
          return;
        }

        if (subcommand === "inspect") {
          const runId = restTokens[0];
          if (!runId) {
            await emitOutput(session, {
              command: "/workflows inspect",
              message: "Usage: /workflows inspect <runId>",
              options: { level: "warning" },
              view: "runs",
            });
            return;
          }
          const detail =
            typeof wfApi.getRunDetail === "function"
              ? await wfApi.getRunDetail(runId)
              : await wfApi.getRun(runId);
          await emitOutput(session, {
            command: `/workflows inspect ${runId}`,
            message: formatRunDetail(detail),
            view: "runs",
            runId,
          });
          return;
        }

        if (subcommand === "pause") {
          const runId = restTokens[0];
          if (!runId) {
            await emitOutput(session, {
              command: "/workflows pause",
              message: "Usage: /workflows pause <runId>",
              options: { level: "warning" },
              view: "runs",
            });
            return;
          }
          const envelope = await wfApi.pause(runId);
          await emitOutput(session, {
            command: `/workflows pause ${runId}`,
            message: `Paused workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "paused"}).`,
            view: "runs",
            runId: envelope?.runId || runId,
          });
          return;
        }

        if (subcommand === "resume") {
          const runId = restTokens[0];
          if (!runId) {
            await emitOutput(session, {
              command: "/workflows resume",
              message: "Usage: /workflows resume <runId>",
              options: { level: "warning" },
              view: "runs",
            });
            return;
          }
          const envelope = await wfApi.resume(runId, {
            notifyOnComplete: true,
            logPhaseNames: true,
          });
          await emitOutput(session, {
            command: `/workflows resume ${runId}`,
            message: `Resumed workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "running"}).`,
            view: "runs",
            runId: envelope?.runId || runId,
          });
          return;
        }

        if (subcommand === "cancel") {
          const runId = restTokens[0];
          if (!runId) {
            await emitOutput(session, {
              command: "/workflows cancel",
              message: "Usage: /workflows cancel <runId>",
              options: { level: "warning" },
              view: "runs",
            });
            return;
          }
          const envelope = await wfApi.cancel(runId);
          await emitOutput(session, {
            command: `/workflows cancel ${runId}`,
            message: `Cancelled workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "cancelled"}).`,
            view: "runs",
            runId: envelope?.runId || runId,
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
          const entry = workflowRegistry.get(workflowName);
          const parsedArgs = parseWorkflowCommandArgs(argStr, entry?.definition?.meta?.argsSchema);
          const envelope = await startOrRunWorkflow(session, workflowName, parsedArgs);
          await emitOutput(session, {
            command: `/workflows run ${workflowName}`,
            message: `Started workflow "${workflowName}" (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`,
            view: "runs",
            runId: envelope?.runId,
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
        const entry = workflowRegistry.get("deep-research");
        const parsedArgs = parseWorkflowCommandArgs(rawArgs, entry?.definition?.meta?.argsSchema);
        const envelope = await startOrRunWorkflow(session, "deep-research", parsedArgs);
        await emitOutput(session, {
          command: "/deep-research",
          message: `Started deep-research (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`,
          view: "runs",
          runId: envelope?.runId,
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
          const parsedArgs = parseWorkflowCommandArgs(
            context?.args || "",
            entry.definition.meta.argsSchema
          );
          const envelope = await startOrRunWorkflow(session, entry.name, parsedArgs);
          await emitOutput(session, {
            command: `/${entry.name}`,
            message: `Started saved workflow "${entry.name}" (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`,
            view: "runs",
            runId: envelope?.runId,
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
