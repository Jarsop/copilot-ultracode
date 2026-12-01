import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUNDLED_WORKFLOW_DEFINITIONS } from "../extensions/ultracode/lib/bundled-workflows.mjs";
import {
  ULTRACODE_CANVAS_ID,
  ULTRACODE_CANVAS_INSTANCE_ID,
  createUltracodeCanvasController,
} from "../extensions/ultracode/lib/canvas.mjs";
import { startUltracodeExtension } from "../extensions/ultracode/lib/runtime.mjs";
import { createUltracodeState } from "../extensions/ultracode/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MISSING_PERSONAL_DIR = path.join(REPO_ROOT, "test", "__nonexistent_personal_workflows__");

class MockCanvasError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CanvasError";
    this.code = code;
  }
}

function createMockCanvasSdk(extra = {}) {
  return {
    CanvasError: MockCanvasError,
    createCanvas: (options) => {
      const actionHandlers = new Map();
      const wireActions = (options.actions || []).map(({ handler, ...wire }) => {
        actionHandlers.set(wire.name, handler);
        return wire;
      });
      return {
        declaration: {
          id: options.id,
          displayName: options.displayName,
          description: options.description,
          inputSchema: options.inputSchema,
          actions: wireActions,
        },
        open: options.open,
        onClose: options.onClose,
        actionHandlers,
      };
    },
    ...extra,
  };
}

function buildRegistry() {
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
  return map;
}

function createMockSession(overrides = {}) {
  const logs = [];
  const sends = [];
  const setModelCalls = [];
  const workflowCalls = [];
  const canvasOpenCalls = [];
  const eventListeners = new Map();

  const session = {
    logs,
    sends,
    setModelCalls,
    workflowCalls,
    canvasOpenCalls,
    eventListeners,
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
    on: (eventName, listener) => {
      let set = eventListeners.get(eventName);
      if (!set) {
        set = new Set();
        eventListeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    emitEvent: (eventName, payload) => {
      const set = eventListeners.get(eventName);
      if (!set) return;
      for (const listener of set) {
        listener(payload);
      }
    },
    rpc: {
      model: {
        getCurrent: async () => ({ modelId: "claude-sonnet-5", reasoningEffort: "medium" }),
      },
      canvas: {
        open: async (params) => {
          canvasOpenCalls.push(params);
          return { ok: true };
        },
      },
    },
    workflow: {
      start: async (name, options) => {
        workflowCalls.push({ op: "start", name, options });
        return { runId: "run-42", workflowName: name, status: "running" };
      },
      listRuns: async () => {
        workflowCalls.push({ op: "listRuns" });
        return [
          { runId: "run-42", workflowName: "deep-research", status: "running" },
          { runId: "run-7", workflowName: "fix-until-green", status: "paused" },
        ];
      },
      getRunDetail: async (runId) => {
        workflowCalls.push({ op: "getRunDetail", runId });
        return {
          runId,
          workflowName: "deep-research",
          status: "running",
          phases: [{ title: "Decompose", status: "completed" }],
          agents: [{ label: "research:0", status: "running" }],
          progress: { lines: [{ message: "Investigating sources" }] },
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

async function fetchNoKeepAlive(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (!headers.has("connection")) {
    headers.set("connection", "close");
  }
  return fetch(url, { ...init, headers });
}

test("createUltracodeCanvasController returns canvas: null when sdk.createCanvas is unavailable", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession({ rpc: { model: { getCurrent: async () => null } } });
  const controller = createUltracodeCanvasController({
    sdk: { joinSession: async () => session },
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: false,
  });
  t.after(() => controller.closeAll());

  assert.equal(controller.canvas, null);
  assert.equal(await controller.openPanel({ view: "overview" }), false);
});

test("createUltracodeCanvasController builds a valid createCanvas definition with mock SDK", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const controller = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => controller.closeAll());

  assert.ok(controller.canvas);
  assert.equal(controller.canvas.declaration.id, ULTRACODE_CANVAS_ID);
  assert.equal(controller.canvas.declaration.displayName, "Ultracode");
  assert.equal(typeof controller.canvas.open, "function");
  assert.equal(typeof controller.canvas.onClose, "function");
  assert.deepEqual(
    controller.canvas.declaration.actions.map((a) => a.name),
    ["get_state", "set_mode", "refresh"]
  );
});

test("createUltracodeCanvasController validates cleanly against real Copilot SDK createCanvas when present", async (t) => {
  const sdkPath = "/tmp/.mount_GitHubikhaLO/usr/lib/GitHub Copilot/copilot-sdk/extension.js";
  try {
    await access(sdkPath);
  } catch {
    t.skip("Local mounted Copilot SDK not present");
    return;
  }

  const realSdk = await import(pathToFileURL(sdkPath).href);
  assert.equal(typeof realSdk.createCanvas, "function");
  assert.equal(typeof realSdk.CanvasError, "function");

  const state = createUltracodeState();
  const session = createMockSession();
  const controller = createUltracodeCanvasController({
    sdk: realSdk,
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => controller.closeAll());

  assert.ok(controller.canvas);
  assert.equal(controller.canvas.declaration.id, ULTRACODE_CANVAS_ID);
  assert.deepEqual(
    controller.canvas.declaration.actions.map((a) => a.name),
    ["get_state", "set_mode", "refresh"]
  );
  assert.equal(typeof controller.canvas.actionHandlers.get("get_state"), "function");

  await assert.rejects(
    () => controller.canvas.open({}),
    (err) => err instanceof realSdk.CanvasError && err.code === "invalid_instance"
  );
});

test("canvas open() starts loopback server, is idempotent per instanceId, and onClose()/closeAll() shut down cleanly", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const controller = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => controller.closeAll());

  const first = await controller.canvas.open({ instanceId: "panel-1" });
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(first.title, "Ultracode");
  assert.equal(first.status, "OFF");

  const res1 = await fetchNoKeepAlive(first.url);
  assert.equal(res1.status, 200);
  await res1.text();

  // Calling open() again with the same instanceId reuses the same server URL.
  state.setEnabled(true);
  const second = await controller.canvas.open({ instanceId: "panel-1" });
  assert.equal(second.url, first.url);
  assert.equal(second.status, "ON");

  // onClose() shuts down that instance cleanly.
  await controller.canvas.onClose({ instanceId: "panel-1" });
  await assert.rejects(() => fetchNoKeepAlive(first.url));

  // Multiple distinct instances get separate servers and closeAll() shuts them all down.
  const instA = await controller.canvas.open({ instanceId: "panel-a" });
  const instB = await controller.canvas.open({ instanceId: "panel-b" });
  assert.notEqual(instA.url, instB.url);

  await controller.closeAll();
  await assert.rejects(() => fetchNoKeepAlive(instA.url));
  await assert.rejects(() => fetchNoKeepAlive(instB.url));
});

test("loopback HTTP endpoints serve dashboard HTML, state, mode controls, workflow runs, and run controls", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const controller = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => controller.closeAll());

  state.recordNotice({ command: "/ultracode", message: "Initial notice", level: "info" });
  const { url } = await controller.canvas.open({ instanceId: "http-panel" });

  // GET /
  const htmlRes = await fetchNoKeepAlive(url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /--background-color-default/);
  assert.match(html, /--status-bar-color/);
  assert.match(html, /<title>Ultracode<\/title>/);
  assert.match(html, /Dynamic Workflow Runs/);
  assert.match(html, /Registered Workflows/);

  // GET /api/state
  const stateRes = await fetchNoKeepAlive(`${url}api/state`);
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  assert.equal(stateJson.mode.enabled, false);
  assert.equal(stateJson.model, "claude-sonnet-5 (effort: medium)");
  assert.equal(stateJson.dynamicWorkflowsAvailable, true);
  assert.equal(stateJson.workflows.length, 4);
  assert.equal(stateJson.runs.length, 2);
  assert.equal(stateJson.inspectedRun, null);
  assert.equal(stateJson.mode.notices.at(-1).message, "Initial notice");

  // POST /api/mode -> toggle, on, off, xhigh, unknown (400)
  const postJson = async (pathname, body) => {
    const res = await fetchNoKeepAlive(`${url}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const toggleRes = await postJson("api/mode", { action: "toggle" });
  assert.equal(toggleRes.status, 200);
  assert.equal(toggleRes.json.ok, true);
  assert.equal(state.enabled, true);

  const offRes = await postJson("api/mode", { action: "off" });
  assert.equal(offRes.status, 200);
  assert.equal(state.enabled, false);

  const onRes = await postJson("api/mode", { action: "on" });
  assert.equal(onRes.status, 200);
  assert.equal(state.enabled, true);
  assert.equal(session.setModelCalls.length, 0);

  const xhighRes = await postJson("api/mode", { action: "xhigh" });
  assert.equal(xhighRes.status, 200);
  assert.equal(xhighRes.json.effortApplied, true);
  assert.equal(state.reasoningEffortRequested, "xhigh");
  assert.deepEqual(session.setModelCalls, [
    { model: "claude-sonnet-5", options: { reasoningEffort: "xhigh" } },
  ]);

  const badModeRes = await postJson("api/mode", { action: "turbo" });
  assert.equal(badModeRes.status, 400);
  assert.match(badModeRes.json.error, /Unsupported mode action/);

  // POST /api/workflows/run -> registered workflow with parsed args + unknown workflow (400)
  const runRes = await postJson("api/workflows/run", {
    name: "deep-research",
    rawArgs: "Compare QUIC and TCP",
  });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.json.ok, true);
  assert.equal(runRes.json.runId, "run-42");
  assert.equal(state.selectedRunId, "run-42");
  const startCall = session.workflowCalls.find((c) => c.op === "start");
  assert.equal(startCall.name, "deep-research");
  assert.deepEqual(startCall.options.args, { question: "Compare QUIC and TCP" });

  const unknownWfRes = await postJson("api/workflows/run", {
    name: "does-not-exist",
    rawArgs: "",
  });
  assert.equal(unknownWfRes.status, 400);
  assert.match(unknownWfRes.json.error, /Unknown workflow/);

  // POST /api/workflows/control -> inspect, pause, resume, cancel, missing runId (400)
  const inspectRes = await postJson("api/workflows/control", {
    action: "inspect",
    runId: "run-7",
  });
  assert.equal(inspectRes.status, 200);
  assert.equal(state.selectedRunId, "run-7");

  const inspectedStateRes = await fetchNoKeepAlive(`${url}api/state`);
  const inspectedState = await inspectedStateRes.json();
  assert.match(inspectedState.inspectedRun, /Workflow run: run-7/);
  assert.match(inspectedState.inspectedRun, /Phases:/);

  const pauseRes = await postJson("api/workflows/control", {
    action: "pause",
    runId: "run-42",
  });
  assert.equal(pauseRes.status, 200);
  assert.match(pauseRes.json.message, /Paused workflow run run-42/);

  const resumeRes = await postJson("api/workflows/control", {
    action: "resume",
    runId: "run-42",
  });
  assert.equal(resumeRes.status, 200);
  assert.match(resumeRes.json.message, /Resumed workflow run run-42/);

  const cancelRes = await postJson("api/workflows/control", {
    action: "cancel",
    runId: "run-42",
  });
  assert.equal(cancelRes.status, 200);
  assert.match(cancelRes.json.message, /Cancelled workflow run run-42/);

  const missingRunIdRes = await postJson("api/workflows/control", {
    action: "pause",
  });
  assert.equal(missingRunIdRes.status, 400);
  assert.match(missingRunIdRes.json.error, /runId is required/);

  // Unknown route returns 404 JSON
  const notFoundRes = await fetchNoKeepAlive(`${url}does-not-exist`);
  assert.equal(notFoundRes.status, 404);
  assert.deepEqual(await notFoundRes.json(), { error: "Not found" });
});

test("canvas actions (get_state, set_mode, refresh) return raw JSON payloads and open({}) throws CanvasError", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const controller = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    workflowRegistry: buildRegistry(),
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => controller.closeAll());

  // open({}) without instanceId throws CanvasError
  await assert.rejects(
    () => controller.canvas.open({}),
    (err) => err instanceof MockCanvasError && err.code === "invalid_instance"
  );

  // get_state returns raw JSON object matching create-canvas contract
  const getState = controller.canvas.actionHandlers.get("get_state");
  const initialPayload = await getState({});
  assert.equal(typeof initialPayload, "object");
  assert.equal("textResultForLlm" in initialPayload, false);
  assert.equal(initialPayload.mode.enabled, false);
  assert.equal(initialPayload.model, "claude-sonnet-5 (effort: medium)");
  assert.equal(initialPayload.workflows.length, 4);
  assert.equal(initialPayload.runs.length, 2);

  // set_mode enables, applies xhigh, and disables cleanly
  const setMode = controller.canvas.actionHandlers.get("set_mode");
  const onPayload = await setMode({ input: { enabled: true } });
  assert.equal(onPayload.mode.enabled, true);
  assert.equal(onPayload.mode.reasoningEffortRequested, null);

  const xhighPayload = await setMode({ input: { enabled: true, reasoningEffort: "xhigh" } });
  assert.equal(xhighPayload.mode.enabled, true);
  assert.equal(xhighPayload.mode.reasoningEffortRequested, "xhigh");
  assert.equal(session.setModelCalls.length, 1);

  const offPayload = await setMode({ input: { enabled: false } });
  assert.equal(offPayload.mode.enabled, false);

  // refresh sets selectedRunId and returns updated raw payload with inspectedRun
  const refresh = controller.canvas.actionHandlers.get("refresh");
  const refreshedPayload = await refresh({ input: { runId: "run-42" } });
  assert.equal(refreshedPayload.mode.selectedRunId, "run-42");
  assert.match(refreshedPayload.inspectedRun, /Workflow run: run-42/);
});

test("startUltracodeExtension wires slash commands to canvas.open, skips canvas for one-shot tasks, and degrades cleanly without canvas RPC", async (t) => {
  const session = createMockSession();
  let capturedJoinConfig = null;
  const sdk = createMockCanvasSdk({
    defineWorkflow: (def) => ({ __handle: true, meta: def.meta }),
    joinSession: async (config) => {
      capturedJoinConfig = config;
      return session;
    },
  });

  const runtime = await startUltracodeExtension({
    sdk,
    cwd: REPO_ROOT,
    personalDir: MISSING_PERSONAL_DIR,
    projectDirs: [],
  });
  t.after(() => runtime.hooks.onSessionEnd());

  assert.equal(capturedJoinConfig.canvases?.definitions?.length, 1);
  assert.equal(capturedJoinConfig.canvases.definitions[0].declaration.id, ULTRACODE_CANVAS_ID);

  const cmdByName = new Map(runtime.commands.map((c) => [c.name, c]));

  // Bare /ultracode opens the UI without toggling state
  await cmdByName.get("ultracode").handler({ args: "" });
  assert.equal(runtime.state.enabled, false);
  assert.match(runtime.state.snapshot().lastNotice.message, /Ultracode mode is currently OFF/);
  assert.equal(session.canvasOpenCalls.at(-1).canvasId, ULTRACODE_CANVAS_ID);
  assert.equal(session.canvasOpenCalls.at(-1).instanceId, ULTRACODE_CANVAS_INSTANCE_ID);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "overview");

  // /ultracode on enables session mode and opens/focuses the UI
  await cmdByName.get("ultracode").handler({ args: "on" });
  assert.equal(runtime.state.enabled, true);
  assert.match(runtime.state.snapshot().lastNotice.message, /Ultracode mode is now ON/);
  assert.equal(session.canvasOpenCalls.length, 2);

  // /ultracode status
  await cmdByName.get("ultracode").handler({ args: "status" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Ultracode status: ON/);
  assert.equal(session.canvasOpenCalls.length, 3);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "overview");

  // /workflows list
  await cmdByName.get("workflows").handler({ args: "list" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Registered Ultracode workflows/);
  assert.equal(session.canvasOpenCalls.length, 4);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "workflows");

  // /workflows inspect run-42
  await cmdByName.get("workflows").handler({ args: "inspect run-42" });
  assert.equal(runtime.state.selectedRunId, "run-42");
  assert.match(runtime.state.snapshot().lastNotice.message, /Workflow run: run-42/);
  assert.equal(session.canvasOpenCalls.length, 5);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "runs");
  assert.equal(session.canvasOpenCalls.at(-1).input.runId, "run-42");

  // /deep-research <question>
  await cmdByName.get("deep-research").handler({ args: "How does HTTP/3 handle loss recovery?" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Started deep-research/);
  assert.equal(session.canvasOpenCalls.length, 6);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "runs");
  assert.equal(session.canvasOpenCalls.at(-1).input.runId, "run-42");

  // /ultracode <task> dispatches prompt WITHOUT opening canvas
  const openCountBeforeTask = session.canvasOpenCalls.length;
  await cmdByName.get("ultracode").handler({ args: "audit the login flow" });
  assert.equal(session.canvasOpenCalls.length, openCountBeforeTask);
  assert.deepEqual(session.sends, [{ prompt: "audit the login flow" }]);

  // Graceful fallback when session.rpc.canvas is absent or throws (Copilot CLI)
  const cliSessionNoCanvas = createMockSession({
    rpc: { model: { getCurrent: async () => ({ modelId: "gpt-5.4" }) } },
  });
  const cliRuntimeNoCanvas = await startUltracodeExtension({
    sdk: { joinSession: async () => cliSessionNoCanvas },
    cwd: REPO_ROOT,
    personalDir: MISSING_PERSONAL_DIR,
    projectDirs: [],
  });
  t.after(() => cliRuntimeNoCanvas.hooks.onSessionEnd());
  const cliUltracode = cliRuntimeNoCanvas.commands.find((c) => c.name === "ultracode");
  await cliUltracode.handler({ args: "status" });
  assert.match(cliSessionNoCanvas.logs.at(-1).message, /Ultracode status: OFF/);

  const cliSessionThrowingCanvas = createMockSession({
    rpc: {
      model: { getCurrent: async () => ({ modelId: "gpt-5.4" }) },
      canvas: {
        open: async () => {
          throw new Error("Canvas unsupported in headless CLI");
        },
      },
    },
  });
  const cliRuntimeThrowing = await startUltracodeExtension({
    sdk: createMockCanvasSdk({ joinSession: async () => cliSessionThrowingCanvas }),
    cwd: REPO_ROOT,
    personalDir: MISSING_PERSONAL_DIR,
    projectDirs: [],
  });
  t.after(() => cliRuntimeThrowing.hooks.onSessionEnd());
  const throwingUltracode = cliRuntimeThrowing.commands.find((c) => c.name === "ultracode");
  await throwingUltracode.handler({ args: "on" });
  assert.equal(cliRuntimeThrowing.state.enabled, true);
  assert.match(cliSessionThrowingCanvas.logs.at(-1).message, /Ultracode mode is now ON/);
});

test("workflow.run_updated triggers live SSE update on GET /events and hooks.onSessionEnd closes loopback servers", async (t) => {
  const session = createMockSession();
  const sdk = createMockCanvasSdk({
    defineWorkflow: (def) => ({ __handle: true, meta: def.meta }),
    joinSession: async () => session,
  });

  const runtime = await startUltracodeExtension({
    sdk,
    cwd: REPO_ROOT,
    personalDir: MISSING_PERSONAL_DIR,
    projectDirs: [],
  });
  t.after(() => runtime.hooks.onSessionEnd());

  const { url } = await runtime.canvasController.canvas.open({
    instanceId: ULTRACODE_CANVAS_INSTANCE_ID,
  });

  const ac = new AbortController();
  t.after(() => ac.abort());

  const sseRes = await fetch(`${url}events`, { signal: ac.signal });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();

  async function readNextSseEvent() {
    let buffer = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes("\n\n")) {
        return buffer;
      }
    }
    return buffer;
  }

  // Initial state event sent immediately on connect
  const initialEvent = await readNextSseEvent();
  assert.match(initialEvent, /event: state/);

  // Emit workflow.run_updated -> triggers live SSE broadcast
  const nextEventPromise = readNextSseEvent();
  session.emitEvent("workflow.run_updated", { runId: "run-42", status: "completed" });
  const liveEvent = await nextEventPromise;
  assert.match(liveEvent, /event: state/);

  ac.abort();
  await reader.cancel().catch(() => {});

  // hooks.onSessionEnd unsubscribes from workflow.run_updated and closes the loopback server
  assert.equal(session.eventListeners.get("workflow.run_updated")?.size, 1);
  await runtime.hooks.onSessionEnd();
  assert.equal(session.eventListeners.get("workflow.run_updated")?.size, 0);
  await assert.rejects(() => fetchNoKeepAlive(url));
});
