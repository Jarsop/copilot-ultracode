import { createServer } from "node:http";
import { applyXhighReasoningEffort, parseWorkflowCommandArgs } from "./commands.mjs";

export const ULTRACODE_CANVAS_ID = "ultracode";
export const ULTRACODE_CANVAS_INSTANCE_ID = "ultracode-panel";

const MAX_BODY_BYTES = 64 * 1024;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function renderUltracodeDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Ultracode</title>
<style>
  :root {
    --status-bar-color: var(--background-color-default, #ffffff);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    background: var(--background-color-default, #ffffff);
    color: var(--text-color-default, #1f2328);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: var(--text-body-medium, 14px);
    line-height: var(--leading-body-medium, 20px);
  }
  .stack { display: flex; flex-direction: column; gap: 14px; max-width: 920px; margin: 0 auto; }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border-color-default, #d0d7de);
  }
  .title-row { display: flex; align-items: center; gap: 10px; }
  h1 {
    margin: 0;
    font-size: 18px;
    font-weight: var(--font-weight-semibold, 600);
    line-height: 24px;
  }
  h2 {
    margin: 0 0 8px 0;
    font-size: 13px;
    font-weight: var(--font-weight-semibold, 600);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-color-muted, #656d76);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: var(--font-weight-semibold, 600);
    border: 1px solid var(--border-color-default, #d0d7de);
  }
  .pill.on {
    background: var(--true-color-blue-muted, rgba(9, 105, 218, 0.14));
    color: var(--true-color-blue, #0969da);
    border-color: var(--true-color-blue, #0969da);
  }
  .pill.off {
    color: var(--text-color-muted, #656d76);
  }
  .pill.warn {
    background: var(--true-color-red-muted, rgba(207, 34, 46, 0.12));
    color: var(--true-color-red, #cf222e);
    border-color: var(--true-color-red, #cf222e);
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button {
    appearance: none;
    cursor: pointer;
    border: 1px solid var(--border-color-default, #d0d7de);
    background: transparent;
    color: var(--text-color-default, #1f2328);
    font-family: inherit;
    font-size: 12px;
    font-weight: var(--font-weight-semibold, 600);
    padding: 5px 10px;
    border-radius: 6px;
  }
  button.primary {
    background: var(--true-color-blue, #0969da);
    border-color: var(--true-color-blue, #0969da);
    color: var(--color-white, #ffffff);
  }
  button:focus-visible, input:focus-visible, select:focus-visible {
    outline: 2px solid var(--color-focus-outline, #0969da);
    outline-offset: 1px;
  }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .card {
    border: 1px solid var(--border-color-default, #d0d7de);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .notice {
    border-left: 3px solid var(--true-color-blue, #0969da);
    background: var(--true-color-blue-muted, rgba(9, 105, 218, 0.08));
    padding: 10px 12px;
    border-radius: 6px;
    white-space: pre-wrap;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 12px;
    line-height: 18px;
  }
  .notice.warning, .notice.error {
    border-left-color: var(--true-color-red, #cf222e);
    background: var(--true-color-red-muted, rgba(207, 34, 46, 0.08));
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 8px;
    margin-top: 8px;
  }
  .meta-item {
    border: 1px solid var(--border-color-default, #d0d7de);
    border-radius: 6px;
    padding: 8px 10px;
  }
  .meta-label { font-size: 11px; color: var(--text-color-muted, #656d76); }
  .meta-value {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 12px;
    margin-top: 2px;
    word-break: break-word;
  }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    border: 1px solid var(--border-color-default, #d0d7de);
    border-radius: 6px;
    padding: 10px 12px;
  }
  .row-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .row-title {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-weight: var(--font-weight-semibold, 600);
    font-size: 13px;
  }
  .muted { color: var(--text-color-muted, #656d76); font-size: 12px; }
  .run-form { display: flex; gap: 8px; margin-top: 4px; }
  .run-form input {
    flex: 1;
    min-width: 0;
    padding: 5px 8px;
    border: 1px solid var(--border-color-default, #d0d7de);
    border-radius: 6px;
    background: transparent;
    color: var(--text-color-default, #1f2328);
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 12px;
  }
  pre.detail {
    margin: 6px 0 0 0;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--border-color-default, #d0d7de);
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 12px;
    line-height: 17px;
    white-space: pre-wrap;
    overflow-x: auto;
  }
  details summary { cursor: pointer; font-size: 12px; color: var(--text-color-muted, #656d76); }
</style>
</head>
<body>
<div class="stack">
  <div class="header">
    <div class="title-row">
      <h1>Ultracode</h1>
      <span id="mode-pill" class="pill off">OFF</span>
    </div>
    <div class="actions">
      <button id="btn-toggle" class="primary">Toggle ON/OFF</button>
      <button id="btn-xhigh">Enable xhigh</button>
      <button id="btn-refresh">Refresh</button>
    </div>
  </div>

  <div id="notice-card" class="card" style="display:none;">
    <h2>Latest Command Output</h2>
    <div id="latest-notice" class="notice"></div>
    <details id="history-details" style="margin-top:8px; display:none;">
      <summary id="history-summary">Command history</summary>
      <div id="notice-history" class="list" style="margin-top:8px;"></div>
    </details>
  </div>

  <div class="card">
    <h2>Session Status</h2>
    <div id="meta-grid" class="meta-grid"></div>
  </div>

  <div class="card">
    <h2>Dynamic Workflow Runs</h2>
    <div id="runs-list" class="list"></div>
    <div id="run-detail-wrap" style="display:none; margin-top:10px;">
      <h2>Inspected Run</h2>
      <pre id="run-detail" class="detail"></pre>
    </div>
  </div>

  <div class="card">
    <h2>Registered Workflows</h2>
    <div id="workflows-list" class="list"></div>
  </div>
</div>

<script>
const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data.error) {
    throw new Error(data.error);
  }
  return data;
}

function render(state) {
  const pill = $("mode-pill");
  if (state.mode.enabled) {
    pill.className = "pill on";
    pill.textContent = state.mode.reasoningEffortRequested
      ? "ON · " + state.mode.reasoningEffortRequested
      : "ON";
  } else {
    pill.className = "pill off";
    pill.textContent = "OFF";
  }
  $("btn-toggle").textContent = state.mode.enabled ? "Turn OFF" : "Turn ON";

  const notices = state.mode.notices || [];
  if (notices.length > 0) {
    const latest = notices[notices.length - 1];
    $("notice-card").style.display = "";
    const latestEl = $("latest-notice");
    latestEl.className = "notice " + (latest.level || "info");
    const prefix = latest.command ? "[" + latest.command + "] " : "";
    latestEl.textContent = prefix + latest.message;

    if (notices.length > 1) {
      $("history-details").style.display = "";
      $("history-summary").textContent = "Recent output (" + notices.length + ")";
      $("notice-history").innerHTML = notices
        .slice()
        .reverse()
        .slice(1, 8)
        .map((n) => {
          const p = n.command ? "[" + esc(n.command) + "] " : "";
          return '<div class="notice ' + esc(n.level || "info") + '">' + p + esc(n.message) + "</div>";
        })
        .join("");
    } else {
      $("history-details").style.display = "none";
    }
  } else {
    $("notice-card").style.display = "none";
  }

  const acts = state.mode.activations || {};
  $("meta-grid").innerHTML = [
    ["Scope", "Session-only"],
    ["Active Model", state.model || "unknown"],
    ["Dynamic Workflows", state.dynamicWorkflowsAvailable ? "available" : "fallback"],
    ["Activations", "kw=" + (acts.keyword || 0) + " · sess=" + (acts.session || 0) + " · task=" + (acts.task || 0)],
  ]
    .map(([k, v]) => '<div class="meta-item"><div class="meta-label">' + esc(k) + '</div><div class="meta-value">' + esc(v) + "</div></div>")
    .join("");

  const runs = state.runs || [];
  if (runs.length === 0) {
    $("runs-list").innerHTML = '<div class="muted">No Dynamic Workflow runs recorded in this session yet.</div>';
  } else {
    $("runs-list").innerHTML = runs
      .map((run) => {
        const id = run.runId || run.id || "unknown";
        const name = run.workflowName || run.name || "unknown";
        const status = run.status || "unknown";
        const active = status === "running" || status === "pending";
        const resumable = status === "paused" || status === "halted" || status === "error";
        return (
          '<div class="row">' +
          '<div class="row-top">' +
          '<div><span class="row-title">' + esc(name) + '</span> <span class="muted">' + esc(id) + '</span></div>' +
          '<div class="actions">' +
          '<span class="pill ' + (status === "error" ? "warn" : status === "running" ? "on" : "off") + '">' + esc(status) + '</span>' +
          '<button data-run-action="inspect" data-run-id="' + esc(id) + '">Inspect</button>' +
          (active ? '<button data-run-action="pause" data-run-id="' + esc(id) + '">Pause</button>' : "") +
          (resumable ? '<button data-run-action="resume" data-run-id="' + esc(id) + '">Resume</button>' : "") +
          (active || status === "paused" ? '<button data-run-action="cancel" data-run-id="' + esc(id) + '">Cancel</button>' : "") +
          "</div></div></div>"
        );
      })
      .join("");
  }

  if (state.inspectedRun) {
    $("run-detail-wrap").style.display = "";
    $("run-detail").textContent = state.inspectedRun;
  } else {
    $("run-detail-wrap").style.display = "none";
  }

  const workflows = state.workflows || [];
  $("workflows-list").innerHTML = workflows
    .map((wf) => {
      const cmdBadge = wf.slashCommand ? ' <span class="pill off">/' + esc(wf.slashCommand) + "</span>" : "";
      const placeholder = wf.primaryArg
        ? "Enter " + wf.primaryArg + " or JSON { ... }"
        : "Optional text or JSON { ... }";
      return (
        '<div class="row">' +
        '<div class="row-top">' +
        '<div><span class="row-title">' + esc(wf.name) + '</span> <span class="pill off">' + esc(wf.scope) + "</span>" + cmdBadge + "</div>" +
        "</div>" +
        '<div class="muted">' + esc(wf.description) + "</div>" +
        '<form class="run-form" data-wf-name="' + esc(wf.name) + '">' +
        '<input type="text" placeholder="' + esc(placeholder) + '" />' +
        '<button type="submit">Run</button>' +
        "</form>" +
        "</div>"
      );
    })
    .join("");
}

async function fetchState() {
  const res = await fetch("/api/state", { cache: "no-store" });
  const data = await res.json();
  render(data);
}

$("btn-toggle").addEventListener("click", async () => {
  await postJson("/api/mode", { action: "toggle" });
  await fetchState();
});

$("btn-xhigh").addEventListener("click", async () => {
  await postJson("/api/mode", { action: "xhigh" });
  await fetchState();
});

$("btn-refresh").addEventListener("click", async () => {
  await fetchState();
});

$("runs-list").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-run-action]");
  if (!btn) return;
  await postJson("/api/workflows/control", {
    action: btn.dataset.runAction,
    runId: btn.dataset.runId,
  });
  await fetchState();
});

$("workflows-list").addEventListener("submit", async (ev) => {
  const form = ev.target.closest("form[data-wf-name]");
  if (!form) return;
  ev.preventDefault();
  const input = form.querySelector("input");
  const name = form.dataset.wfName;
  const rawArgs = input ? input.value : "";
  await postJson("/api/workflows/run", { name, rawArgs });
  if (input) input.value = "";
  await fetchState();
});

fetchState().catch(() => {});

if (typeof EventSource === "function") {
  const es = new EventSource("/events");
  es.addEventListener("state", () => {
    fetchState().catch(() => {});
  });
}
</script>
</body>
</html>`;
}

function formatRunDetailText(detail) {
  if (!detail || typeof detail !== "object") {
    return "";
  }
  const lines = [
    `Workflow run: ${detail.runId || detail.id || "unknown"}`,
    `Workflow: ${detail.workflowName || detail.name || "unknown"}`,
    `Status: ${detail.status || "unknown"}`,
  ];
  if (Array.isArray(detail.phases) && detail.phases.length > 0) {
    lines.push("Phases:");
    for (const p of detail.phases) {
      lines.push(`  - ${p.title}: ${p.status || "unknown"}`);
    }
  }
  if (Array.isArray(detail.agents) && detail.agents.length > 0) {
    lines.push(`Agents (${detail.agents.length}):`);
    for (const a of detail.agents.slice(0, 12)) {
      lines.push(`  - ${a.label || a.agentId || "agent"}: ${a.status || "unknown"}`);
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

function findPrimaryArg(argsSchema) {
  const required = Array.isArray(argsSchema?.required) ? argsSchema.required : [];
  const props = argsSchema?.properties && typeof argsSchema.properties === "object"
    ? argsSchema.properties
    : {};
  for (const field of required) {
    if (props[field]?.type === "string") return field;
  }
  for (const [field, schema] of Object.entries(props)) {
    if (schema?.type === "string") return field;
  }
  return null;
}

/**
 * Create the native Copilot Desktop Canvas for Ultracode.
 * Falls back cleanly when `sdk.createCanvas` is absent (older CLI runtimes).
 */
export function createUltracodeCanvasController({
  sdk,
  getSession,
  state,
  workflowRegistry,
  dynamicWorkflowsAvailable,
}) {
  const servers = new Map(); // instanceId -> { server, url, sseClients, keepalive }
  const CanvasErrorCtor = sdk?.CanvasError;

  function makeCanvasError(code, message) {
    if (typeof CanvasErrorCtor === "function") {
      return new CanvasErrorCtor(code, message);
    }
    const err = new Error(message);
    err.code = code;
    return err;
  }

  async function buildStatePayload() {
    const session = getSession();
    const snap = state.snapshot();

    let model = "unknown";
    try {
      const currentModel = await session?.rpc?.model?.getCurrent?.();
      if (currentModel?.modelId) {
        model = currentModel.reasoningEffort
          ? `${currentModel.modelId} (effort: ${currentModel.reasoningEffort})`
          : currentModel.modelId;
      }
    } catch {
      // Optional runtime capability.
    }

    let runs = [];
    let inspectedRun = null;
    const wfApi = session?.workflow;
    if (wfApi && typeof wfApi.listRuns === "function") {
      try {
        const res = await wfApi.listRuns();
        runs = Array.isArray(res) ? res : res?.runs || [];
      } catch {
        runs = [];
      }
      if (snap.selectedRunId) {
        try {
          const detail =
            typeof wfApi.getRunDetail === "function"
              ? await wfApi.getRunDetail(snap.selectedRunId)
              : typeof wfApi.getRun === "function"
                ? await wfApi.getRun(snap.selectedRunId)
                : null;
          if (detail) {
            inspectedRun = formatRunDetailText(detail);
          }
        } catch {
          inspectedRun = null;
        }
      }
    }

    const workflows = Array.from(workflowRegistry.values()).map((entry) => ({
      name: entry.name,
      scope: entry.scope,
      slashCommand: entry.slashCommand || null,
      description: entry.definition?.meta?.description || "",
      primaryArg: findPrimaryArg(entry.definition?.meta?.argsSchema),
    }));

    return {
      mode: snap,
      model,
      dynamicWorkflowsAvailable,
      workflows,
      runs,
      inspectedRun,
    };
  }

  function broadcastUpdate() {
    const payload = `event: state\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const entry of servers.values()) {
      for (const client of entry.sseClients) {
        try {
          client.write(payload);
        } catch {
          entry.sseClients.delete(client);
        }
      }
    }
  }

  const unsubscribeState = state.subscribe(() => {
    broadcastUpdate();
  });

  async function handleModeAction(action) {
    const session = getSession();
    if (action === "toggle") {
      const snap = state.toggle();
      const message = `Ultracode mode is now ${snap.enabled ? "ON" : "OFF"} for this session (effort unchanged).`;
      state.recordNotice({ command: "/ultracode", message, level: "info" });
      session?.log?.(message).catch?.(() => {});
      return { ok: true, message };
    }
    if (action === "on") {
      state.setEnabled(true);
      const message = "Ultracode mode is now ON for this session (session-only; reasoning effort unchanged).";
      state.recordNotice({ command: "/ultracode on", message, level: "info" });
      session?.log?.(message).catch?.(() => {});
      return { ok: true, message };
    }
    if (action === "off") {
      state.setEnabled(false);
      const message = "Ultracode mode is now OFF for this session.";
      state.recordNotice({ command: "/ultracode off", message, level: "info" });
      session?.log?.(message).catch?.(() => {});
      return { ok: true, message };
    }
    if (action === "xhigh") {
      state.setEnabled(true, { reasoningEffort: "xhigh" });
      const res = await applyXhighReasoningEffort(session);
      const level = res.applied ? "info" : "warning";
      const message = res.applied
        ? `Ultracode mode is now ON with reasoningEffort="xhigh" on model ${res.modelId} (session-only).`
        : `Ultracode mode is now ON (session-only), but could not apply reasoningEffort="xhigh": ${res.reason}`;
      state.recordNotice({ command: "/ultracode xhigh", message, level });
      session?.log?.(message, { level }).catch?.(() => {});
      return { ok: true, message, effortApplied: res.applied };
    }
    throw new Error(`Unsupported mode action: ${String(action)}`);
  }

  async function handleRunWorkflow({ name, rawArgs = "" }) {
    const session = getSession();
    const entry = workflowRegistry.get(name);
    if (!entry) {
      throw new Error(`Unknown workflow "${name}".`);
    }
    const wfApi = session?.workflow;
    if (!wfApi) {
      throw new Error("Dynamic Workflows (`session.workflow`) are unavailable in this runtime.");
    }
    const parsedArgs = parseWorkflowCommandArgs(rawArgs, entry.definition?.meta?.argsSchema);
    const runOpts = { args: parsedArgs, notifyOnComplete: true, logPhaseNames: true };
    const envelope =
      typeof wfApi.start === "function"
        ? await wfApi.start(name, runOpts)
        : await wfApi.run(name, runOpts);
    const runId = envelope?.runId || null;
    if (runId) {
      state.setSelectedRunId(runId);
    }
    const message = `Started workflow "${name}" (runId: ${runId || "unknown"}, status: ${envelope?.status || "running"}).`;
    state.recordNotice({ command: `/workflows run ${name}`, message, level: "info" });
    session?.log?.(message).catch?.(() => {});
    return { ok: true, runId, status: envelope?.status || "running", message };
  }

  async function handleRunControl({ action, runId }) {
    const session = getSession();
    if (!runId) {
      throw new Error("runId is required.");
    }
    if (action === "inspect") {
      state.setSelectedRunId(runId);
      return { ok: true, runId };
    }
    const wfApi = session?.workflow;
    if (!wfApi) {
      throw new Error("Dynamic Workflows (`session.workflow`) are unavailable in this runtime.");
    }
    if (action === "pause" && typeof wfApi.pause === "function") {
      const env = await wfApi.pause(runId);
      const message = `Paused workflow run ${env?.runId || runId} (status: ${env?.status || "paused"}).`;
      state.recordNotice({ command: `/workflows pause ${runId}`, message, level: "info" });
      return { ok: true, message };
    }
    if (action === "resume" && typeof wfApi.resume === "function") {
      const env = await wfApi.resume(runId, { notifyOnComplete: true, logPhaseNames: true });
      const message = `Resumed workflow run ${env?.runId || runId} (status: ${env?.status || "running"}).`;
      state.recordNotice({ command: `/workflows resume ${runId}`, message, level: "info" });
      return { ok: true, message };
    }
    if (action === "cancel" && typeof wfApi.cancel === "function") {
      const env = await wfApi.cancel(runId);
      const message = `Cancelled workflow run ${env?.runId || runId} (status: ${env?.status || "cancelled"}).`;
      state.recordNotice({ command: `/workflows cancel ${runId}`, message, level: "info" });
      return { ok: true, message };
    }
    throw new Error(`Unsupported workflow control action: ${String(action)}`);
  }

  async function startServer(instanceId) {
    const sseClients = new Set();
    const server = createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

        if (req.method === "GET" && reqUrl.pathname === "/") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(renderUltracodeDashboardHtml());
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/state") {
          const payload = await buildStatePayload();
          sendJson(res, 200, payload);
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(`event: state\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on("close", () => {
            sseClients.delete(res);
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/mode") {
          const body = await readJsonBody(req);
          const result = await handleModeAction(body.action);
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/workflows/run") {
          const body = await readJsonBody(req);
          const result = await handleRunWorkflow(body);
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/workflows/control") {
          const body = await readJsonBody(req);
          const result = await handleRunControl(body);
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        state.recordNotice({ command: "canvas", message, level: "error" });
        sendJson(res, 400, { error: message });
      }
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const keepalive = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(": keepalive\n\n");
        } catch {
          sseClients.delete(client);
        }
      }
    }, 15_000);
    if (typeof keepalive.unref === "function") {
      keepalive.unref();
    }

    return {
      instanceId,
      server,
      url: `http://127.0.0.1:${port}/`,
      sseClients,
      keepalive,
    };
  }

  async function closeInstance(instanceId) {
    const entry = servers.get(instanceId);
    if (!entry) return;
    servers.delete(instanceId);
    clearInterval(entry.keepalive);
    for (const client of entry.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed clients.
      }
    }
    entry.sseClients.clear();
    await new Promise((resolve) => entry.server.close(() => resolve()));
  }

  async function closeAll() {
    unsubscribeState();
    const ids = Array.from(servers.keys());
    await Promise.all(ids.map((id) => closeInstance(id)));
  }

  async function openPanel(input = {}) {
    const session = getSession();
    if (!session?.rpc?.canvas?.open) {
      return false;
    }
    try {
      const sanitizedInput = {};
      if (input.view === "overview" || input.view === "workflows" || input.view === "runs") {
        sanitizedInput.view = input.view;
      }
      if (typeof input.runId === "string" && input.runId.trim()) {
        sanitizedInput.runId = input.runId.trim();
      }
      if (typeof input.message === "string" && input.message.trim()) {
        sanitizedInput.message = input.message.trim();
      }
      await session.rpc.canvas.open({
        canvasId: ULTRACODE_CANVAS_ID,
        instanceId: ULTRACODE_CANVAS_INSTANCE_ID,
        input: Object.keys(sanitizedInput).length > 0 ? sanitizedInput : undefined,
      });
      return true;
    } catch {
      // CLI or hosts without canvas support fail cleanly here.
      return false;
    }
  }

  const canvas =
    typeof sdk?.createCanvas === "function"
      ? sdk.createCanvas({
          id: ULTRACODE_CANVAS_ID,
          displayName: "Ultracode",
          description:
            "Interactive Ultracode dashboard showing session mode, slash-command output, registered workflows, and live Dynamic Workflow runs.",
          inputSchema: {
            type: "object",
            properties: {
              view: { type: "string", enum: ["overview", "workflows", "runs"] },
              runId: { type: "string" },
              message: { type: "string" },
            },
            additionalProperties: false,
          },
          actions: [
            {
              name: "get_state",
              description: "Return the current Ultracode mode, recent command output, workflows, and runs.",
              handler: async () => buildStatePayload(),
            },
            {
              name: "set_mode",
              description: "Enable or disable Ultracode mode for this session (optionally with xhigh effort).",
              inputSchema: {
                type: "object",
                required: ["enabled"],
                properties: {
                  enabled: { type: "boolean" },
                  reasoningEffort: { type: ["string", "null"], enum: ["xhigh", null] },
                },
                additionalProperties: false,
              },
              handler: async (ctx) => {
                const enabled = Boolean(ctx?.input?.enabled);
                const effort = ctx?.input?.reasoningEffort ?? null;
                if (!enabled) {
                  await handleModeAction("off");
                } else if (effort === "xhigh") {
                  await handleModeAction("xhigh");
                } else {
                  await handleModeAction("on");
                }
                return buildStatePayload();
              },
            },
            {
              name: "refresh",
              description: "Refresh live runs and push an update to open Ultracode canvas panels.",
              handler: async (ctx) => {
                if (typeof ctx?.input?.runId === "string" && ctx.input.runId.trim()) {
                  state.setSelectedRunId(ctx.input.runId);
                }
                broadcastUpdate();
                return buildStatePayload();
              },
            },
          ],
          open: async (ctx) => {
            if (!ctx?.instanceId) {
              throw makeCanvasError("invalid_instance", "instanceId is required.");
            }
            if (typeof ctx.input?.runId === "string" && ctx.input.runId.trim()) {
              state.setSelectedRunId(ctx.input.runId);
            }
            let entry = servers.get(ctx.instanceId);
            if (!entry) {
              entry = await startServer(ctx.instanceId);
              servers.set(ctx.instanceId, entry);
            } else {
              broadcastUpdate();
            }
            return {
              url: entry.url,
              title: "Ultracode",
              status: state.enabled ? "ON" : "OFF",
            };
          },
          onClose: async (ctx) => {
            if (ctx?.instanceId) {
              await closeInstance(ctx.instanceId);
            }
          },
        })
      : null;

  return {
    canvas,
    openPanel,
    broadcastUpdate,
    buildStatePayload,
    closeInstance,
    closeAll,
    _escapeHtml: escapeHtml,
  };
}
