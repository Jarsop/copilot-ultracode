import test from "node:test";
import assert from "node:assert/strict";
import { BUNDLED_WORKFLOW_DEFINITIONS } from "../extensions/ultracode/lib/bundled-workflows.mjs";
import { createUltracodeCommands, parseWorkflowCommandArgs } from "../extensions/ultracode/lib/commands.mjs";
import { createUltracodeState } from "../extensions/ultracode/lib/state.mjs";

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
        return [{ runId: "run-123", workflowName: "deep-research", status: "completed" }];
      },
      getRunDetail: async (runId) => {
        workflowCalls.push({ op: "getRunDetail", runId });
        return {
          runId,
          workflowName: "deep-research",
          status: "completed",
          phases: [{ title: "Decompose", status: "completed" }],
          agents: [{ label: "research:0", status: "completed" }],
          progress: { lines: [{ message: "done" }] },
        };
      },
      pause: async (runId) => {
        workflowCalls.push({ op: "pause", runId });
        return { runId, status: "paused" };
      },
      resume: async (runId, options) => {
        workflowCalls.push({ op: "resume", runId, options });
        return { runId, status: "running" };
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

test("/ultracode opens UI without toggling when bare, and supports on, off, xhigh, status, and one-shot task dispatch", async () => {
  const session = createMockSession();
  const state = createUltracodeState();
  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [] },
  });
  const ultracode = commands.find((c) => c.name === "ultracode");
  assert.ok(ultracode);

  // Bare /ultracode does NOT toggle state; it only displays current state / UI
  await ultracode.handler({ args: "" });
  assert.equal(state.enabled, false);
  assert.equal(session.setModelCalls.length, 0);
  assert.match(session.logs.at(-1).message, /Ultracode mode is currently OFF/);

  // Explicit `on` enables Ultracode and leaves reasoning effort unchanged
  await ultracode.handler({ args: "on" });
  assert.equal(state.enabled, true);
  assert.equal(state.reasoningEffortRequested, null);
  assert.equal(session.setModelCalls.length, 0);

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

  // Status
  await ultracode.handler({ args: "status" });
  assert.match(session.logs.at(-1).message, /Ultracode status: ON/);
  assert.match(session.logs.at(-1).message, /claude-sonnet-5/);

  // Explicit `off`
  await ultracode.handler({ args: "off" });
  assert.equal(state.enabled, false);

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

test("/workflows supports list, runs, inspect, pause, resume, cancel, run, and graceful fallback", async () => {
  const session = createMockSession();
  const state = createUltracodeState();
  const commands = createUltracodeCommands({
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
    savedDiscovery: { warnings: [] },
  });
  const wfCmd = commands.find((c) => c.name === "workflows");

  await wfCmd.handler({ args: "list" });
  assert.match(session.logs.at(-1).message, /deep-research/);
  assert.match(session.logs.at(-1).message, /fix-until-green/);

  await wfCmd.handler({ args: "runs" });
  assert.match(session.logs.at(-1).message, /run-123/);

  await wfCmd.handler({ args: "inspect run-123" });
  assert.match(session.logs.at(-1).message, /Phases:/);

  await wfCmd.handler({ args: "pause run-123" });
  assert.match(session.logs.at(-1).message, /Paused workflow run run-123/);

  await wfCmd.handler({ args: "resume run-123" });
  assert.match(session.logs.at(-1).message, /Resumed workflow run run-123/);

  await wfCmd.handler({ args: "cancel run-123" });
  assert.match(session.logs.at(-1).message, /Cancelled workflow run run-123/);

  await wfCmd.handler({ args: 'run fix-until-green {"command":"npm test"}' });
  const startCall = session.workflowCalls.find((c) => c.op === "start");
  assert.equal(startCall.name, "fix-until-green");
  assert.deepEqual(startCall.options.args, { command: "npm test" });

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
