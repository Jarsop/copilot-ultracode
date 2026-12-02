import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUNDLED_WORKFLOW_DEFINITIONS } from "../extensions/ultracode/lib/bundled-workflows.mjs";
import {
  ULTRACODE_CANVAS_ID,
  ULTRACODE_CANVAS_INSTANCE_ID,
  createUltracodeCanvasController,
} from "../extensions/ultracode/lib/canvas.mjs";
import { createUltracodeController } from "../extensions/ultracode/lib/controller.mjs";
import { startUltracodeExtension } from "../extensions/ultracode/lib/runtime.mjs";
import { createUltracodeState } from "../extensions/ultracode/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MISSING_PERSONAL_DIR = path.join(REPO_ROOT, "test", "__nonexistent_personal_workflows__");

let sandboxSeq = 0;
async function makeTestDir(t, prefix) {
  const dir = path.join(
    REPO_ROOT,
    "test",
    `.tmp-${prefix}-${process.pid}-${++sandboxSeq}`
  );
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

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

function buildRegistry(extraEntries = []) {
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
  for (const entry of extraEntries) {
    map.set(entry.name, entry);
  }
  return map;
}

function makeSdkRunDetail(runId, overrides = {}) {
  return {
    runId,
    workflowName: "deep-research",
    status: "running",
    currentPhase: { id: "phase-2", title: "Parallel Research" },
    liveAgentCount: 1,
    totalSpawnedAgentCount: 2,
    canResume: false,
    consumed: {
      activeMs: 12_400,
      subagents: 2,
      nanoAiu: 1_500_000_000,
    },
    phases: [
      { id: "phase-1", ordinal: 0, title: "Decompose", status: "completed", lastEnteredRunAttempt: 1 },
      {
        id: "phase-2",
        ordinal: 1,
        title: "Parallel Research",
        detail: "2 agents assigned",
        status: "active",
        lastEnteredRunAttempt: 1,
      },
    ],
    agents: [
      {
        agentId: "ag-1",
        toolCallId: "tc-1",
        runId,
        phaseId: "phase-2",
        label: "research:0",
        displayName: "Primary Researcher",
        agentType: "research",
        status: "running",
        model: "claude-sonnet-5",
        reasoningEffort: "high",
        activeMs: 8_200,
        consumedNanoAiu: 900_000_000,
        activity: "Comparing RFC 9000 loss recovery sections",
      },
      {
        agentId: "ag-2",
        toolCallId: "tc-2",
        runId,
        phaseId: "phase-1",
        label: "planner:0",
        agentType: "explore",
        status: "completed",
        model: "claude-sonnet-5",
        activeMs: 4_200,
        consumedNanoAiu: 600_000_000,
      },
    ],
    progress: {
      records: [
        {
          seq: 11,
          attempt: 1,
          phaseId: "phase-1",
          recordedAt: "2026-12-02T22:00:00.000Z",
          kind: "phase",
          text: "Decomposed topic into 2 research tracks",
        },
        {
          seq: 12,
          attempt: 1,
          phaseId: "phase-2",
          recordedAt: "2026-12-02T22:00:05.000Z",
          kind: "log",
          text: "Investigating sources",
        },
      ],
      oldestSeq: 11,
      newestSeq: 12,
      hasMoreOlder: true,
      hasMoreNewer: false,
      revision: 3,
    },
    terminal: null,
    ...overrides,
  };
}

function createMockSession(overrides = {}) {
  const logs = [];
  const sends = [];
  const setModelCalls = [];
  const workflowCalls = [];
  const canvasOpenCalls = [];
  const openInstances = [];
  const eventListeners = new Map();

  const session = {
    logs,
    sends,
    setModelCalls,
    workflowCalls,
    canvasOpenCalls,
    openInstances,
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
        listOpen: async () => openInstances.map((i) => ({ ...i })),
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
          {
            runId: "run-42",
            workflowName: "deep-research",
            status: "running",
            liveAgentCount: 1,
            totalSpawnedAgentCount: 2,
            consumed: { activeMs: 12_400, subagents: 2, nanoAiu: 1_500_000_000 },
          },
          {
            runId: "run-7",
            workflowName: "deep-research",
            status: "paused",
            canResume: true,
            consumed: { activeMs: 4_000, subagents: 1, nanoAiu: 250_000_000 },
          },
        ];
      },
      getRunDetail: async (runId) => {
        workflowCalls.push({ op: "getRunDetail", runId });
        if (runId === "run-err") {
          return makeSdkRunDetail(runId, {
            status: "error",
            canResume: true,
            terminal: {
              reason: "agent_failed",
              failure: { code: "E_TOOL", detail: "Upstream timeout" },
              error: "Subagent research:0 failed after 30s",
            },
          });
        }
        return makeSdkRunDetail(runId);
      },
      getRunProgress: async (runId, opts) => {
        workflowCalls.push({ op: "getRunProgress", runId, opts });
        return {
          records: [
            {
              seq: 9,
              attempt: 1,
              phaseId: "phase-1",
              recordedAt: "2026-12-02T21:59:50.000Z",
              kind: "log",
              text: "Initialized workflow context",
            },
            {
              seq: 10,
              attempt: 1,
              phaseId: "phase-1",
              recordedAt: "2026-12-02T21:59:55.000Z",
              kind: "log",
              text: "Validated arguments",
            },
          ],
          oldestSeq: 9,
          newestSeq: 10,
          hasMoreOlder: false,
          hasMoreNewer: true,
          revision: 3,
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

async function fetchNoKeepAlive(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (!headers.has("connection")) {
    headers.set("connection", "close");
  }
  return fetch(url, { ...init, headers });
}

async function findMountedCopilotSdkPath() {
  try {
    const entries = await readdir("/tmp");
    for (const entry of entries) {
      if (!entry.startsWith(".mount_GitHub")) continue;
      const candidate = path.join(
        "/tmp",
        entry,
        "usr",
        "lib",
        "GitHub Copilot",
        "copilot-sdk",
        "extension.js"
      );
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Try next mount entry.
      }
    }
  } catch {
    // /tmp unreadable or unavailable.
  }
  return null;
}

test("canvas.mjs contains zero console.log calls and canvas-ui/app.js uses zero innerHTML", async () => {
  const [canvasSrc, appJsSrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, "extensions", "ultracode", "lib", "canvas.mjs"), "utf8"),
    readFile(path.join(REPO_ROOT, "extensions", "ultracode", "lib", "canvas-ui", "app.js"), "utf8"),
  ]);
  assert.equal(/\bconsole\.log\s*\(/.test(canvasSrc), false, "canvas.mjs must not call console.log");
  assert.equal(/\.innerHTML\b/.test(appJsSrc), false, "canvas-ui/app.js must never use innerHTML");
});

test("createUltracodeCanvasController returns canvas: null when sdk.createCanvas is unavailable", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession({ rpc: { model: { getCurrent: async () => null } } });
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: false,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: { joinSession: async () => session },
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: false,
  });
  t.after(() => canvasCtrl.closeAll());

  assert.equal(canvasCtrl.canvas, null);
  assert.equal("_escapeHtml" in canvasCtrl, false);
  assert.equal(await canvasCtrl.openPanel({ view: "journal" }), false);
  assert.equal(state.activeView, "journal");
});

test("createUltracodeCanvasController builds a valid v2 createCanvas definition with mock SDK", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  assert.ok(canvasCtrl.canvas);
  assert.equal(canvasCtrl.canvas.declaration.id, ULTRACODE_CANVAS_ID);
  assert.equal(canvasCtrl.canvas.declaration.displayName, "Ultracode");
  assert.deepEqual(
    canvasCtrl.canvas.declaration.inputSchema.properties.view.enum,
    ["runs", "workflows", "journal"]
  );
  assert.equal(typeof canvasCtrl.canvas.open, "function");
  assert.equal(typeof canvasCtrl.canvas.onClose, "function");
  assert.deepEqual(
    canvasCtrl.canvas.declaration.actions.map((a) => a.name),
    ["get_state", "set_mode", "refresh"]
  );
});

test("createUltracodeCanvasController validates cleanly against real Copilot SDK createCanvas when present", async (t) => {
  const sdkPath = await findMountedCopilotSdkPath();
  if (!sdkPath) {
    t.skip("Local mounted Copilot SDK not present");
    return;
  }

  const realSdk = await import(pathToFileURL(sdkPath).href);
  assert.equal(typeof realSdk.createCanvas, "function");
  assert.equal(typeof realSdk.CanvasError, "function");

  const state = createUltracodeState();
  const session = createMockSession();
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: realSdk,
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  assert.ok(canvasCtrl.canvas);
  assert.equal(canvasCtrl.canvas.declaration.id, ULTRACODE_CANVAS_ID);
  assert.deepEqual(
    canvasCtrl.canvas.declaration.actions.map((a) => a.name),
    ["get_state", "set_mode", "refresh"]
  );
  assert.equal(typeof canvasCtrl.canvas.actionHandlers.get("get_state"), "function");

  await assert.rejects(
    () => canvasCtrl.canvas.open({}),
    (err) => err instanceof realSdk.CanvasError && err.code === "invalid_instance"
  );
});

test("canvas open() honors ctx.input (view, runId, message), is idempotent per instanceId, and shuts down cleanly", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  const first = await canvasCtrl.canvas.open({
    instanceId: "panel-1",
    input: { view: "journal", runId: "run-42", message: "Opened from agent" },
  });
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(first.title, "Ultracode");
  assert.equal(first.status, "OFF");
  assert.equal(state.activeView, "journal");
  assert.equal(state.selectedRunId, "run-42");
  assert.equal(state.snapshot().lastNotice?.message, "Opened from agent");

  // Re-opening with identical message does not duplicate notice and reuses URL.
  state.setEnabled(true, { reasoningEffort: "xhigh" });
  const second = await canvasCtrl.canvas.open({
    instanceId: "panel-1",
    input: { view: "runs", message: "Opened from agent" },
  });
  assert.equal(second.url, first.url);
  assert.equal(second.status, "ON · xhigh");
  assert.equal(state.activeView, "runs");
  assert.equal(state.snapshot().notices.length, 1);

  // onClose() shuts down that instance cleanly.
  await canvasCtrl.canvas.onClose({ instanceId: "panel-1" });
  await assert.rejects(() => fetchNoKeepAlive(first.url));

  // Multiple distinct instances get separate servers and closeAll() shuts them all down.
  const instA = await canvasCtrl.canvas.open({ instanceId: "panel-a" });
  const instB = await canvasCtrl.canvas.open({ instanceId: "panel-b" });
  assert.notEqual(instA.url, instB.url);

  await canvasCtrl.closeAll();
  await assert.rejects(() => fetchNoKeepAlive(instA.url));
  await assert.rejects(() => fetchNoKeepAlive(instB.url));
});

test("openPanel() reuses existing instance via session.rpc.canvas.listOpen() and skips canvas.open when focus is false", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  // No open instance yet -> opens ULTRACODE_CANVAS_INSTANCE_ID
  const openedFresh = await canvasCtrl.openPanel({ view: "workflows", focus: false });
  assert.equal(openedFresh, true);
  assert.equal(session.canvasOpenCalls.length, 1);
  assert.equal(session.canvasOpenCalls[0].instanceId, ULTRACODE_CANVAS_INSTANCE_ID);

  // Host reports an already-open instance (e.g. opened from Desktop sidebar)
  session.openInstances.push({
    canvasId: ULTRACODE_CANVAS_ID,
    instanceId: "user-ultracode-ultracode",
  });

  // focus: false -> updates state + SSE only without calling canvas.open again
  const silentUpdate = await canvasCtrl.openPanel({
    view: "journal",
    runId: "run-7",
    focus: false,
  });
  assert.equal(silentUpdate, true);
  assert.equal(session.canvasOpenCalls.length, 1);
  assert.equal(state.activeView, "journal");
  assert.equal(state.selectedRunId, "run-7");

  // focus: true -> reuses existing instanceId instead of creating a duplicate panel
  const focusedReuse = await canvasCtrl.openPanel({
    view: "runs",
    runId: "run-42",
    message: "Focused existing panel",
    focus: true,
  });
  assert.equal(focusedReuse, true);
  assert.equal(session.canvasOpenCalls.length, 2);
  assert.equal(session.canvasOpenCalls[1].instanceId, "user-ultracode-ultracode");
  assert.deepEqual(session.canvasOpenCalls[1].input, {
    view: "runs",
    runId: "run-42",
    message: "Focused existing panel",
  });
});

test("loopback HTTP endpoints serve static assets, v2 state, mode/view controls, non-blocking resume, progress pagination, trust, and delete", async (t) => {
  const sandboxDir = await makeTestDir(t, "canvas-http");
  const personalDir = path.join(sandboxDir, "personal-workflows");
  const projectWorkflowsDir = path.join(sandboxDir, ".copilot", "workflows");
  const trustFilePath = path.join(sandboxDir, "trusted-projects.json");
  await mkdir(personalDir, { recursive: true });
  await mkdir(projectWorkflowsDir, { recursive: true });

  const deletableFile = path.join(personalDir, "custom-check.mjs");
  await writeFile(
    deletableFile,
    `export default { meta: { name: "custom-check", description: "Custom check", phases: [{ title: "Run" }] }, run: async () => ({ ok: true }) };\n`,
    "utf8"
  );
  const projectWfFile = path.join(projectWorkflowsDir, "repo-check.mjs");
  await writeFile(
    projectWfFile,
    `export default { meta: { name: "repo-check", description: "Repo check", phases: [{ title: "Check" }] }, run: async () => ({ ok: true }) };\n`,
    "utf8"
  );

  // Deferred resume promise to verify POST /api/workflows/control resume is non-blocking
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
  const registry = buildRegistry([
    {
      name: "custom-check",
      scope: "personal",
      filePath: deletableFile,
      definition: {
        meta: { name: "custom-check", description: "Custom check", phases: [{ title: "Run" }] },
      },
      slashCommand: "custom-check",
      slashCommandEligible: true,
    },
  ]);

  const discoveryState = {
    personalDir,
    projectDirs: [projectWorkflowsDir],
    projectKey: sandboxDir,
    projectTrusted: false,
    untrustedProjectWorkflows: [
      { scope: "project", dir: projectWorkflowsDir, fileName: "repo-check.mjs", filePath: projectWfFile },
    ],
    overridden: [],
    warnings: [],
  };

  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
    discoveryState,
    cwd: sandboxDir,
    personalDir,
    projectDirs: [projectWorkflowsDir],
    trustFilePath,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  state.recordNotice({ command: "/ultracode", message: "Initial notice", level: "info" });
  const { url } = await canvasCtrl.canvas.open({ instanceId: "http-panel" });

  // 1. Static assets: /, /styles.css, /app.js
  const htmlRes = await fetchNoKeepAlive(url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
  assert.equal(htmlRes.headers.get("cache-control"), "no-store");
  const html = await htmlRes.text();
  assert.match(html, /<title>Ultracode<\/title>/);
  assert.match(html, /data-mode="off"/);
  assert.match(html, /data-mode="on"/);
  assert.match(html, /data-mode="xhigh"/);
  assert.match(html, /data-view="runs"/);
  assert.match(html, /data-view="workflows"/);
  assert.match(html, /data-view="journal"/);

  const cssRes = await fetchNoKeepAlive(`${url}styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") || "", /text\/css/);
  assert.equal(cssRes.headers.get("cache-control"), "no-store");
  const css = await cssRes.text();
  assert.match(css, /--status-bar-color/);
  assert.match(css, /--background-color-default/);
  assert.match(css, /--true-color-blue/);
  assert.match(css, /--true-color-red/);
  assert.match(css, /--color-focus-outline/);

  const jsRes = await fetchNoKeepAlive(`${url}app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") || "", /application\/javascript/);
  assert.equal(jsRes.headers.get("cache-control"), "no-store");
  const js = await jsRes.text();
  assert.match(js, /progress/);
  assert.match(js, /beforeSeq/);
  assert.match(js, /nanoAiu/);

  // 2. GET /api/state
  const stateRes = await fetchNoKeepAlive(`${url}api/state`);
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  assert.equal(stateJson.mode.enabled, false);
  assert.equal(stateJson.model.label, "claude-sonnet-5 (effort: medium)");
  assert.equal(stateJson.dynamicWorkflowsAvailable, true);
  assert.equal(stateJson.projectTrust.trusted, false);
  assert.equal(stateJson.projectTrust.untrustedFiles.length, 1);
  assert.equal(stateJson.workflows.length, 2); // deep-research + custom-check
  assert.equal(stateJson.runs.length, 2);
  assert.equal(stateJson.selectedRunDetail, null);
  assert.equal(stateJson.mode.notices.at(-1).message, "Initial notice");

  const postJson = async (pathname, body) => {
    const res = await fetchNoKeepAlive(`${url}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // 3. POST /api/mode -> rejects "toggle" and unknown, accepts off | on | xhigh
  const toggleRes = await postJson("api/mode", { mode: "toggle" });
  assert.equal(toggleRes.status, 400);
  assert.match(toggleRes.json.error, /Unsupported mode/);

  const legacyToggleRes = await postJson("api/mode", { action: "toggle" });
  assert.equal(legacyToggleRes.status, 400);

  const onRes = await postJson("api/mode", { mode: "on" });
  assert.equal(onRes.status, 200);
  assert.equal(state.enabled, true);
  assert.equal(state.reasoningEffortRequested, null);
  assert.equal(session.setModelCalls.length, 0);

  const xhighRes = await postJson("api/mode", { mode: "xhigh" });
  assert.equal(xhighRes.status, 200);
  assert.equal(xhighRes.json.effortApplied, true);
  assert.equal(state.reasoningEffortRequested, "xhigh");
  assert.deepEqual(session.setModelCalls, [
    { model: "claude-sonnet-5", options: { reasoningEffort: "xhigh" } },
  ]);

  const offRes = await postJson("api/mode", { mode: "off" });
  assert.equal(offRes.status, 200);
  assert.equal(state.enabled, false);

  // 4. POST /api/view -> valid & invalid
  const viewRes = await postJson("api/view", { view: "journal" });
  assert.equal(viewRes.status, 200);
  assert.equal(state.activeView, "journal");

  const badViewRes = await postJson("api/view", { view: "overview" });
  assert.equal(badViewRes.status, 400);

  // 5. POST /api/workflows/run -> deep-research + unknown (400)
  const runRes = await postJson("api/workflows/run", {
    name: "deep-research",
    rawArgs: "Compare QUIC and TCP",
  });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.json.ok, true);
  assert.equal(runRes.json.runId, "run-42");
  assert.equal(state.selectedRunId, "run-42");
  assert.equal(state.activeView, "runs");
  const startCall = session.workflowCalls.find((c) => c.op === "start");
  assert.equal(startCall.name, "deep-research");
  assert.deepEqual(startCall.options.args, { question: "Compare QUIC and TCP" });

  const unknownWfRes = await postJson("api/workflows/run", {
    name: "does-not-exist",
    rawArgs: "",
  });
  assert.equal(unknownWfRes.status, 400);
  assert.match(unknownWfRes.json.error, /Unknown workflow/);

  // 6. POST /api/workflows/control -> inspect (with real WorkflowRunDetail + terminal), pause, non-blocking resume, cancel
  const inspectErrRes = await postJson("api/workflows/control", {
    action: "inspect",
    runId: "run-err",
  });
  assert.equal(inspectErrRes.status, 200);
  assert.equal(state.selectedRunId, "run-err");

  const inspectedState = await (await fetchNoKeepAlive(`${url}api/state`)).json();
  assert.equal(inspectedState.selectedRunDetail.runId, "run-err");
  assert.equal(inspectedState.selectedRunDetail.progress.records[1].text, "Investigating sources");
  assert.equal(inspectedState.selectedRunDetail.consumed.nanoAiu, 1_500_000_000);
  assert.equal(inspectedState.selectedRunDetail.terminal.reason, "agent_failed");
  assert.match(inspectedState.selectedRunDetail.terminal.error, /Subagent research:0 failed/);

  const pauseRes = await postJson("api/workflows/control", {
    action: "pause",
    runId: "run-42",
  });
  assert.equal(pauseRes.status, 200);
  assert.match(pauseRes.json.message, /Paused workflow run run-42/);

  // Non-blocking resume must respond immediately (<200ms) while resumeDeferred is still pending
  const t0 = Date.now();
  const resumeRes = await postJson("api/workflows/control", {
    action: "resume",
    runId: "run-7",
  });
  const elapsedMs = Date.now() - t0;
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.json.status, "resuming");
  assert.match(resumeRes.json.message, /Resuming workflow run run-7 in background/);
  assert.ok(elapsedMs < 200, `Expected non-blocking resume <200ms, got ${elapsedMs}ms`);

  // Settle deferred resume and verify background notice is recorded
  resolveResume({ runId: "run-7", status: "completed" });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(state.snapshot().lastNotice.message, /Resumed workflow run run-7 settled/);

  const cancelRes = await postJson("api/workflows/control", {
    action: "cancel",
    runId: "run-42",
  });
  assert.equal(cancelRes.status, 200);
  assert.match(cancelRes.json.message, /Cancelled workflow run run-42/);

  const missingRunIdRes = await postJson("api/workflows/control", { action: "pause" });
  assert.equal(missingRunIdRes.status, 400);
  assert.match(missingRunIdRes.json.error, /runId is required/);

  // 7. GET /api/runs/:runId/progress -> pagination proxy + validation
  const progRes = await fetchNoKeepAlive(`${url}api/runs/run-42/progress?beforeSeq=11&limit=25`);
  assert.equal(progRes.status, 200);
  const progJson = await progRes.json();
  assert.equal(progJson.records.length, 2);
  assert.equal(progJson.records[0].text, "Initialized workflow context");
  assert.equal(progJson.oldestSeq, 9);
  assert.equal(progJson.hasMoreOlder, false);
  const progCall = session.workflowCalls.find((c) => c.op === "getRunProgress");
  assert.equal(progCall.runId, "run-42");
  assert.deepEqual(progCall.opts, { beforeSeq: 11, limit: 25 });

  const badProgRes = await fetchNoKeepAlive(`${url}api/runs/run-42/progress?beforeSeq=abc`);
  assert.equal(badProgRes.status, 400);

  // 8. POST /api/project/trust -> trust & untrust & validation
  const badTrustRes = await postJson("api/project/trust", { trusted: "yes" });
  assert.equal(badTrustRes.status, 400);

  const trustOnRes = await postJson("api/project/trust", { trusted: true });
  assert.equal(trustOnRes.status, 200);
  assert.equal(trustOnRes.json.trusted, true);
  assert.equal(discoveryState.projectTrusted, true);
  assert.equal(discoveryState.untrustedProjectWorkflows.length, 0);

  const trustOffRes = await postJson("api/project/trust", { trusted: false });
  assert.equal(trustOffRes.status, 200);
  assert.equal(trustOffRes.json.trusted, false);
  assert.equal(discoveryState.projectTrusted, false);
  assert.equal(discoveryState.untrustedProjectWorkflows.length, 1);

  // 9. POST /api/workflows/delete -> rejects bundled, deletes saved workflow, rejects missing
  const delBundledRes = await postJson("api/workflows/delete", {
    name: "deep-research",
    scope: "bundled",
  });
  assert.equal(delBundledRes.status, 400);

  const delOkRes = await postJson("api/workflows/delete", {
    name: "custom-check",
    scope: "personal",
  });
  assert.equal(delOkRes.status, 200);
  assert.equal(delOkRes.json.deleted, true);
  assert.equal(registry.has("custom-check"), false);

  const delMissingRes = await postJson("api/workflows/delete", {
    name: "custom-check",
    scope: "personal",
  });
  assert.equal(delMissingRes.status, 400);

  // 10. Unknown route returns 404 JSON
  const notFoundRes = await fetchNoKeepAlive(`${url}does-not-exist`);
  assert.equal(notFoundRes.status, 404);
  assert.deepEqual(await notFoundRes.json(), { error: "Not found" });
});

test("canvas actions (get_state, set_mode, refresh) return raw JSON payloads and throw CanvasError on invalid input", async (t) => {
  const state = createUltracodeState();
  const session = createMockSession();
  const registry = buildRegistry();
  const controller = createUltracodeController({
    getSession: () => session,
    state,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  const canvasCtrl = createUltracodeCanvasController({
    sdk: createMockCanvasSdk(),
    getSession: () => session,
    state,
    controller,
    workflowRegistry: registry,
    dynamicWorkflowsAvailable: true,
  });
  t.after(() => canvasCtrl.closeAll());

  // open({}) without instanceId throws CanvasError
  await assert.rejects(
    () => canvasCtrl.canvas.open({}),
    (err) => err instanceof MockCanvasError && err.code === "invalid_instance"
  );

  // get_state returns raw JSON object matching create-canvas contract
  const getState = canvasCtrl.canvas.actionHandlers.get("get_state");
  const initialPayload = await getState({});
  assert.equal(typeof initialPayload, "object");
  assert.equal("textResultForLlm" in initialPayload, false);
  assert.equal(initialPayload.mode.enabled, false);
  assert.equal(initialPayload.model.label, "claude-sonnet-5 (effort: medium)");
  assert.equal(initialPayload.workflows.length, 1); // deep-research only in v2
  assert.equal(initialPayload.runs.length, 2);

  // set_mode rejects invalid inputs with CanvasError
  const setMode = canvasCtrl.canvas.actionHandlers.get("set_mode");
  await assert.rejects(
    () => setMode({ input: { enabled: "yes" } }),
    (err) => err instanceof MockCanvasError && err.code === "invalid_input"
  );
  await assert.rejects(
    () => setMode({ input: { enabled: true, reasoningEffort: "ultra" } }),
    (err) => err instanceof MockCanvasError && err.code === "invalid_input"
  );

  const onPayload = await setMode({ input: { enabled: true } });
  assert.equal(onPayload.mode.enabled, true);
  assert.equal(onPayload.mode.reasoningEffortRequested, null);

  const xhighPayload = await setMode({ input: { enabled: true, reasoningEffort: "xhigh" } });
  assert.equal(xhighPayload.mode.enabled, true);
  assert.equal(xhighPayload.mode.reasoningEffortRequested, "xhigh");
  assert.equal(session.setModelCalls.length, 1);

  const offPayload = await setMode({ input: { enabled: false } });
  assert.equal(offPayload.mode.enabled, false);

  // refresh validates view, sets view + selectedRunId, and returns selectedRunDetail
  const refresh = canvasCtrl.canvas.actionHandlers.get("refresh");
  await assert.rejects(
    () => refresh({ input: { view: "overview" } }),
    (err) => err instanceof MockCanvasError && err.code === "invalid_input"
  );

  const refreshedPayload = await refresh({ input: { view: "runs", runId: "run-42" } });
  assert.equal(refreshedPayload.mode.activeView, "runs");
  assert.equal(refreshedPayload.mode.selectedRunId, "run-42");
  assert.equal(refreshedPayload.selectedRunDetail.runId, "run-42");
  assert.equal(refreshedPayload.selectedRunDetail.progress.records[1].text, "Investigating sources");
});

test("startUltracodeExtension wires slash commands to canvas v2 views, reuses open panel, and degrades cleanly without canvas RPC", async (t) => {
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
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "workflows");

  // Simulate Desktop now reporting that panel as open
  session.openInstances.push({
    canvasId: ULTRACODE_CANVAS_ID,
    instanceId: ULTRACODE_CANVAS_INSTANCE_ID,
  });

  // /ultracode on uses focus: false -> updates silently without duplicating canvas.open
  await cmdByName.get("ultracode").handler({ args: "on" });
  assert.equal(runtime.state.enabled, true);
  assert.match(runtime.state.snapshot().lastNotice.message, /Ultracode mode is now ON/);
  assert.equal(session.canvasOpenCalls.length, 1);

  // /ultracode status focuses the existing panel on "journal" view
  await cmdByName.get("ultracode").handler({ args: "status" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Ultracode status: ON/);
  assert.equal(session.canvasOpenCalls.length, 2);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "journal");

  // /workflows list focuses "workflows" view
  await cmdByName.get("workflows").handler({ args: "list" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Registered Ultracode workflows/);
  assert.equal(session.canvasOpenCalls.length, 3);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "workflows");

  // /workflows inspect run-42 focuses "runs" view with runId
  await cmdByName.get("workflows").handler({ args: "inspect run-42" });
  assert.equal(runtime.state.selectedRunId, "run-42");
  assert.match(runtime.state.snapshot().lastNotice.message, /Workflow run: run-42/);
  assert.match(runtime.state.snapshot().lastNotice.message, /Investigating sources/);
  assert.equal(session.canvasOpenCalls.length, 4);
  assert.equal(session.canvasOpenCalls.at(-1).input.view, "runs");
  assert.equal(session.canvasOpenCalls.at(-1).input.runId, "run-42");

  // /deep-research <question>
  await cmdByName.get("deep-research").handler({ args: "How does HTTP/3 handle loss recovery?" });
  assert.match(runtime.state.snapshot().lastNotice.message, /Started workflow "deep-research"/);
  assert.equal(session.canvasOpenCalls.length, 5);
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
        listOpen: async () => {
          throw new Error("listOpen unsupported");
        },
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
