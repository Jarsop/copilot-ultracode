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
}) {
  const ultracodeCommand = {
    name: "ultracode",
    description:
      "Toggle session Ultracode mode or dispatch a task: /ultracode [on|off|status|xhigh|<task>]",
    handler: async (context) => {
      const session = getSession();
      const rawArgs = typeof context?.args === "string" ? context.args.trim() : "";
      const lower = rawArgs.toLowerCase();

      if (!rawArgs) {
        const snap = state.toggle();
        await safeLog(
          session,
          `Ultracode mode is now ${snap.enabled ? "ON" : "OFF"} for this session (effort unchanged).`
        );
        return;
      }

      if (lower === "on") {
        state.setEnabled(true);
        await safeLog(
          session,
          "Ultracode mode is now ON for this session (session-only; reasoning effort unchanged)."
        );
        return;
      }

      if (lower === "off") {
        state.setEnabled(false);
        await safeLog(session, "Ultracode mode is now OFF for this session.");
        return;
      }

      if (lower === "xhigh") {
        state.setEnabled(true, { reasoningEffort: "xhigh" });
        const effortResult = await applyXhighReasoningEffort(session);
        if (effortResult.applied) {
          await safeLog(
            session,
            `Ultracode mode is now ON with reasoningEffort="xhigh" on model ${effortResult.modelId} (session-only).`
          );
        } else {
          await safeLog(
            session,
            `Ultracode mode is now ON (session-only), but could not apply reasoningEffort="xhigh": ${effortResult.reason}`,
            { level: "warning" }
          );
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
        await safeLog(session, lines.join("\n"));
        return;
      }

      // Any other argument is treated as a one-shot Ultracode task.
      state.armNextTurn();
      await safeLog(session, `Dispatching Ultracode task: ${rawArgs}`, { ephemeral: true });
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
        await safeLog(
          session,
          [
            "Usage: /workflows <subcommand>",
            "  list                     List bundled and saved workflows",
            "  runs [limit]             List recent Dynamic Workflow runs in this session",
            "  inspect <runId>          Inspect phases, agents, and progress for a run",
            "  pause <runId>            Pause an active workflow run",
            "  resume <runId>           Resume a paused/halted/errored workflow run",
            "  cancel <runId>           Cancel a workflow run",
            "  run <name> [args]        Start a registered workflow with JSON or text args",
          ].join("\n")
        );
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
        await safeLog(session, lines.join("\n"));
        return;
      }

      const wfApi = session?.workflow;
      if (!wfApi) {
        await safeLog(
          session,
          `Cannot execute "/workflows ${subcommand}": Dynamic Workflows (\`session.workflow\`) are not available in this Copilot CLI runtime.`,
          { level: "warning" }
        );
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
            await safeLog(session, "No Dynamic Workflow runs recorded in this session.");
          } else {
            await safeLog(
              session,
              [`Workflow runs (${runs.length}):`, ...runs.map(formatRunSummaryLine)].join("\n")
            );
          }
          return;
        }

        if (subcommand === "inspect") {
          const runId = restTokens[0];
          if (!runId) {
            await safeLog(session, "Usage: /workflows inspect <runId>", { level: "warning" });
            return;
          }
          const detail =
            typeof wfApi.getRunDetail === "function"
              ? await wfApi.getRunDetail(runId)
              : await wfApi.getRun(runId);
          await safeLog(session, formatRunDetail(detail));
          return;
        }

        if (subcommand === "pause") {
          const runId = restTokens[0];
          if (!runId) {
            await safeLog(session, "Usage: /workflows pause <runId>", { level: "warning" });
            return;
          }
          const envelope = await wfApi.pause(runId);
          await safeLog(
            session,
            `Paused workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "paused"}).`
          );
          return;
        }

        if (subcommand === "resume") {
          const runId = restTokens[0];
          if (!runId) {
            await safeLog(session, "Usage: /workflows resume <runId>", { level: "warning" });
            return;
          }
          const envelope = await wfApi.resume(runId, {
            notifyOnComplete: true,
            logPhaseNames: true,
          });
          await safeLog(
            session,
            `Resumed workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "running"}).`
          );
          return;
        }

        if (subcommand === "cancel") {
          const runId = restTokens[0];
          if (!runId) {
            await safeLog(session, "Usage: /workflows cancel <runId>", { level: "warning" });
            return;
          }
          const envelope = await wfApi.cancel(runId);
          await safeLog(
            session,
            `Cancelled workflow run ${envelope?.runId || runId} (status: ${envelope?.status || "cancelled"}).`
          );
          return;
        }

        if (subcommand === "run") {
          const workflowName = restTokens[0];
          if (!workflowName) {
            await safeLog(session, "Usage: /workflows run <name> [json-or-text-args]", {
              level: "warning",
            });
            return;
          }
          const argStr = restRaw.slice(workflowName.length).trim();
          const entry = workflowRegistry.get(workflowName);
          const parsedArgs = parseWorkflowCommandArgs(argStr, entry?.definition?.meta?.argsSchema);
          const envelope = await startOrRunWorkflow(session, workflowName, parsedArgs);
          await safeLog(
            session,
            `Started workflow "${workflowName}" (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`
          );
          return;
        }

        await safeLog(
          session,
          `Unknown /workflows subcommand "${subcommand}". Run "/workflows help" for usage.`,
          { level: "warning" }
        );
      } catch (err) {
        await safeLog(
          session,
          `/workflows ${subcommand} failed: ${err instanceof Error ? err.message : String(err)}`,
          { level: "error" }
        );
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
        await safeLog(session, "Usage: /deep-research <question>", { level: "warning" });
        return;
      }

      try {
        const entry = workflowRegistry.get("deep-research");
        const parsedArgs = parseWorkflowCommandArgs(rawArgs, entry?.definition?.meta?.argsSchema);
        const envelope = await startOrRunWorkflow(session, "deep-research", parsedArgs);
        await safeLog(
          session,
          `Started deep-research (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`
        );
      } catch (err) {
        await safeLog(
          session,
          `/deep-research failed: ${err instanceof Error ? err.message : String(err)}`,
          { level: "error" }
        );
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
          await safeLog(
            session,
            `Started saved workflow "${entry.name}" (runId: ${envelope?.runId || "unknown"}, status: ${envelope?.status || "running"}).`
          );
        } catch (err) {
          await safeLog(
            session,
            `/${entry.name} failed: ${err instanceof Error ? err.message : String(err)}`,
            { level: "error" }
          );
        }
      },
    });
  }

  return commands;
}
