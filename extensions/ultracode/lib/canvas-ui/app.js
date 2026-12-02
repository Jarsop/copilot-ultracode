(() => {
  "use strict";

  const NANO_AIU_PER_CREDIT = 1_000_000_000;
  const VALID_VIEWS = new Set(["runs", "workflows", "journal"]);

  const $ = (id) => document.getElementById(id);

  // Persistent client UI state preserved across live SSE refreshes.
  const uiState = {
    activeView: "workflows",
    lastServerActiveView: null,
    pendingViewSync: null,
    agentFilter: "all",
    draftArgsByWorkflow: new Map(),
    pendingRunConfirm: null, // { name, rawArgs, parsedArgs }
    pendingDeleteConfirm: null, // { name, scope }
    inlineErrorByWorkflow: new Map(),
    workflowsSignature: null,
    trustSignature: null,
    warningsSignature: null,
    extraProgressByRunId: new Map(), // runId -> { olderRecords: [], oldestSeq: number|null, hasMoreOlder: boolean }
    loadingOlderForRunId: null,
    latestState: null,
    busy: false,
    fetchSeq: 0,
    refreshTimer: null,
    toastTimer: null,
  };

  /**
   * XSS-safe DOM builder: never assigns innerHTML; all strings flow through textContent/attributes.
   */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, val] of Object.entries(props)) {
        if (val === undefined || val === null || val === false) continue;
        if (key === "className") {
          node.className = String(val);
        } else if (key === "textContent") {
          node.textContent = String(val);
        } else if (key === "dataset" && typeof val === "object") {
          for (const [dk, dv] of Object.entries(val)) {
            if (dv !== undefined && dv !== null) {
              node.dataset[dk] = String(dv);
            }
          }
        } else if (key.startsWith("on") && typeof val === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === "disabled" || key === "checked" || key === "hidden") {
          node[key] = Boolean(val);
        } else if (key === "value") {
          node.value = String(val);
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    for (const child of children) {
      appendChildSafe(node, child);
    }
    return node;
  }

  function appendChildSafe(parent, child) {
    if (child === undefined || child === null || child === false) return;
    if (Array.isArray(child)) {
      for (const nested of child) {
        appendChildSafe(parent, nested);
      }
      return;
    }
    if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }

  function formatDurationMs(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "0ms";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const totalSec = Math.round(ms / 1000);
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    return hours > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
  }

  function formatNanoAiu(nanoAiu) {
    if (typeof nanoAiu !== "number" || !Number.isFinite(nanoAiu) || nanoAiu <= 0) {
      return "0.00 credits";
    }
    return `${(nanoAiu / NANO_AIU_PER_CREDIT).toFixed(2)} credits`;
  }

  function formatShortTime(iso) {
    if (typeof iso !== "string" || !iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function statusPillClass(status) {
    const s = String(status || "").toLowerCase();
    if (s === "running" || s === "active" || s === "pending" || s === "resuming") {
      return "pill pill-active";
    }
    if (s === "error" || s === "failed" || s === "halted" || s === "timed_out") {
      return "pill pill-danger";
    }
    if (s === "completed" || s === "done" || s === "succeeded") {
      return "pill pill-done";
    }
    return "pill";
  }

  function classifyAgentStatus(status) {
    const s = String(status || "").toLowerCase();
    if (s === "running" || s === "pending" || s === "queued" || s === "active") {
      return "running";
    }
    if (s === "completed" || s === "done" || s === "succeeded") {
      return "completed";
    }
    if (s === "failed" || s === "error" || s === "cancelled" || s === "timed_out") {
      return "failed";
    }
    return "other";
  }

  function parseWorkflowArgsPreview(rawArgs, argsSchema) {
    const trimmed = typeof rawArgs === "string" ? rawArgs.trim() : "";
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`);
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
      if (isStringSchema(props[field])) return { [field]: trimmed };
    }
    for (const [field, schema] of Object.entries(props)) {
      if (isStringSchema(schema)) return { [field]: trimmed };
    }
    return { input: trimmed };
  }

  function showToast(message, { isError = false, autoHideMs = 0 } = {}) {
    const bar = $("toast-bar");
    const msg = $("toast-message");
    if (!bar || !msg) return;
    if (uiState.toastTimer) {
      clearTimeout(uiState.toastTimer);
      uiState.toastTimer = null;
    }
    msg.textContent = String(message || "");
    bar.className = isError ? "toast toast-error" : "toast";
    bar.hidden = !message;
    if (autoHideMs > 0 && message) {
      uiState.toastTimer = setTimeout(() => {
        bar.hidden = true;
        uiState.toastTimer = null;
      }, autoHideMs);
    }
  }

  function hideToast() {
    const bar = $("toast-bar");
    if (uiState.toastTimer) {
      clearTimeout(uiState.toastTimer);
      uiState.toastTimer = null;
    }
    if (bar) bar.hidden = true;
  }

  async function requestJson(url, init = {}) {
    const res = await fetch(url, { cache: "no-store", ...init });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (${res.status})`);
    }
    return data;
  }

  async function postJson(url, body) {
    return requestJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }

  function getActiveModeKey(modeSnap) {
    if (!modeSnap?.enabled) return "off";
    return modeSnap.reasoningEffortRequested === "xhigh" ? "xhigh" : "on";
  }

  function renderHeader(state) {
    const activeMode = getActiveModeKey(state.mode);
    const control = $("mode-control");
    if (control) {
      for (const btn of control.querySelectorAll("button[data-mode]")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.mode === activeMode));
      }
    }

    const modelBadge = $("model-badge");
    if (modelBadge) {
      const label =
        typeof state.model === "string"
          ? state.model
          : state.model?.label || state.model?.modelId || "unknown";
      modelBadge.textContent = label;
      modelBadge.title = `Active model: ${label}`;
    }

    const runtimeBadge = $("runtime-badge");
    if (runtimeBadge) {
      runtimeBadge.hidden = Boolean(state.dynamicWorkflowsAvailable);
      if (!state.dynamicWorkflowsAvailable) {
        runtimeBadge.textContent = "fallback mode";
      }
    }
  }

  function renderTabs(state) {
    const serverView = VALID_VIEWS.has(state.mode?.activeView) ? state.mode.activeView : null;
    if (
      serverView &&
      uiState.pendingViewSync === null &&
      serverView !== uiState.lastServerActiveView
    ) {
      uiState.activeView = serverView;
      uiState.lastServerActiveView = serverView;
    }

    const runsCount = Array.isArray(state.runs) ? state.runs.length : 0;
    const wfCount = Array.isArray(state.workflows) ? state.workflows.length : 0;
    const noticeCount = Array.isArray(state.mode?.notices) ? state.mode.notices.length : 0;

    const cRuns = $("count-runs");
    const cWf = $("count-workflows");
    const cJournal = $("count-journal");
    if (cRuns) cRuns.textContent = String(runsCount);
    if (cWf) cWf.textContent = String(wfCount);
    if (cJournal) cJournal.textContent = String(noticeCount);

    for (const view of VALID_VIEWS) {
      const tabBtn = $(`tab-${view}`);
      const panel = $(`panel-${view}`);
      const isActive = uiState.activeView === view;
      if (tabBtn) tabBtn.setAttribute("aria-selected", String(isActive));
      if (panel) panel.hidden = !isActive;
    }
  }

  function renderRunsTab(state) {
    const runsList = $("runs-list");
    const detailSection = $("run-detail-section");
    if (!runsList || !detailSection) return;

    const runs = Array.isArray(state.runs) ? state.runs : [];
    const selectedRunId = state.mode?.selectedRunId || null;

    if (runs.length === 0) {
      runsList.replaceChildren(
        el("div", {
          className: "empty-state",
          textContent: "No Dynamic Workflow runs recorded in this session yet.",
        })
      );
    } else {
      const fragment = document.createDocumentFragment();
      for (const run of runs) {
        const id = run.runId || run.id || "unknown";
        const name = run.workflowName || run.name || "unknown";
        const status = run.status || "unknown";
        const active = status === "running" || status === "pending";
        const resumable =
          run.canResume === true || status === "paused" || status === "halted" || status === "error";
        const cancellable = active || status === "paused";

        const metricNodes = [];
        if (typeof run.consumed?.activeMs === "number") {
          metricNodes.push(el("span", { textContent: `time: ${formatDurationMs(run.consumed.activeMs)}` }));
        }
        if (
          typeof run.liveAgentCount === "number" ||
          typeof run.totalSpawnedAgentCount === "number"
        ) {
          const live = typeof run.liveAgentCount === "number" ? run.liveAgentCount : 0;
          const total =
            typeof run.totalSpawnedAgentCount === "number"
              ? run.totalSpawnedAgentCount
              : typeof run.consumed?.subagents === "number"
                ? run.consumed.subagents
                : live;
          metricNodes.push(el("span", { textContent: `agents: ${live}/${total}` }));
        } else if (typeof run.consumed?.subagents === "number") {
          metricNodes.push(el("span", { textContent: `agents: ${run.consumed.subagents}` }));
        }
        if (typeof run.consumed?.nanoAiu === "number") {
          metricNodes.push(el("span", { textContent: `cost: ${formatNanoAiu(run.consumed.nanoAiu)}` }));
        }

        const actions = [
          el("span", { className: statusPillClass(status), textContent: status }),
        ];
        if (active) {
          actions.push(
            el("button", {
              type: "button",
              className: "btn btn-sm",
              dataset: { runAction: "pause", runId: id },
              textContent: "Pause",
            })
          );
        }
        if (resumable) {
          actions.push(
            el("button", {
              type: "button",
              className: "btn btn-sm btn-primary",
              dataset: { runAction: "resume", runId: id },
              textContent: "Resume",
            })
          );
        }
        if (cancellable) {
          actions.push(
            el("button", {
              type: "button",
              className: "btn btn-sm btn-danger",
              dataset: { runAction: "cancel", runId: id },
              textContent: "Cancel",
            })
          );
        }

        const row = el(
          "div",
          {
            className: id === selectedRunId ? "run-row selected" : "run-row",
            dataset: { selectRunId: id },
          },
          el(
            "div",
            { className: "row-top" },
            el(
              "div",
              { className: "row-title-group" },
              el("span", { className: "row-title", textContent: name }),
              el("span", { className: "muted mono", textContent: id })
            ),
            el("div", { className: "row-actions" }, actions)
          ),
          metricNodes.length > 0 ? el("div", { className: "run-metrics" }, metricNodes) : null
        );
        fragment.appendChild(row);
      }
      runsList.replaceChildren(fragment);
    }

    renderRunDetail(state.selectedRunDetail, detailSection);
  }

  function mergeProgressRecords(runId, liveProgress) {
    const liveRecords = Array.isArray(liveProgress?.records)
      ? liveProgress.records
      : Array.isArray(liveProgress?.lines)
        ? liveProgress.lines
        : [];
    const extra = uiState.extraProgressByRunId.get(runId);
    const seenSeq = new Set();
    const merged = [];

    const pushRecord = (rec) => {
      if (rec && typeof rec === "object" && Number.isInteger(rec.seq)) {
        if (seenSeq.has(rec.seq)) return;
        seenSeq.add(rec.seq);
      }
      merged.push(rec);
    };

    if (extra?.olderRecords?.length) {
      for (const rec of extra.olderRecords) pushRecord(rec);
    }
    for (const rec of liveRecords) pushRecord(rec);

    merged.sort((a, b) => {
      const sa = Number.isInteger(a?.seq) ? a.seq : 0;
      const sb = Number.isInteger(b?.seq) ? b.seq : 0;
      return sa - sb;
    });

    const oldestSeq =
      extra && extra.oldestSeq !== undefined
        ? extra.oldestSeq
        : Number.isInteger(liveProgress?.oldestSeq)
          ? liveProgress.oldestSeq
          : merged.length > 0 && Number.isInteger(merged[0]?.seq)
            ? merged[0].seq
            : null;

    const hasMoreOlder =
      extra && typeof extra.hasMoreOlder === "boolean"
        ? extra.hasMoreOlder
        : Boolean(liveProgress?.hasMoreOlder);

    return { records: merged, oldestSeq, hasMoreOlder };
  }

  function renderRunDetail(detail, container) {
    if (!detail || typeof detail !== "object") {
      container.hidden = true;
      container.replaceChildren();
      return;
    }

    const existingLog = container.querySelector(".progress-log");
    const prevScrollTop = existingLog ? existingLog.scrollTop : null;
    const prevRunId = container.dataset.runId || null;

    const runId = detail.runId || detail.id || "unknown";
    const wfName = detail.workflowName || detail.name || "unknown";
    const status = detail.status || "unknown";
    container.dataset.runId = runId;
    container.hidden = false;

    const active = status === "running" || status === "pending";
    const resumable =
      detail.canResume === true || status === "paused" || status === "halted" || status === "error";
    const cancellable = active || status === "paused";

    const headerActions = [
      el("span", { className: statusPillClass(status), textContent: status }),
    ];
    if (active) {
      headerActions.push(
        el("button", {
          type: "button",
          className: "btn btn-sm",
          dataset: { runAction: "pause", runId },
          textContent: "Pause",
        })
      );
    }
    if (resumable) {
      headerActions.push(
        el("button", {
          type: "button",
          className: "btn btn-sm btn-primary",
          dataset: { runAction: "resume", runId },
          textContent: "Resume",
        })
      );
    }
    if (cancellable) {
      headerActions.push(
        el("button", {
          type: "button",
          className: "btn btn-sm btn-danger",
          dataset: { runAction: "cancel", runId },
          textContent: "Cancel",
        })
      );
    }

    const headerNode = el(
      "div",
      { className: "detail-header" },
      el(
        "div",
        { className: "row-title-group" },
        el("span", { className: "row-title", textContent: wfName }),
        el("span", { className: "muted mono", textContent: runId }),
        detail.currentPhase?.title
          ? el("span", { className: "pill pill-active", textContent: detail.currentPhase.title })
          : null
      ),
      el("div", { className: "row-actions" }, headerActions)
    );

    const consumed = detail.consumed || {};
    const liveAgents =
      typeof detail.liveAgentCount === "number" ? detail.liveAgentCount : null;
    const totalAgents =
      typeof detail.totalSpawnedAgentCount === "number"
        ? detail.totalSpawnedAgentCount
        : typeof consumed.subagents === "number"
          ? consumed.subagents
          : Array.isArray(detail.agents)
            ? detail.agents.length
            : 0;
    const agentsSummary =
      liveAgents !== null ? `${liveAgents} live / ${totalAgents} total` : String(totalAgents);

    const statsNode = el(
      "div",
      { className: "stat-grid" },
      el(
        "div",
        { className: "stat-box" },
        el("div", { className: "stat-label", textContent: "Duration" }),
        el("div", { className: "stat-value", textContent: formatDurationMs(consumed.activeMs) })
      ),
      el(
        "div",
        { className: "stat-box" },
        el("div", { className: "stat-label", textContent: "Agents" }),
        el("div", { className: "stat-value", textContent: agentsSummary })
      ),
      el(
        "div",
        { className: "stat-box" },
        el("div", { className: "stat-label", textContent: "AI Credits" }),
        el("div", { className: "stat-value", textContent: formatNanoAiu(consumed.nanoAiu) })
      )
    );

    // Terminal failure / error box
    const terminal = detail.terminal && typeof detail.terminal === "object" ? detail.terminal : null;
    const termReason = typeof terminal?.reason === "string" && terminal.reason.trim() ? terminal.reason.trim() : null;
    const termFailure = terminal?.failure ?? detail.failure ?? null;
    const termError = terminal?.error ?? detail.error ?? null;
    let terminalNode = null;
    if (termReason || termFailure !== null || (termError !== null && String(termError).trim())) {
      const lines = [];
      if (termReason) lines.push(`Reason: ${termReason}`);
      if (termFailure !== null) {
        lines.push(
          `Failure: ${typeof termFailure === "string" ? termFailure : JSON.stringify(termFailure, null, 2)}`
        );
      }
      if (termError !== null && String(termError).trim()) {
        lines.push(`Error: ${String(termError)}`);
      }
      terminalNode = el(
        "div",
        { className: "terminal-box" },
        el("div", { className: "terminal-title", textContent: "Terminal status" }),
        el("pre", { className: "terminal-pre", textContent: lines.join("\n") })
      );
    }

    // Phases bar
    let phasesNode = null;
    if (Array.isArray(detail.phases) && detail.phases.length > 0) {
      const phaseChips = detail.phases.map((phase) => {
        const pStatus = String(phase.status || "pending").toLowerCase();
        const extraClass =
          pStatus === "active" || pStatus === "running"
            ? " phase-active"
            : pStatus === "failed" || pStatus === "error"
              ? " phase-failed"
              : "";
        return el(
          "div",
          { className: `phase-chip${extraClass}` },
          el(
            "div",
            { className: "phase-top" },
            el("span", { textContent: phase.title || phase.id || "Phase" }),
            el("span", { className: statusPillClass(phase.status), textContent: phase.status || "pending" })
          ),
          phase.detail ? el("div", { className: "phase-detail", textContent: phase.detail }) : null
        );
      });
      phasesNode = el(
        "div",
        null,
        el("h3", { className: "section-heading", textContent: "Phases" }),
        el("div", { className: "phases-bar" }, phaseChips)
      );
    }

    // Agents section with filter bar
    const agents = Array.isArray(detail.agents) ? detail.agents : [];
    const counts = { all: agents.length, running: 0, completed: 0, failed: 0 };
    for (const agent of agents) {
      const bucket = classifyAgentStatus(agent.status);
      if (bucket in counts) counts[bucket] += 1;
    }

    const filterButtons = [
      ["all", `All (${counts.all})`],
      ["running", `Running (${counts.running})`],
      ["completed", `Completed (${counts.completed})`],
      ["failed", `Failed (${counts.failed})`],
    ].map(([key, label]) =>
      el("button", {
        type: "button",
        className: "filter-btn",
        dataset: { agentFilter: key },
        "aria-pressed": String(uiState.agentFilter === key),
        textContent: label,
      })
    );

    const filteredAgents =
      uiState.agentFilter === "all"
        ? agents
        : agents.filter((a) => classifyAgentStatus(a.status) === uiState.agentFilter);

    const agentListNode =
      filteredAgents.length === 0
        ? el("div", {
            className: "muted",
            textContent:
              agents.length === 0
                ? "No agents spawned for this run yet."
                : "No agents match the selected filter.",
          })
        : el(
            "div",
            { className: "list" },
            filteredAgents.map((agent) => {
              const title = agent.displayName || agent.label || agent.agentId || "agent";
              const metaParts = [];
              if (agent.agentType) metaParts.push(agent.agentType);
              if (agent.model) {
                metaParts.push(
                  agent.reasoningEffort ? `${agent.model} (${agent.reasoningEffort})` : agent.model
                );
              }
              if (typeof agent.activeMs === "number") metaParts.push(formatDurationMs(agent.activeMs));
              if (typeof agent.consumedNanoAiu === "number") {
                metaParts.push(formatNanoAiu(agent.consumedNanoAiu));
              }
              return el(
                "div",
                { className: "agent-row" },
                el(
                  "div",
                  { className: "row-top" },
                  el("span", { className: "row-title", textContent: title }),
                  el("span", { className: statusPillClass(agent.status), textContent: agent.status || "unknown" })
                ),
                metaParts.length > 0
                  ? el(
                      "div",
                      { className: "agent-meta" },
                      metaParts.map((m) => el("span", { textContent: m }))
                    )
                  : null,
                agent.activity
                  ? el("div", { className: "agent-activity", textContent: agent.activity })
                  : null
              );
            })
          );

    const agentsNode = el(
      "div",
      null,
      el("h3", { className: "section-heading", textContent: "Agents" }),
      el("div", { className: "filter-bar" }, filterButtons),
      agentListNode
    );

    // Progress log with Load older pagination
    const mergedProgress = mergeProgressRecords(runId, detail.progress);
    const loadMoreBtn =
      mergedProgress.hasMoreOlder && mergedProgress.oldestSeq !== null
        ? el("button", {
            type: "button",
            className: "btn btn-sm",
            dataset: { loadOlderRunId: runId, beforeSeq: mergedProgress.oldestSeq },
            disabled: uiState.loadingOlderForRunId === runId,
            textContent: uiState.loadingOlderForRunId === runId ? "Loading…" : "Load older",
          })
        : null;

    const logChildren =
      mergedProgress.records.length === 0
        ? [el("div", { className: "muted", textContent: "No progress entries recorded yet." })]
        : mergedProgress.records.map((rec) => {
            const text =
              typeof rec === "string"
                ? rec
                : typeof rec?.text === "string"
                  ? rec.text
                  : typeof rec?.message === "string"
                    ? rec.message
                    : JSON.stringify(rec);
            const timeStr = formatShortTime(rec?.recordedAt);
            return el(
              "div",
              { className: "progress-line" },
              timeStr ? el("span", { className: "progress-time", textContent: timeStr }) : null,
              el("span", { className: "progress-text", textContent: text })
            );
          });

    const progressLogEl = el("div", { className: "progress-log" }, logChildren);
    const progressNode = el(
      "div",
      null,
      el(
        "div",
        { className: "progress-header" },
        el("h3", { className: "section-heading", textContent: `Progress (${mergedProgress.records.length})` }),
        loadMoreBtn
      ),
      progressLogEl
    );

    container.replaceChildren(
      headerNode,
      statsNode,
      ...(terminalNode ? [terminalNode] : []),
      ...(phasesNode ? [phasesNode] : []),
      agentsNode,
      progressNode
    );

    if (prevRunId === runId && prevScrollTop !== null) {
      progressLogEl.scrollTop = prevScrollTop;
    }
  }

  function renderTrustBanner(state) {
    const slot = $("trust-banner-slot");
    if (!slot) return;

    const trust = state.projectTrust || { trusted: false, projectKey: null, untrustedFiles: [] };
    const sig = JSON.stringify(trust);
    if (sig === uiState.trustSignature) return;
    uiState.trustSignature = sig;

    const untrustedFiles = Array.isArray(trust.untrustedFiles) ? trust.untrustedFiles : [];

    if (!trust.trusted && untrustedFiles.length > 0) {
      slot.replaceChildren(
        el(
          "div",
          { className: "trust-banner" },
          el(
            "div",
            { className: "row-top" },
            el("strong", {
              textContent: `${untrustedFiles.length} untrusted project workflow file(s) detected`,
            }),
            el("button", {
              type: "button",
              className: "btn btn-sm btn-primary",
              dataset: { trustAction: "trust" },
              textContent: "Trust this repository",
            })
          ),
          el("div", {
            className: "muted",
            textContent:
              "Project workflows in .copilot/workflows/ are never executed until you explicitly trust this repository and reload extensions.",
          }),
          el(
            "ul",
            { className: "trust-files" },
            untrustedFiles.map((f) =>
              el("li", { textContent: f.fileName || f.filePath || "workflow.mjs" })
            )
          )
        )
      );
      return;
    }

    if (trust.trusted) {
      slot.replaceChildren(
        el(
          "div",
          { className: "trust-bar-subtle" },
          el("span", {
            textContent: `Project workflows trusted${trust.projectKey ? ` (${trust.projectKey})` : ""}`,
          }),
          el("button", {
            type: "button",
            className: "btn-link btn-link-danger",
            dataset: { trustAction: "untrust" },
            textContent: "Revoke project trust",
          })
        )
      );
      return;
    }

    slot.replaceChildren();
  }

  function renderWarnings(state) {
    const slot = $("warnings-slot");
    if (!slot) return;
    const warnings = Array.isArray(state.warnings) ? state.warnings : [];
    const sig = JSON.stringify(warnings);
    if (sig === uiState.warningsSignature) return;
    uiState.warningsSignature = sig;

    if (warnings.length === 0) {
      slot.replaceChildren();
      return;
    }

    slot.replaceChildren(
      el(
        "details",
        { className: "warnings-details card" },
        el("summary", { textContent: `Discovery warnings (${warnings.length})` }),
        el(
          "div",
          { className: "list" },
          warnings.map((w) =>
            el("div", {
              className: "muted mono",
              textContent: `[${w.scope || "unknown"}] ${w.path || ""}: ${w.reason || ""}`,
            })
          )
        )
      )
    );
  }

  function computeWorkflowsSignature(workflows) {
    return JSON.stringify(
      workflows.map((wf) => ({
        name: wf.name,
        scope: wf.scope,
        slashCommand: wf.slashCommand || null,
        description: wf.description || "",
        primaryArg: wf.primaryArg || null,
        phases: wf.phases || [],
      }))
    );
  }

  function updateWorkflowCardConfirmSlot(wf) {
    const container = $("workflows-container");
    if (!container) return;
    const card = Array.from(container.querySelectorAll(".wf-card")).find(
      (n) => n.dataset.wfName === wf.name && n.dataset.wfScope === wf.scope
    );
    if (!card) return;
    const slot = card.querySelector(".wf-confirm-slot");
    if (!slot) return;

    const inlineErr = uiState.inlineErrorByWorkflow.get(wf.name);
    const runConfirm =
      uiState.pendingRunConfirm && uiState.pendingRunConfirm.name === wf.name
        ? uiState.pendingRunConfirm
        : null;
    const delConfirm =
      uiState.pendingDeleteConfirm &&
      uiState.pendingDeleteConfirm.name === wf.name &&
      uiState.pendingDeleteConfirm.scope === wf.scope
        ? uiState.pendingDeleteConfirm
        : null;

    if (inlineErr) {
      slot.replaceChildren(el("div", { className: "confirm-error", textContent: inlineErr }));
      return;
    }

    if (runConfirm) {
      const phaseNames =
        Array.isArray(wf.phases) && wf.phases.length > 0
          ? wf.phases.map((p) => p.title).join(" → ")
          : "No declared phases";
      slot.replaceChildren(
        el(
          "div",
          { className: "confirm-strip" },
          el("div", null, el("strong", { textContent: `Launch "${wf.name}"?` })),
          el("div", { className: "muted", textContent: `Phases: ${phaseNames}` }),
          el("pre", {
            className: "confirm-preview",
            textContent: JSON.stringify(runConfirm.parsedArgs, null, 2),
          }),
          el(
            "div",
            { className: "row-actions" },
            el("button", {
              type: "button",
              className: "btn btn-sm btn-primary",
              dataset: { confirmRun: wf.name },
              textContent: "Confirm Run",
            }),
            el("button", {
              type: "button",
              className: "btn btn-sm",
              dataset: { cancelConfirm: wf.name },
              textContent: "Cancel",
            })
          )
        )
      );
      return;
    }

    if (delConfirm) {
      slot.replaceChildren(
        el(
          "div",
          { className: "confirm-strip confirm-strip-danger" },
          el("div", {
            textContent: `Delete saved ${wf.scope} workflow "${wf.name}" from disk?`,
          }),
          el(
            "div",
            { className: "row-actions" },
            el("button", {
              type: "button",
              className: "btn btn-sm btn-danger",
              dataset: { confirmDeleteName: wf.name, confirmDeleteScope: wf.scope },
              textContent: "Confirm Delete",
            }),
            el("button", {
              type: "button",
              className: "btn btn-sm",
              dataset: { cancelConfirm: wf.name },
              textContent: "Cancel",
            })
          )
        )
      );
      return;
    }

    slot.replaceChildren();
  }

  function renderWorkflowsTab(state) {
    renderTrustBanner(state);
    renderWarnings(state);

    const container = $("workflows-container");
    if (!container) return;

    const workflows = Array.isArray(state.workflows) ? state.workflows : [];
    const sig = computeWorkflowsSignature(workflows);

    // DOM-safe SSE update: if the workflow list did not change, never rewrite inputs/forms.
    if (sig === uiState.workflowsSignature) {
      return;
    }

    // Preserve active input focus and cursor selection if workflows list changed dynamically.
    const activeEl = document.activeElement;
    const focusedWf =
      activeEl instanceof HTMLInputElement && activeEl.dataset.wfInput
        ? {
            name: activeEl.dataset.wfInput,
            start: activeEl.selectionStart,
            end: activeEl.selectionEnd,
          }
        : null;

    uiState.workflowsSignature = sig;

    if (workflows.length === 0) {
      container.replaceChildren(
        el("div", {
          className: "empty-state",
          textContent: "No workflows registered in this session.",
        })
      );
      return;
    }

    const groups = [
      { key: "bundled", title: "Bundled" },
      { key: "personal", title: "Personal (~/.copilot/workflows)" },
      { key: "project", title: "Project (.copilot/workflows)" },
    ];

    const fragment = document.createDocumentFragment();
    for (const group of groups) {
      const items = workflows.filter((wf) => wf.scope === group.key);
      if (items.length === 0) continue;

      const cards = items.map((wf) => {
        const placeholder = wf.primaryArg
          ? `Enter ${wf.primaryArg} or JSON { ... }`
          : "Optional text or JSON { ... }";
        const draftValue = uiState.draftArgsByWorkflow.get(wf.name) ?? "";
        const canDelete = wf.scope !== "bundled";

        const badges = [
          el("span", { className: "row-title", textContent: wf.name }),
          el("span", { className: "pill", textContent: wf.scope }),
        ];
        if (wf.slashCommand) {
          badges.push(el("span", { className: "pill pill-active mono", textContent: `/${wf.slashCommand}` }));
        }

        const headerRight = canDelete
          ? el("button", {
              type: "button",
              className: "btn btn-sm btn-ghost",
              dataset: { deleteRequestName: wf.name, deleteRequestScope: wf.scope },
              textContent: "Delete",
            })
          : null;

        const inputEl = el("input", {
          type: "text",
          value: draftValue,
          placeholder,
          dataset: { wfInput: wf.name },
          "aria-label": `Arguments for ${wf.name}`,
        });

        const card = el(
          "div",
          { className: "wf-card", dataset: { wfName: wf.name, wfScope: wf.scope } },
          el(
            "div",
            { className: "row-top" },
            el("div", { className: "row-title-group" }, badges),
            headerRight
          ),
          wf.description ? el("div", { className: "muted", textContent: wf.description }) : null,
          el(
            "form",
            { className: "run-form", dataset: { wfRunForm: wf.name } },
            inputEl,
            el("button", { type: "submit", className: "btn btn-primary", textContent: "Run" })
          ),
          el("div", { className: "wf-confirm-slot" })
        );
        return card;
      });

      fragment.appendChild(
        el(
          "section",
          null,
          el("h2", { className: "section-heading", textContent: `${group.title} (${items.length})` }),
          el("div", { className: "list" }, cards)
        )
      );
    }

    container.replaceChildren(fragment);

    // Re-apply any open inline confirmations for workflows that still exist.
    for (const wf of workflows) {
      updateWorkflowCardConfirmSlot(wf);
    }

    if (focusedWf) {
      const restored = Array.from(container.querySelectorAll("input[data-wf-input]")).find(
        (n) => n.dataset.wfInput === focusedWf.name
      );
      if (restored instanceof HTMLInputElement) {
        restored.focus();
        if (typeof focusedWf.start === "number" && typeof focusedWf.end === "number") {
          try {
            restored.setSelectionRange(focusedWf.start, focusedWf.end);
          } catch {
            // Ignore selection errors on non-selectable inputs.
          }
        }
      }
    }
  }

  function renderNoticeCard(notice) {
    const level = notice.level || "info";
    const levelClass =
      level === "error"
        ? "notice notice-error"
        : level === "warning"
          ? "notice notice-warning"
          : "notice";
    const headerLeft = [
      notice.command ? el("span", { textContent: `[${notice.command}]` }) : null,
      el("span", { textContent: level }),
    ].filter(Boolean);

    return el(
      "div",
      { className: levelClass },
      el(
        "div",
        { className: "notice-head" },
        el("span", null, headerLeft.length > 0 ? headerLeft.reduce((acc, n, i) => (i ? [...acc, " · ", n] : [n]), []) : "info"),
        notice.timestamp ? el("span", { textContent: formatShortTime(notice.timestamp) }) : null
      ),
      el("pre", { className: "notice-body", textContent: notice.message || "" })
    );
  }

  function renderJournalTab(state) {
    const latestSlot = $("journal-latest-slot");
    const metaSlot = $("journal-meta-slot");
    const historySlot = $("journal-history-slot");
    if (!latestSlot || !metaSlot || !historySlot) return;

    const notices = Array.isArray(state.mode?.notices) ? state.mode.notices : [];
    const latest = state.mode?.lastNotice || (notices.length > 0 ? notices[notices.length - 1] : null);

    if (latest) {
      latestSlot.replaceChildren(
        el(
          "div",
          null,
          el("h2", { className: "section-heading", textContent: "Latest Output" }),
          renderNoticeCard(latest)
        )
      );
    } else {
      latestSlot.replaceChildren(
        el("div", {
          className: "empty-state",
          textContent: "No command output or notices recorded in this session yet.",
        })
      );
    }

    const acts = state.mode?.activations || {};
    const modeLabel = state.mode?.enabled
      ? state.mode.reasoningEffortRequested
        ? `ON · ${state.mode.reasoningEffortRequested}`
        : "ON"
      : "OFF";
    const modelLabel =
      typeof state.model === "string"
        ? state.model
        : state.model?.label || state.model?.modelId || "unknown";

    metaSlot.replaceChildren(
      el(
        "div",
        null,
        el("h2", { className: "section-heading", textContent: "Session Summary" }),
        el(
          "div",
          { className: "stat-grid" },
          el(
            "div",
            { className: "stat-box" },
            el("div", { className: "stat-label", textContent: "Mode" }),
            el("div", { className: "stat-value", textContent: `${modeLabel} (session)` })
          ),
          el(
            "div",
            { className: "stat-box" },
            el("div", { className: "stat-label", textContent: "Model" }),
            el("div", { className: "stat-value", textContent: modelLabel })
          ),
          el(
            "div",
            { className: "stat-box" },
            el("div", { className: "stat-label", textContent: "Workflows Runtime" }),
            el("div", {
              className: "stat-value",
              textContent: state.dynamicWorkflowsAvailable ? "available" : "fallback",
            })
          ),
          el(
            "div",
            { className: "stat-box" },
            el("div", { className: "stat-label", textContent: "Activations" }),
            el("div", {
              className: "stat-value",
              textContent: `kw=${acts.keyword || 0} · sess=${acts.session || 0} · task=${acts.task || 0}`,
            })
          )
        )
      )
    );

    const history = notices.slice().reverse().slice(1);
    if (history.length > 0) {
      historySlot.replaceChildren(
        el(
          "div",
          null,
          el("h2", { className: "section-heading", textContent: `History (${history.length})` }),
          el("div", { className: "list" }, history.map(renderNoticeCard))
        )
      );
    } else {
      historySlot.replaceChildren();
    }
  }

  function render(state) {
    uiState.latestState = state;
    renderHeader(state);
    renderTabs(state);
    renderRunsTab(state);
    renderWorkflowsTab(state);
    renderJournalTab(state);
  }

  async function fetchState() {
    const seq = ++uiState.fetchSeq;
    try {
      const data = await requestJson("/api/state");
      if (seq !== uiState.fetchSeq) return;
      render(data);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), { isError: true });
    }
  }

  function scheduleRefresh() {
    if (uiState.refreshTimer) return;
    uiState.refreshTimer = setTimeout(() => {
      uiState.refreshTimer = null;
      fetchState().catch(() => {});
    }, 60);
  }

  async function switchView(view) {
    if (!VALID_VIEWS.has(view)) return;
    uiState.activeView = view;
    uiState.pendingViewSync = view;
    if (uiState.latestState) {
      renderTabs(uiState.latestState);
    }
    try {
      await postJson("/api/view", { view });
      uiState.lastServerActiveView = view;
    } catch {
      // Non-critical persistence failure; tab remains switched locally.
    } finally {
      if (uiState.pendingViewSync === view) {
        uiState.pendingViewSync = null;
      }
    }
  }

  function findWorkflowByName(name) {
    const workflows = uiState.latestState?.workflows;
    if (!Array.isArray(workflows)) return null;
    return workflows.find((wf) => wf.name === name) || null;
  }

  // Event listeners
  $("toast-dismiss")?.addEventListener("click", hideToast);

  $("btn-refresh")?.addEventListener("click", () => {
    hideToast();
    fetchState().catch(() => {});
  });

  $("mode-control")?.addEventListener("click", async (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("button[data-mode]") : null;
    if (!btn) return;
    const mode = btn.dataset.mode;
    if (!mode) return;
    try {
      hideToast();
      await postJson("/api/mode", { mode });
      await fetchState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), { isError: true });
    }
  });

  document.querySelector(".tabs")?.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("button[data-view]") : null;
    if (!btn) return;
    switchView(btn.dataset.view).catch(() => {});
  });

  // Runs tab interactions (select run, pause/resume/cancel, agent filter, load older progress)
  $("panel-runs")?.addEventListener("click", async (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const filterBtn = target.closest("button[data-agent-filter]");
    if (filterBtn) {
      uiState.agentFilter = filterBtn.dataset.agentFilter || "all";
      if (uiState.latestState) {
        renderRunDetail(uiState.latestState.selectedRunDetail, $("run-detail-section"));
      }
      return;
    }

    const loadOlderBtn = target.closest("button[data-load-older-run-id]");
    if (loadOlderBtn) {
      const runId = loadOlderBtn.dataset.loadOlderRunId;
      const beforeSeq = Number.parseInt(loadOlderBtn.dataset.beforeSeq || "", 10);
      if (!runId || !Number.isInteger(beforeSeq)) return;
      uiState.loadingOlderForRunId = runId;
      if (uiState.latestState) {
        renderRunDetail(uiState.latestState.selectedRunDetail, $("run-detail-section"));
      }
      try {
        const page = await requestJson(
          `/api/runs/${encodeURIComponent(runId)}/progress?beforeSeq=${beforeSeq}&limit=50`
        );
        const existing = uiState.extraProgressByRunId.get(runId) || {
          olderRecords: [],
          oldestSeq: beforeSeq,
          hasMoreOlder: false,
        };
        const incoming = Array.isArray(page?.records) ? page.records : [];
        uiState.extraProgressByRunId.set(runId, {
          olderRecords: [...incoming, ...existing.olderRecords],
          oldestSeq: Number.isInteger(page?.oldestSeq) ? page.oldestSeq : existing.oldestSeq,
          hasMoreOlder: Boolean(page?.hasMoreOlder),
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), { isError: true });
      } finally {
        uiState.loadingOlderForRunId = null;
        if (uiState.latestState) {
          renderRunDetail(uiState.latestState.selectedRunDetail, $("run-detail-section"));
        }
      }
      return;
    }

    const actionBtn = target.closest("button[data-run-action]");
    if (actionBtn) {
      const action = actionBtn.dataset.runAction;
      const runId = actionBtn.dataset.runId;
      if (!action || !runId) return;
      try {
        hideToast();
        const res = await postJson("/api/workflows/control", { action, runId });
        if (action === "resume" && res?.message) {
          showToast(res.message, { autoHideMs: 4000 });
        }
        await fetchState();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), { isError: true });
      }
      return;
    }

    const row = target.closest(".run-row[data-select-run-id]");
    if (row) {
      const runId = row.dataset.selectRunId;
      if (!runId) return;
      try {
        await postJson("/api/workflows/control", { action: "inspect", runId });
        await fetchState();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), { isError: true });
      }
    }
  });

  // Workflows tab: track draft inputs live without losing text on SSE updates
  $("workflows-container")?.addEventListener("input", (ev) => {
    const input = ev.target instanceof HTMLInputElement ? ev.target : null;
    if (!input || !input.dataset.wfInput) return;
    const name = input.dataset.wfInput;
    uiState.draftArgsByWorkflow.set(name, input.value);
    let needsSlotRefresh = false;
    if (uiState.inlineErrorByWorkflow.has(name)) {
      uiState.inlineErrorByWorkflow.delete(name);
      needsSlotRefresh = true;
    }
    if (uiState.pendingRunConfirm?.name === name) {
      uiState.pendingRunConfirm = null;
      needsSlotRefresh = true;
    }
    if (needsSlotRefresh) {
      const wf = findWorkflowByName(name);
      if (wf) updateWorkflowCardConfirmSlot(wf);
    }
  });

  // Workflows tab: form submit opens inline micro-confirmation
  $("workflows-container")?.addEventListener("submit", (ev) => {
    const form = ev.target instanceof Element ? ev.target.closest("form[data-wf-run-form]") : null;
    if (!form) return;
    ev.preventDefault();
    const name = form.dataset.wfRunForm;
    const wf = findWorkflowByName(name);
    if (!wf) return;

    const input = form.querySelector("input[data-wf-input]");
    const rawArgs = input instanceof HTMLInputElement ? input.value : "";
    uiState.draftArgsByWorkflow.set(name, rawArgs);

    const prevConfirmWf = uiState.pendingRunConfirm
      ? findWorkflowByName(uiState.pendingRunConfirm.name)
      : null;
    const prevDeleteWf = uiState.pendingDeleteConfirm
      ? findWorkflowByName(uiState.pendingDeleteConfirm.name)
      : null;
    uiState.pendingRunConfirm = null;
    uiState.pendingDeleteConfirm = null;
    if (prevConfirmWf && prevConfirmWf.name !== name) updateWorkflowCardConfirmSlot(prevConfirmWf);
    if (prevDeleteWf && prevDeleteWf.name !== name) updateWorkflowCardConfirmSlot(prevDeleteWf);

    try {
      const parsedArgs = parseWorkflowArgsPreview(rawArgs, wf.argsSchema);
      uiState.inlineErrorByWorkflow.delete(name);
      uiState.pendingRunConfirm = { name, rawArgs, parsedArgs };
    } catch (err) {
      uiState.inlineErrorByWorkflow.set(
        name,
        err instanceof Error ? err.message : String(err)
      );
    }
    updateWorkflowCardConfirmSlot(wf);
  });

  // Workflows tab: confirmation & delete buttons
  $("workflows-container")?.addEventListener("click", async (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const cancelBtn = target.closest("button[data-cancel-confirm]");
    if (cancelBtn) {
      const name = cancelBtn.dataset.cancelConfirm;
      if (uiState.pendingRunConfirm?.name === name) uiState.pendingRunConfirm = null;
      if (uiState.pendingDeleteConfirm?.name === name) uiState.pendingDeleteConfirm = null;
      uiState.inlineErrorByWorkflow.delete(name);
      const wf = findWorkflowByName(name);
      if (wf) updateWorkflowCardConfirmSlot(wf);
      return;
    }

    const confirmRunBtn = target.closest("button[data-confirm-run]");
    if (confirmRunBtn) {
      const name = confirmRunBtn.dataset.confirmRun;
      const pending = uiState.pendingRunConfirm;
      if (!pending || pending.name !== name) return;
      try {
        hideToast();
        confirmRunBtn.disabled = true;
        await postJson("/api/workflows/run", { name, rawArgs: pending.rawArgs });
        uiState.pendingRunConfirm = null;
        uiState.draftArgsByWorkflow.set(name, "");
        const cardInput = Array.from(
          $("workflows-container").querySelectorAll("input[data-wf-input]")
        ).find((n) => n.dataset.wfInput === name);
        if (cardInput instanceof HTMLInputElement) cardInput.value = "";
        const wf = findWorkflowByName(name);
        if (wf) updateWorkflowCardConfirmSlot(wf);
        await fetchState();
      } catch (err) {
        confirmRunBtn.disabled = false;
        showToast(err instanceof Error ? err.message : String(err), { isError: true });
      }
      return;
    }

    const delReqBtn = target.closest("button[data-delete-request-name]");
    if (delReqBtn) {
      const name = delReqBtn.dataset.deleteRequestName;
      const scope = delReqBtn.dataset.deleteRequestScope || "personal";
      const prevRunWf = uiState.pendingRunConfirm
        ? findWorkflowByName(uiState.pendingRunConfirm.name)
        : null;
      const prevDelWf = uiState.pendingDeleteConfirm
        ? findWorkflowByName(uiState.pendingDeleteConfirm.name)
        : null;
      uiState.pendingRunConfirm = null;
      uiState.pendingDeleteConfirm = { name, scope };
      uiState.inlineErrorByWorkflow.delete(name);
      if (prevRunWf && prevRunWf.name !== name) updateWorkflowCardConfirmSlot(prevRunWf);
      if (prevDelWf && prevDelWf.name !== name) updateWorkflowCardConfirmSlot(prevDelWf);
      const wf = findWorkflowByName(name);
      if (wf) updateWorkflowCardConfirmSlot(wf);
      return;
    }

    const confirmDelBtn = target.closest("button[data-confirm-delete-name]");
    if (confirmDelBtn) {
      const name = confirmDelBtn.dataset.confirmDeleteName;
      const scope = confirmDelBtn.dataset.confirmDeleteScope || "personal";
      try {
        hideToast();
        confirmDelBtn.disabled = true;
        const res = await postJson("/api/workflows/delete", { name, scope });
        uiState.pendingDeleteConfirm = null;
        uiState.draftArgsByWorkflow.delete(name);
        if (res?.message) {
          showToast(res.message, { autoHideMs: 5000 });
        }
        await fetchState();
      } catch (err) {
        confirmDelBtn.disabled = false;
        showToast(err instanceof Error ? err.message : String(err), { isError: true });
      }
    }
  });

  // Trust banner actions
  $("trust-banner-slot")?.addEventListener("click", async (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("button[data-trust-action]") : null;
    if (!btn) return;
    const trusted = btn.dataset.trustAction === "trust";
    try {
      hideToast();
      btn.disabled = true;
      const res = await postJson("/api/project/trust", { trusted });
      if (res?.message) {
        showToast(res.message, { autoHideMs: 6000 });
      }
      await fetchState();
    } catch (err) {
      btn.disabled = false;
      showToast(err instanceof Error ? err.message : String(err), { isError: true });
    }
  });

  // Initial load & live SSE subscription
  fetchState().catch(() => {});

  if (typeof EventSource === "function") {
    const es = new EventSource("/events");
    es.addEventListener("state", () => {
      scheduleRefresh();
    });
  }
})();
