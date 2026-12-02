import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_WORKFLOW_DEFINITIONS } from "../extensions/ultracode/lib/bundled-workflows.mjs";
import {
  createUltracodeCommands,
  formatRunDetail,
  parseWorkflowCommandArgs,
} from "../extensions/ultracode/lib/commands.mjs";
import {
  createUltracodeController,
  formatDurationMs,
  formatNanoAiu,
} from "../extensions/ultracode/lib/controller.mjs";
import { isProjectTrusted } from "../extensions/ultracode/lib/saved-workflows.mjs";
import { createUltracodeState } from "../extensions/ultracode/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeSdkRunDetail(runId = "run-123", overrides = {}) {
  return {
    runId,
    workflowName: "deep-research",
    description: "Research workflow",
    status: "completed",
    revision: 7,
    createdAt: 1730000000000,
    updatedAt: 1730000012500,
    currentPhase: { id: "phase-3", ordinal: 2, title: "Synthesize" },
    liveAgentCount: 0,
    totalSpawnedAgentCount: 3,
    canResume: false,
    consumed: {
      activeMs: 12_500,
      subagents: 3,
      nanoAiu: 1_250_000_000,
    },
    terminal: {
      reason: "Completed cleanly",
      pauseInfo: null,
    },
    phases: [
      {
        id: "phase-1",
        ordinal: 0,
        title: "Decompose",
        detail: "Break down the question",
        status: "completed",
        lastEnteredRunAttempt: 1,
      },
      {
        id: "phase-2",
        ordinal: 1,
        title: "Research & Verify",
        detail: "Cross-check sources",
        status: "completed",
        lastEnteredRunAttempt: 1,
      },
    ],
    agents: [
      {
        agentId: "agent-1",
        toolCallId: "tc-1",
        runId,
        phaseId: "phase-2",
        label: "research:0",
        displayName: "Research Angle 0",
        agentType: "general-purpose",
        status: "completed",
        activeMs: 4200,
        consumedNanoAiu: 500_000_000,
        activity: "Verified primary sources",
      },
    ],
    progress: {
      records: [
        {
          seq: 1,
          attempt: 1,
          phaseId: "phase-1",
          recordedAt: 1730000001000,
          kind: "phase",
          text: "Entered phase Decompose",
        },
        {
          seq: 2,
          attempt: 1,
          phaseId: "phase-2",
          recordedAt: 1730000012000,
          kind: "log",
          text: "deep-research complete: 4 verified, 1 unverified, 0 refuted.",
        },
      ],
      oldestSeq: 1,
      newestSeq: 2,
      hasMoreOlder: false,
      hasMoreNewer: false,
      revision: 7,
    },
    ...overrides,
  };
}

function createMockSession(overrides = {}) {
  const logs = [];
  const sends = [];
  const setModelCalls = [];
  const workflowCalls = [];

  const session = {
    logs,
    sends,
    setModelCalls,
    workflowCalls,
    log: async (message, options) => {
      logs.push({ message, options });
    },
    send: async (opts) => {
      sends.push(opts);
      return "msg-1";
    },
    setModel: async (model, options) => {
      setModelCalls.push({ model, options });
    },
    rpc: {
      model: {
        getCurrent: async () => ({ modelId: "claude-sonnet-5", reasoningEffort: "medium" }),
      },
    },
    workflow: {
      start: async (name, options) => {
        workflowCalls.push({ op: "start", name, options });
        return { runId: "run-123", workflowName: name, status: "running" };
      },
      listRuns: async (opts) => {
        workflowCalls.push({ op: "listRuns", opts });
        return [
          {
            runId: "run-123",
            workflowName: "deep-research",
            description: "Research workflow",
            status: "completed",
            revision: 7,
            createdAt: 1730000000000,
            consumed: { activeMs: 12_500, subagents: 3, nanoAiu: 1_250_000_000 },
            terminal: { pauseInfo: null },
          },
        ];
      },
      getRunDetail: async (runId) => {
        workflowCalls.push({ op: "getRunDetail", runId });
        return makeSdkRunDetail(runId);
      },
      getRunProgress: async (runId, opts) => {
        workflowCalls.push({ op: "getRunProgress", runId, opts });
        return {
          records: [
            {
              seq: 1,
              attempt: 1,
              phaseId: "phase-1",
              recordedAt: 1730000001000,
              kind: "log",
              text: "Earlier progress record",
            },
          ],
          oldestSeq: 1,
          newestSeq: 1,
          hasMoreOlder: false,
          hasMoreNewer: true,
          revision: 7,
        };
      },
      pause: async (runId) => {
        workflowCalls.push({ op: "pause", runId });
        return { runId, status: "paused" };
      },
      resume: async (runId, options) => {
        workflowCalls.push({ op: "resume", runId, options });
        return { runId, status: "completed" };
      },
      cancel: async (runId) => {
        workflowCalls.push({ op: "cancel", runId });
        return { runId, status: "cancelled" };
      },
    },
    ...overrides,
  };

  return session;
}

function buildRegistry(extraSaved = []) {
  const map = new Map();
  for (const def of BUNDLED_WORKFLOW_DEFINITIONS) {
    map.set(def.meta.name, {
      name: def.meta.name,
      scope: "bundled",
      filePath: null,
      definition: def,
      slashCommand: def.meta.name === "deep-research" ? "deep-research" : null,
      slashCommandEligible: def.meta.name === "deep-research",
    });
  }
  for (const saved of extraSaved) {
    map.set(saved.name, saved);
  }
  return map;
}

test("parseWorkflowCommandArgs handles empty, JSON object, required string mapping, and invalid JSON", () => {
  const schema = {
    type: "object",
    required: ["question"],
    properties: { question: { type: "string" } },
  };
  assert.deepEqual(parseWorkflowCommandArgs("", schema), {});
  assert.deepEqual(parseWorkflowCommandArgs("How does QUIC work?", schema), {
    question: "How does QUIC work?",
  });
  assert.deepEqual(parseWorkflowCommandArgs('{"question":"HTTP/3","maxAngles":3}', schema), {
    question: "HTTP/3",
    maxAngles: 3,
  });
  assert.throws(() => parseWorkflowCommandArgs("{bad json", schema), /Invalid JSON/);
});

test("formatNanoAiu, formatDurationMs, and formatRunDetail match real Copilot SDK WorkflowRunDetail schema", () => {
  assert.equal(formatNanoAiu(1_250_000_000), "1.25 credits");
  assert.equal(formatNanoAiu(0), "0.00 credits");
  assert.equal(formatNanoAiu(null), "0.00 credits");

  assert.equal(formatDurationMs(0), "0ms");
  assert.equal(formatDurationMs(450), "450ms");
  assert.equal(formatDurationMs(12_500), "12.5s");
  assert.equal(formatDurationMs(125_000), "2m 5s");

  const detail = makeSdkRunDetail("run-sdk-1", {
    status: "error",
    terminal: {
      reason: "Subagent timed out",
      failure: { code: "workflow_limit_reached", dimension: "timeoutSeconds" },
      error: "Active execution exceeded ceiling",
      pauseInfo: null,
    },
  });
  const text = formatRunDetail(detail);
  assert.match(text, /Workflow run: run-sdk-1/);
  assert.match(text, /Consumed: 12\.5s, 3 subagents, 1\.25 credits/);
  assert.match(text, /Decompose: completed — Break down the question/);
  assert.match(text, /Research Angle 0: completed \(4\.2s, 0\.50 credits\) — Verified primary sources/);
  assert.match(text, /deep-research complete: 4 verified, 1 unverified, 0 refuted\./);
  assert.match(text, /Reason: Subagent timed out/);
  assert.match(text, /Failure: .*"workflow_limit_reached"/);
  assert.match(text, /Error: Active execution exceeded ceiling/);
});

test("/ultracode opens UI without toggling when bare, and supports on, off, xhigh, status, and one-shot task dispatch", async () => {
  const session = createMockSession();
  const state = createUltracodeState();
  const outputs = [];
  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [], projectTrusted: false, untrustedProjectWorkflows: [] },
    onOutput: async (evt) => outputs.push(evt),
  });
  const ultracode = commands.find((c) => c.name === "ultracode");
  assert.ok(ultracode);

  // Bare /ultracode does NOT toggle state; focuses canvas
  await ultracode.handler({ args: "" });
  assert.equal(state.enabled, false);
  assert.equal(session.setModelCalls.length, 0);
  assert.match(session.logs.at(-1).message, /Ultracode mode is currently OFF/);
  assert.equal(outputs.at(-1).focus, true);

  // Explicit `on` enables Ultracode, leaves reasoning effort unchanged, uses silent focus: false
  await ultracode.handler({ args: "on" });
  assert.equal(state.enabled, true);
  assert.equal(state.reasoningEffortRequested, null);
  assert.equal(session.setModelCalls.length, 0);
  assert.equal(outputs.at(-1).focus, false);

  // Bare /ultracode while ON still leaves state ON
  await ultracode.handler({ args: "" });
  assert.equal(state.enabled, true);
  assert.match(session.logs.at(-1).message, /Ultracode mode is currently ON/);

  // Explicit `xhigh` enables Ultracode AND calls session.setModel with reasoningEffort: "xhigh"
  await ultracode.handler({ args: "xhigh" });
  assert.equal(state.enabled, true);
  assert.equal(state.reasoningEffortRequested, "xhigh");
  assert.deepEqual(session.setModelCalls, [
    { model: "claude-sonnet-5", options: { reasoningEffort: "xhigh" } },
  ]);
  assert.equal(outputs.at(-1).focus, false);

  // Status opens journal view
  await ultracode.handler({ args: "status" });
  assert.match(session.logs.at(-1).message, /Ultracode status: ON/);
  assert.match(session.logs.at(-1).message, /claude-sonnet-5/);
  assert.equal(outputs.at(-1).view, "journal");
  assert.equal(outputs.at(-1).focus, true);

  // Explicit `off`
  await ultracode.handler({ args: "off" });
  assert.equal(state.enabled, false);
  assert.equal(outputs.at(-1).focus, false);

  // One-shot task arms next turn and dispatches via session.send
  await ultracode.handler({ args: "audit the auth layer" });
  assert.equal(state.enabled, false);
  assert.equal(state.consumeNextTurn(), true);
  assert.deepEqual(session.sends, [{ prompt: "audit the auth layer" }]);
});

test("/ultracode xhigh degrades gracefully when setModel fails", async () => {
  const session = createMockSession({
    setModel: async () => {
      throw new Error("xhigh unsupported for current model");
    },
  });
  const state = createUltracodeState();
  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [] },
  });
  const ultracode = commands.find((c) => c.name === "ultracode");

  await ultracode.handler({ args: "xhigh" });
  assert.equal(state.enabled, true);
  assert.equal(session.logs.at(-1).options?.level, "warning");
  assert.match(session.logs.at(-1).message, /could not apply reasoningEffort="xhigh"/);
});

test("/workflows supports list, runs, inspect, pause, non-blocking resume, cancel, run, and graceful fallback", async () => {
  let resolveResume;
  const resumeDeferred = new Promise((resolve) => {
    resolveResume = resolve;
  });

  const session = createMockSession();
  session.workflow.resume = (runId, options) => {
    session.workflowCalls.push({ op: "resume", runId, options });
    return resumeDeferred;
  };

  const state = createUltracodeState();
  let stateChangedCount = 0;
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    discoveryState: { warnings: [], projectTrusted: false, untrustedProjectWorkflows: [] },
    onStateChanged: () => {
      stateChangedCount += 1;
    },
  });

  const outputs = [];
  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    controller,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [], projectTrusted: false, untrustedProjectWorkflows: [] },
    onOutput: async (evt) => outputs.push(evt),
  });
  const wfCmd = commands.find((c) => c.name === "workflows");

  await wfCmd.handler({ args: "list" });
  assert.match(session.logs.at(-1).message, /deep-research/);
  assert.equal(outputs.at(-1).view, "workflows");

  await wfCmd.handler({ args: "runs" });
  assert.match(session.logs.at(-1).message, /run-123/);
  assert.match(session.logs.at(-1).message, /1\.25 credits/);
  assert.equal(outputs.at(-1).view, "runs");

  await wfCmd.handler({ args: "inspect run-123" });
  assert.match(session.logs.at(-1).message, /Phases:/);
  assert.match(session.logs.at(-1).message, /deep-research complete: 4 verified/);
  assert.equal(outputs.at(-1).view, "runs");
  assert.equal(outputs.at(-1).runId, "run-123");

  await wfCmd.handler({ args: "pause run-123" });
  assert.match(session.logs.at(-1).message, /Paused workflow run run-123/);

  // Non-blocking resume: must return immediately even while wfApi.resume() is still pending
  const beforeResumeMs = Date.now();
  await wfCmd.handler({ args: "resume run-123" });
  const elapsedMs = Date.now() - beforeResumeMs;
  assert.ok(elapsedMs < 200, `Expected non-blocking resume to return quickly, took ${elapsedMs}ms`);
  assert.match(session.logs.at(-1).message, /Resuming workflow run run-123 in background/);

  // When the background resume settles later, notice and stateChanged fire
  const countBeforeSettle = stateChangedCount;
  resolveResume({ runId: "run-123", status: "completed" });
  await new Promise((r) => setImmediate(r));
  assert.ok(stateChangedCount > countBeforeSettle, "Expected onStateChanged after resume settles");
  assert.match(state.snapshot().lastNotice.message, /settled \(status: completed\)/);

  await wfCmd.handler({ args: "cancel run-123" });
  assert.match(session.logs.at(-1).message, /Cancelled workflow run run-123/);

  await wfCmd.handler({ args: 'run deep-research {"question":"Compare HTTP/2 and HTTP/3"}' });
  const startCall = session.workflowCalls.find((c) => c.op === "start");
  assert.equal(startCall.name, "deep-research");
  assert.deepEqual(startCall.options.args, { question: "Compare HTTP/2 and HTTP/3" });

  // Progress pagination passthrough
  const page = await controller.getRunProgress("run-123", { beforeSeq: 2, limit: 10 });
  assert.equal(page.records[0].text, "Earlier progress record");
  const progressCall = session.workflowCalls.find((c) => c.op === "getRunProgress");
  assert.deepEqual(progressCall.opts, { beforeSeq: 2, limit: 10 });

  // Older CLI without session.workflow
  const legacySession = createMockSession({ workflow: undefined });
  const legacyCommands = createUltracodeCommands({
    getSession: () => legacySession,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: false,
    savedDiscovery: { warnings: [] },
  });
  const legacyWf = legacyCommands.find((c) => c.name === "workflows");
  await legacyWf.handler({ args: "runs" });
  assert.equal(legacySession.logs.at(-1).options?.level, "warning");
  assert.match(legacySession.logs.at(-1).message, /not available/);
});

test("non-blocking resume records error notice cleanly if background resume rejects", async () => {
  let rejectResume;
  const resumeDeferred = new Promise((_resolve, reject) => {
    rejectResume = reject;
  });

  const session = createMockSession();
  session.workflow.resume = () => resumeDeferred;

  const state = createUltracodeState();
  let stateChangedCount = 0;
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    onStateChanged: () => {
      stateChangedCount += 1;
    },
  });

  const res = await controller.controlRun({ action: "resume", runId: "run-err" });
  assert.equal(res.status, "resuming");

  const countBefore = stateChangedCount;
  rejectResume(new Error("workflow_run_not_resumable"));
  await new Promise((r) => setImmediate(r));
  assert.ok(stateChangedCount > countBefore);
  assert.equal(state.snapshot().lastNotice.level, "error");
  assert.match(state.snapshot().lastNotice.message, /workflow_run_not_resumable/);
});

test("/workflows trust, untrust, and delete manage trust registry and saved workflow files", async () => {
  const tempRoot = await mkdtemp(path.join(REPO_ROOT, ".tmp-commands-test-"));
  try {
    await mkdir(path.join(tempRoot, ".git"), { recursive: true });
    const projectWfDir = path.join(tempRoot, ".copilot", "workflows");
    const personalWfDir = path.join(tempRoot, "personal-workflows");
    const trustFilePath = path.join(tempRoot, "trusted-projects.json");
    await mkdir(projectWfDir, { recursive: true });
    await mkdir(personalWfDir, { recursive: true });

    await writeFile(
      path.join(projectWfDir, "repo-check.mjs"),
      `export const meta = { name: "repo-check", description: "Repo check", phases: [{ title: "Run" }] };
export const run = async () => ({ ok: true });
export default { meta, run };\n`
    );
    await writeFile(
      path.join(personalWfDir, "my-wf.mjs"),
      `export const meta = { name: "my-wf", description: "Personal wf", phases: [{ title: "Run" }] };
export const run = async () => ({ ok: true });
export default { meta, run };\n`
    );

    const session = createMockSession();
    const state = createUltracodeState();
    const savedEntry = {
      name: "my-wf",
      scope: "personal",
      filePath: path.join(personalWfDir, "my-wf.mjs"),
      slashCommand: "my-wf",
      slashCommandEligible: true,
      definition: {
        meta: { name: "my-wf", description: "Personal wf", phases: [{ title: "Run" }] },
        run: async () => ({ ok: true }),
      },
    };
    const registry = buildRegistry([savedEntry]);
    const discoveryState = {
      projectTrusted: false,
      projectKey: tempRoot,
      untrustedProjectWorkflows: [
        {
          name: "repo-check",
          scope: "project",
          fileName: "repo-check.mjs",
          filePath: path.join(projectWfDir, "repo-check.mjs"),
          dir: projectWfDir,
        },
      ],
      warnings: [],
    };

    const controller = createUltracodeController({
      getSession: () => session,
      state,
      workflowRegistry: registry,
      dynamicWorkflowsAvailable: true,
      discoveryState,
      cwd: tempRoot,
      personalDir: personalWfDir,
      trustFilePath,
    });

    const commands = createUltracodeCommands({
      getSession: () => session,
      state,
      controller,
      workflowRegistry: registry,
      dynamicWorkflowsAvailable: true,
      savedDiscovery: discoveryState,
      cwd: tempRoot,
      personalDir: personalWfDir,
      trustFilePath,
    });
    const wfCmd = commands.find((c) => c.name === "workflows");

    // Initially untrusted; /workflows list surfaces untrusted project files
    assert.equal(await isProjectTrusted({ cwd: tempRoot, trustFilePath }), false);
    await wfCmd.handler({ args: "list" });
    assert.match(session.logs.at(-1).message, /Untrusted project workflows \(1\)/);
    assert.match(session.logs.at(-1).message, /repo-check\.mjs/);

    // /workflows trust persists trust & updates discoveryState
    await wfCmd.handler({ args: "trust" });
    assert.equal(await isProjectTrusted({ cwd: tempRoot, trustFilePath }), true);
    assert.equal(discoveryState.projectTrusted, true);
    assert.deepEqual(discoveryState.untrustedProjectWorkflows, []);
    assert.match(session.logs.at(-1).message, /extensions_reload/);

    // buildDashboardState reflects trusted state and structured model/runs/workflows
    const dash = await controller.buildDashboardState();
    assert.equal(dash.projectTrust.trusted, true);
    assert.equal(dash.model.modelId, "claude-sonnet-5");
    assert.equal(dash.workflows.length, 2);

    // /workflows untrust revokes trust & re-populates untrusted files
    await wfCmd.handler({ args: "untrust" });
    assert.equal(await isProjectTrusted({ cwd: tempRoot, trustFilePath }), false);
    assert.equal(discoveryState.projectTrusted, false);
    assert.equal(discoveryState.untrustedProjectWorkflows.length, 1);

    // /workflows delete removes file and registry entry
    await wfCmd.handler({ args: "delete my-wf personal" });
    assert.equal(registry.has("my-wf"), false);
    assert.match(session.logs.at(-1).message, /Deleted personal workflow "my-wf"/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("/deep-research and auto-registered saved workflow slash commands execute cleanly", async () => {
  const session = createMockSession();
  const state = createUltracodeState();
  const savedEntry = {
    name: "release-check",
    scope: "project",
    filePath: "/repo/.copilot/workflows/release-check.mjs",
    slashCommand: null,
    slashCommandEligible: true,
    definition: {
      meta: {
        name: "release-check",
        description: "Verify release",
        phases: [{ title: "Run" }],
        argsSchema: {
          type: "object",
          required: ["version"],
          properties: { version: { type: "string" } },
        },
      },
      run: async () => ({ ok: true }),
    },
  };

  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry([savedEntry]),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [] },
  });

  const deepResearch = commands.find((c) => c.name === "deep-research");
  await deepResearch.handler({ args: "Compare Rust and Go GC tradeoffs" });
  assert.equal(session.workflowCalls[0].name, "deep-research");
  assert.deepEqual(session.workflowCalls[0].options.args, {
    question: "Compare Rust and Go GC tradeoffs",
  });

  const releaseCmd = commands.find((c) => c.name === "release-check");
  assert.ok(releaseCmd, "Expected /release-check auto-registered command");
  await releaseCmd.handler({ args: "2.4.0" });
  assert.equal(session.workflowCalls[1].name, "release-check");
  assert.deepEqual(session.workflowCalls[1].options.args, { version: "2.4.0" });
});
