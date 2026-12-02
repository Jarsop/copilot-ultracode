import {
  deleteWorkflow,
  inspectProjectWorkflows,
  isProjectTrusted,
  trustProject,
  untrustProject,
} from "./saved-workflows.mjs";

const NANO_AIU_PER_CREDIT = 1_000_000_000;

/**
 * Parse raw slash-command arguments into a workflow args object.
 * - Empty string -> `{}`
 * - Starts with `{` -> parsed JSON object (throws descriptive error on invalid JSON)
 * - Otherwise -> maps raw text to the workflow's first required string property
 *   in `argsSchema` (e.g. `question`), or first string property, or `{ input: rawText }`.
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
  const props =
    argsSchema?.properties && typeof argsSchema.properties === "object"
      ? argsSchema.properties
      : {};

  const isStringSchema = (schema) =>
    schema?.type === "string" || (Array.isArray(schema?.type) && schema.type.includes("string"));

  for (const field of required) {
    if (isStringSchema(props[field])) {
      return { [field]: trimmed };
    }
  }

  for (const [field, schema] of Object.entries(props)) {
    if (isStringSchema(schema)) {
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

/**
 * Format nano-AIU spend as human-readable AI credits (1 credit = 1e9 nano-AIU).
 */
export function formatNanoAiu(nanoAiu) {
  if (typeof nanoAiu !== "number" || !Number.isFinite(nanoAiu) || nanoAiu <= 0) {
    return "0.00 credits";
  }
  const credits = nanoAiu / NANO_AIU_PER_CREDIT;
  return `${credits.toFixed(2)} credits`;
}

/**
 * Format a millisecond duration into a compact human-readable string.
 */
export function formatDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "0ms";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

/**
 * Format a single workflow run summary line.
 */
export function formatRunSummaryLine(run) {
  const id = run?.runId || run?.id || "unknown";
  const name = run?.workflowName || run?.name || "unknown";
  const status = run?.status || "unknown";
  const extras = [];
  if (run?.consumed && typeof run.consumed === "object") {
    if (typeof run.consumed.activeMs === "number") {
      extras.push(formatDurationMs(run.consumed.activeMs));
    }
    if (typeof run.consumed.nanoAiu === "number") {
      extras.push(formatNanoAiu(run.consumed.nanoAiu));
    }
  }
  const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
  return `- ${id}  ${name}  [${status}]${suffix}`;
}

/**
 * Format a `WorkflowRunDetail` (aligned with Copilot SDK `generated/rpc.d.ts`).
 */
export function formatRunDetail(detail) {
  if (!detail || typeof detail !== "object") {
    return "";
  }

  const lines = [
    `Workflow run: ${detail.runId || detail.id || "unknown"}`,
    `Workflow: ${detail.workflowName || detail.name || "unknown"}`,
    `Status: ${detail.status || "unknown"}`,
  ];

  if (detail.currentPhase && typeof detail.currentPhase.title === "string") {
    lines.push(`Current phase: ${detail.currentPhase.title}`);
  }

  if (detail.consumed && typeof detail.consumed === "object") {
    const active = formatDurationMs(detail.consumed.activeMs);
    const subagents =
      typeof detail.consumed.subagents === "number" ? detail.consumed.subagents : 0;
    const credits = formatNanoAiu(detail.consumed.nanoAiu);
    lines.push(`Consumed: ${active}, ${subagents} subagents, ${credits}`);
  }

  if (Array.isArray(detail.phases) && detail.phases.length > 0) {
    lines.push("Phases:");
    for (const phase of detail.phases) {
      const detailText =
        typeof phase.detail === "string" && phase.detail.trim() ? ` — ${phase.detail.trim()}` : "";
      lines.push(`  - ${phase.title}: ${phase.status || "unknown"}${detailText}`);
    }
  }

  if (Array.isArray(detail.agents) && detail.agents.length > 0) {
    lines.push(`Agents (${detail.agents.length}):`);
    for (const agent of detail.agents.slice(0, 12)) {
      const name = agent.displayName || agent.label || agent.agentId || "agent";
      const status = agent.status || "unknown";
      const meta = [];
      if (typeof agent.activeMs === "number") {
        meta.push(formatDurationMs(agent.activeMs));
      }
      if (typeof agent.consumedNanoAiu === "number") {
        meta.push(formatNanoAiu(agent.consumedNanoAiu));
      }
      const metaSuffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      const activitySuffix =
        typeof agent.activity === "string" && agent.activity.trim()
          ? ` — ${agent.activity.trim()}`
          : "";
      lines.push(`  - ${name}: ${status}${metaSuffix}${activitySuffix}`);
    }
    if (detail.agents.length > 12) {
      lines.push(`  ... and ${detail.agents.length - 12} more`);
    }
  }

  const progressRecords = Array.isArray(detail.progress?.records)
    ? detail.progress.records
    : Array.isArray(detail.progress?.lines)
      ? detail.progress.lines
      : Array.isArray(detail.progressLines)
        ? detail.progressLines
        : [];

  if (progressRecords.length > 0) {
    lines.push("Recent progress:");
    for (const entry of progressRecords.slice(-8)) {
      const msg =
        typeof entry === "string"
          ? entry
          : typeof entry?.text === "string"
            ? entry.text
            : typeof entry?.message === "string"
              ? entry.message
              : JSON.stringify(entry);
      lines.push(`  • ${msg}`);
    }
  }

  const terminal = detail.terminal && typeof detail.terminal === "object" ? detail.terminal : null;
  const reason = terminal?.reason;
  const failure = terminal?.failure ?? detail.failure;
  const error = terminal?.error ?? detail.error;

  if (typeof reason === "string" && reason.trim()) {
    lines.push(`Reason: ${reason.trim()}`);
  }
  if (failure !== undefined && failure !== null) {
    lines.push(`Failure: ${typeof failure === "string" ? failure : JSON.stringify(failure)}`);
  }
  if (error !== undefined && error !== null && String(error).trim()) {
    lines.push(`Error: ${String(error)}`);
  }

  return lines.join("\n");
}

function findPrimaryArg(argsSchema) {
  const required = Array.isArray(argsSchema?.required) ? argsSchema.required : [];
  const props =
    argsSchema?.properties && typeof argsSchema.properties === "object"
      ? argsSchema.properties
      : {};
  const isStringSchema = (schema) =>
    schema?.type === "string" || (Array.isArray(schema?.type) && schema.type.includes("string"));

  for (const field of required) {
    if (isStringSchema(props[field])) return field;
  }
  for (const [field, schema] of Object.entries(props)) {
    if (isStringSchema(schema)) return field;
  }
  return null;
}

async function safeLog(session, message, options) {
  if (session && typeof session.log === "function") {
    try {
      await session.log(message, options);
    } catch {
      // Never let timeline logging failures interrupt control actions.
    }
  }
}

/**
 * Create the single Ultracode business-logic controller shared by
 * slash commands (`commands.mjs`), tools (`tools.mjs`), and Canvas (`canvas.mjs`).
 */
export function createUltracodeController({
  getSession,
  state,
  workflowRegistry,
  dynamicWorkflowsAvailable = false,
  discoveryState = null,
  cwd = process.cwd(),
  personalDir,
  projectDirs,
  projectDir,
  trustFilePath,
  onStateChanged,
}) {
  function notifyStateChanged() {
    if (typeof onStateChanged === "function") {
      try {
        onStateChanged();
      } catch {
        // Never break controller actions when broadcasting UI updates.
      }
    }
  }

  function requireWorkflowApi() {
    const session = getSession();
    const wfApi = session?.workflow;
    if (!wfApi) {
      throw new Error(
        "Dynamic Workflows (`session.workflow`) are not available in this Copilot CLI runtime."
      );
    }
    return { session, wfApi };
  }

  async function setMode(mode, { command } = {}) {
    const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
    const session = getSession();

    if (normalized === "off") {
      state.setEnabled(false);
      const cmd = command || "/ultracode off";
      const message = "Ultracode mode is now OFF for this session.";
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(session, message);
      notifyStateChanged();
      return { ok: true, mode: "off", message, level: "info", state: state.snapshot() };
    }

    if (normalized === "on") {
      state.setEnabled(true, { reasoningEffort: null });
      const cmd = command || "/ultracode on";
      const message =
        "Ultracode mode is now ON for this session (session-only; reasoning effort unchanged).";
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(session, message);
      notifyStateChanged();
      return { ok: true, mode: "on", message, level: "info", state: state.snapshot() };
    }

    if (normalized === "xhigh") {
      state.setEnabled(true, { reasoningEffort: "xhigh" });
      const cmd = command || "/ultracode xhigh";
      const effortResult = await applyXhighReasoningEffort(session);
      const level = effortResult.applied ? "info" : "warning";
      const message = effortResult.applied
        ? `Ultracode mode is now ON with reasoningEffort="xhigh" on model ${effortResult.modelId} (session-only).`
        : `Ultracode mode is now ON (session-only), but could not apply reasoningEffort="xhigh": ${effortResult.reason}`;
      state.recordNotice({ command: cmd, message, level });
      await safeLog(session, message, level === "info" ? undefined : { level });
      notifyStateChanged();
      return {
        ok: true,
        mode: "xhigh",
        message,
        level,
        effortApplied: effortResult.applied,
        effortResult,
        state: state.snapshot(),
      };
    }

    throw new Error(`Unsupported mode "${String(mode)}": expected "off", "on", or "xhigh".`);
  }

  async function getModelInfo() {
    const session = getSession();
    try {
      const current = await session?.rpc?.model?.getCurrent?.();
      const modelId = typeof current?.modelId === "string" ? current.modelId : null;
      const reasoningEffort =
        typeof current?.reasoningEffort === "string" ? current.reasoningEffort : null;
      const label = modelId
        ? reasoningEffort
          ? `${modelId} (effort: ${reasoningEffort})`
          : modelId
        : "unknown";
      return { modelId, reasoningEffort, label };
    } catch {
      return { modelId: null, reasoningEffort: null, label: "unknown" };
    }
  }

  async function listRuns(opts = {}) {
    const session = getSession();
    const wfApi = session?.workflow;
    if (!wfApi || typeof wfApi.listRuns !== "function") {
      return [];
    }
    const hasOpts = opts && typeof opts === "object" && Object.keys(opts).length > 0;
    const res = hasOpts ? await wfApi.listRuns(opts) : await wfApi.listRuns();
    return Array.isArray(res) ? res : Array.isArray(res?.runs) ? res.runs : [];
  }

  async function getRunDetail(runId) {
    const id = typeof runId === "string" ? runId.trim() : "";
    if (!id) {
      throw new Error("runId is required.");
    }
    const { wfApi } = requireWorkflowApi();
    if (typeof wfApi.getRunDetail === "function") {
      return await wfApi.getRunDetail(id);
    }
    if (typeof wfApi.getRun === "function") {
      return await wfApi.getRun(id);
    }
    throw new Error("Session workflow API exposes neither getRunDetail() nor getRun().");
  }

  async function getRunProgress(runId, opts = {}) {
    const id = typeof runId === "string" ? runId.trim() : "";
    if (!id) {
      throw new Error("runId is required.");
    }
    const { wfApi } = requireWorkflowApi();
    const cleanOpts = {};
    if (opts && typeof opts === "object") {
      if (Number.isInteger(opts.beforeSeq) && opts.beforeSeq >= 0) {
        cleanOpts.beforeSeq = opts.beforeSeq;
      }
      if (Number.isInteger(opts.afterSeq) && opts.afterSeq >= 0) {
        cleanOpts.afterSeq = opts.afterSeq;
      }
      if (Number.isInteger(opts.limit) && opts.limit > 0) {
        cleanOpts.limit = opts.limit;
      }
    }
    if (typeof wfApi.getRunProgress === "function") {
      return await wfApi.getRunProgress(id, cleanOpts);
    }
    const detail = await getRunDetail(id);
    return (
      detail?.progress || {
        records: [],
        oldestSeq: null,
        newestSeq: null,
        hasMoreOlder: false,
        hasMoreNewer: false,
        revision: 0,
      }
    );
  }

  async function startWorkflow(name, rawArgs = "", { command } = {}) {
    const workflowName = typeof name === "string" ? name.trim() : "";
    if (!workflowName) {
      throw new Error("Workflow name is required.");
    }
    const { session, wfApi } = requireWorkflowApi();
    const entry = workflowRegistry.get(workflowName);
    const parsedArgs =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? rawArgs
        : parseWorkflowCommandArgs(rawArgs, entry?.definition?.meta?.argsSchema);

    const runOptions = {
      args: parsedArgs,
      notifyOnComplete: true,
      logPhaseNames: true,
    };

    let envelope;
    if (typeof wfApi.start === "function") {
      envelope = await wfApi.start(workflowName, runOptions);
    } else if (typeof wfApi.run === "function") {
      envelope = await wfApi.run(workflowName, runOptions);
    } else {
      throw new Error("Session workflow API exposes neither start() nor run().");
    }

    const runId = envelope?.runId || null;
    const status = envelope?.status || "running";
    if (runId) {
      state.setSelectedRunId(runId);
    }
    state.setActiveView("runs");

    const cmd = command || `/workflows run ${workflowName}`;
    const message = `Started workflow "${workflowName}" (runId: ${runId || "unknown"}, status: ${status}).`;
    state.recordNotice({ command: cmd, message, level: "info" });
    await safeLog(session, message);
    notifyStateChanged();

    return {
      ok: true,
      name: workflowName,
      runId,
      status,
      envelope,
      message,
    };
  }

  async function controlRun({ action, runId, command } = {}) {
    const id = typeof runId === "string" ? runId.trim() : "";
    if (!id) {
      throw new Error("runId is required.");
    }
    const normalizedAction = typeof action === "string" ? action.trim().toLowerCase() : "";

    if (normalizedAction === "inspect") {
      const detail = await getRunDetail(id);
      state.setSelectedRunId(id);
      state.setActiveView("runs");
      const message = formatRunDetail(detail);
      const cmd = command || `/workflows inspect ${id}`;
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(getSession(), message);
      notifyStateChanged();
      return { ok: true, action: "inspect", runId: id, detail, message };
    }

    const { session, wfApi } = requireWorkflowApi();

    if (normalizedAction === "pause") {
      if (typeof wfApi.pause !== "function") {
        throw new Error("Session workflow API does not support pause().");
      }
      const envelope = await wfApi.pause(id);
      const effectiveId = envelope?.runId || id;
      const status = envelope?.status || "paused";
      const cmd = command || `/workflows pause ${effectiveId}`;
      const message = `Paused workflow run ${effectiveId} (status: ${status}).`;
      state.setSelectedRunId(effectiveId);
      state.setActiveView("runs");
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(session, message);
      notifyStateChanged();
      return { ok: true, action: "pause", runId: effectiveId, status, envelope, message };
    }

    if (normalizedAction === "cancel") {
      if (typeof wfApi.cancel !== "function") {
        throw new Error("Session workflow API does not support cancel().");
      }
      const envelope = await wfApi.cancel(id);
      const effectiveId = envelope?.runId || id;
      const status = envelope?.status || "cancelled";
      const cmd = command || `/workflows cancel ${effectiveId}`;
      const message = `Cancelled workflow run ${effectiveId} (status: ${status}).`;
      state.setSelectedRunId(effectiveId);
      state.setActiveView("runs");
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(session, message);
      notifyStateChanged();
      return { ok: true, action: "cancel", runId: effectiveId, status, envelope, message };
    }

    if (normalizedAction === "resume") {
      if (typeof wfApi.resume !== "function") {
        throw new Error("Session workflow API does not support resume().");
      }
      const cmd = command || `/workflows resume ${id}`;
      state.setSelectedRunId(id);
      state.setActiveView("runs");

      let resumePromise;
      try {
        resumePromise = Promise.resolve(
          wfApi.resume(id, {
            notifyOnComplete: true,
            logPhaseNames: true,
          })
        );
      } catch (err) {
        const errMsg = `Failed to resume workflow run ${id}: ${err instanceof Error ? err.message : String(err)}`;
        state.recordNotice({ command: cmd, message: errMsg, level: "error" });
        await safeLog(session, errMsg, { level: "error" });
        notifyStateChanged();
        throw err;
      }

      // Non-blocking: return immediately and track terminal settlement in the background.
      void resumePromise
        .then((envelope) => {
          const effectiveId = envelope?.runId || id;
          const finalStatus = envelope?.status || "completed";
          const level =
            finalStatus === "error" || finalStatus === "halted" ? "warning" : "info";
          const settledMessage = `Resumed workflow run ${effectiveId} settled (status: ${finalStatus}).`;
          state.recordNotice({ command: cmd, message: settledMessage, level });
          notifyStateChanged();
        })
        .catch((err) => {
          const errMsg = `Resume failed for workflow run ${id}: ${err instanceof Error ? err.message : String(err)}`;
          state.recordNotice({ command: cmd, message: errMsg, level: "error" });
          session?.log?.(errMsg, { level: "error" })?.catch?.(() => {});
          notifyStateChanged();
        });

      const message = `Resuming workflow run ${id} in background...`;
      state.recordNotice({ command: cmd, message, level: "info" });
      await safeLog(session, message);
      notifyStateChanged();
      return { ok: true, action: "resume", runId: id, status: "resuming", message };
    }

    throw new Error(`Unsupported workflow control action: ${String(action)}`);
  }

  async function getTrustStatus() {
    const [trusted, inspection] = await Promise.all([
      isProjectTrusted({ cwd, trustFilePath }),
      inspectProjectWorkflows({ cwd, projectDirs }),
    ]);
    const untrustedFiles = trusted ? [] : inspection.files;
    if (discoveryState) {
      discoveryState.projectTrusted = trusted;
      discoveryState.projectKey = inspection.projectKey;
      discoveryState.untrustedProjectWorkflows = untrustedFiles;
    }
    return {
      trusted,
      projectKey: inspection.projectKey,
      untrustedFiles,
      projectFiles: inspection.files,
      warnings: inspection.warnings,
    };
  }

  async function trustCurrentProject({ command } = {}) {
    const session = getSession();
    const res = await trustProject({ cwd, trustFilePath });
    const inspection = await inspectProjectWorkflows({ cwd, projectDirs });
    if (discoveryState) {
      discoveryState.projectTrusted = true;
      discoveryState.projectKey = res.projectKey;
      discoveryState.untrustedProjectWorkflows = [];
    }

    const cmd = command || "/workflows trust";
    const fileNote =
      inspection.files.length > 0
        ? ` (${inspection.files.length} project workflow file(s) detected: ${inspection.files.map((f) => f.fileName).join(", ")})`
        : "";
    const message = `Trusted project workflows for ${res.projectKey}${fileNote}. Run extensions_reload (or restart the session) to load newly trusted project workflows.`;
    state.recordNotice({ command: cmd, message, level: "info" });
    await safeLog(session, message);
    notifyStateChanged();

    return {
      ok: true,
      trusted: true,
      projectKey: res.projectKey,
      trustFilePath: res.trustFilePath,
      detectedFiles: inspection.files,
      message,
    };
  }

  async function untrustCurrentProject({ command } = {}) {
    const session = getSession();
    const res = await untrustProject({ cwd, trustFilePath });
    const inspection = await inspectProjectWorkflows({ cwd, projectDirs });
    if (discoveryState) {
      discoveryState.projectTrusted = false;
      discoveryState.projectKey = res.projectKey;
      discoveryState.untrustedProjectWorkflows = inspection.files;
    }

    const cmd = command || "/workflows untrust";
    const message = `Revoked project workflow trust for ${res.projectKey}. Run extensions_reload (or restart the session) to unload any already-registered project workflows.`;
    state.recordNotice({ command: cmd, message, level: "info" });
    await safeLog(session, message);
    notifyStateChanged();

    return {
      ok: true,
      trusted: false,
      projectKey: res.projectKey,
      trustFilePath: res.trustFilePath,
      untrustedFiles: inspection.files,
      message,
    };
  }

  async function deleteSavedWorkflow(name, scope = "personal", { command } = {}) {
    const session = getSession();
    const result = await deleteWorkflow({
      name,
      scope,
      cwd,
      personalDir,
      projectDir,
    });

    if (!result.deleted) {
      return {
        ...result,
        ok: false,
        message: result.reason || `Workflow "${name}" not found in ${scope} scope.`,
      };
    }

    const existing = workflowRegistry.get(name);
    if (existing && existing.scope === scope) {
      workflowRegistry.delete(name);
    }

    const cmd = command || `/workflows delete ${name}`;
    const message = `Deleted ${scope} workflow "${name}" (${result.filePath}). Run extensions_reload (or restart the session) to refresh registered workflows.`;
    state.recordNotice({ command: cmd, message, level: "info" });
    await safeLog(session, message);
    notifyStateChanged();

    return {
      ...result,
      ok: true,
      message,
    };
  }

  async function buildDashboardState() {
    const snap = state.snapshot();
    const model = await getModelInfo();

    let projectTrust;
    if (discoveryState) {
      projectTrust = {
        trusted: Boolean(discoveryState.projectTrusted),
        projectKey: discoveryState.projectKey || null,
        untrustedFiles: Array.isArray(discoveryState.untrustedProjectWorkflows)
          ? discoveryState.untrustedProjectWorkflows.map((f) => ({ ...f }))
          : [],
      };
    } else {
      const trust = await getTrustStatus();
      projectTrust = {
        trusted: trust.trusted,
        projectKey: trust.projectKey,
        untrustedFiles: trust.untrustedFiles,
      };
    }

    let runs = [];
    let selectedRunDetail = null;
    try {
      runs = await listRuns();
    } catch {
      runs = [];
    }

    if (snap.selectedRunId) {
      try {
        selectedRunDetail = await getRunDetail(snap.selectedRunId);
      } catch {
        selectedRunDetail = null;
      }
    }

    const workflows = Array.from(workflowRegistry.values()).map((entry) => ({
      name: entry.name,
      scope: entry.scope,
      filePath: entry.filePath || null,
      slashCommand: entry.slashCommand || null,
      description: entry.definition?.meta?.description || "",
      phases: Array.isArray(entry.definition?.meta?.phases)
        ? entry.definition.meta.phases.map((p) => ({
            title: p.title,
            ...(p.detail ? { detail: p.detail } : {}),
          }))
        : [],
      argsSchema: entry.definition?.meta?.argsSchema ?? null,
      primaryArg: findPrimaryArg(entry.definition?.meta?.argsSchema),
    }));

    return {
      mode: snap,
      model,
      dynamicWorkflowsAvailable,
      projectTrust,
      workflows,
      runs,
      selectedRunDetail,
      warnings: Array.isArray(discoveryState?.warnings) ? [...discoveryState.warnings] : [],
    };
  }

  return {
    setMode,
    getModelInfo,
    startWorkflow,
    controlRun,
    listRuns,
    getRunDetail,
    getRunProgress,
    getTrustStatus,
    trustCurrentProject,
    untrustCurrentProject,
    deleteSavedWorkflow,
    buildDashboardState,
    parseWorkflowCommandArgs,
    formatRunDetail,
    formatRunSummaryLine,
    formatNanoAiu,
    formatDurationMs,
  };
}
