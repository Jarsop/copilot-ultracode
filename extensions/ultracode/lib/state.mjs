import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Session-scoped Ultracode state with optional atomic disk persistence in
 * `${workspacePath}/ultracode-state.json`.
 */
const MAX_NOTICES = 30;
export const STATE_FILENAME = "ultracode-state.json";
export const VALID_VIEWS = Object.freeze(["runs", "workflows", "journal"]);
const VALID_VIEW_SET = new Set(VALID_VIEWS);

function normalizeView(view) {
  if (typeof view !== "string") {
    return null;
  }
  const trimmed = view.trim();
  return VALID_VIEW_SET.has(trimmed) ? trimmed : null;
}

function normalizeRunId(runId) {
  return typeof runId === "string" && runId.trim() ? runId.trim() : null;
}

function normalizeCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizeNotice(raw, fallbackId) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const message = typeof raw.message === "string" ? raw.message : null;
  if (message === null) {
    return null;
  }
  const id = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : fallbackId;
  const timestamp =
    typeof raw.timestamp === "string" && raw.timestamp.trim()
      ? raw.timestamp
      : new Date().toISOString();
  const command = typeof raw.command === "string" ? raw.command : null;
  const level = typeof raw.level === "string" && raw.level.trim() ? raw.level.trim() : "info";
  return { id, timestamp, command, level, message };
}

export function createUltracodeState() {
  let enabled = false;
  let reasoningEffortRequested = null;
  let nextTurnArmed = false;
  let selectedRunId = null;
  let activeView = "workflows";
  let noticeSeq = 0;
  let workspacePath = null;
  let stateFilePath = null;
  let dirty = false;
  let persistPromise = null;
  let tmpSeq = 0;

  const notices = [];
  const listeners = new Set();
  const activations = {
    keyword: 0,
    session: 0,
    task: 0,
  };

  function emit() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Never let a UI listener break state transitions.
      }
    }
  }

  function buildPersistedPayload() {
    return {
      enabled,
      reasoningEffortRequested,
      selectedRunId,
      activeView,
      activations: { ...activations },
      notices: notices.map((n) => ({ ...n })),
    };
  }

  async function writeAtomicBestEffort(dir, targetPath, content) {
    const tmpPath = path.join(dir, `.${STATE_FILENAME}.${process.pid}.${++tmpSeq}.tmp`);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, targetPath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  async function runPersistLoop() {
    try {
      while (dirty && stateFilePath && workspacePath) {
        dirty = false;
        const targetDir = workspacePath;
        const targetPath = stateFilePath;
        const content = `${JSON.stringify(buildPersistedPayload(), null, 2)}\n`;
        await writeAtomicBestEffort(targetDir, targetPath, content);
      }
    } finally {
      persistPromise = null;
      if (dirty && stateFilePath && workspacePath) {
        persistPromise = runPersistLoop();
      }
    }
  }

  function schedulePersist() {
    if (!stateFilePath || !workspacePath) {
      return;
    }
    dirty = true;
    if (!persistPromise) {
      persistPromise = runPersistLoop();
    }
  }

  function hydrateFromParsed(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }

    if (typeof parsed.enabled === "boolean") {
      enabled = parsed.enabled;
    }
    reasoningEffortRequested =
      enabled && parsed.reasoningEffortRequested === "xhigh" ? "xhigh" : null;

    selectedRunId = normalizeRunId(parsed.selectedRunId);

    const parsedView = normalizeView(parsed.activeView);
    activeView = parsedView ?? (selectedRunId ? "runs" : "workflows");

    if (parsed.activations && typeof parsed.activations === "object") {
      activations.keyword = normalizeCount(parsed.activations.keyword);
      activations.session = normalizeCount(parsed.activations.session);
      activations.task = normalizeCount(parsed.activations.task);
    }

    if (Array.isArray(parsed.notices)) {
      notices.length = 0;
      const tail = parsed.notices.slice(-MAX_NOTICES);
      let maxId = noticeSeq;
      for (const item of tail) {
        const normalized = normalizeNotice(item, maxId + 1);
        if (normalized) {
          if (normalized.id > maxId) {
            maxId = normalized.id;
          }
          notices.push(normalized);
        }
      }
      noticeSeq = maxId;
    }

    return true;
  }

  return {
    get enabled() {
      return enabled;
    },

    get reasoningEffortRequested() {
      return reasoningEffortRequested;
    },

    get selectedRunId() {
      return selectedRunId;
    },

    get activeView() {
      return activeView;
    },

    get workspacePath() {
      return workspacePath;
    },

    async attachWorkspace(nextWorkspacePath) {
      while (persistPromise) {
        await persistPromise;
      }
      dirty = false;

      if (typeof nextWorkspacePath !== "string" || !nextWorkspacePath.trim()) {
        workspacePath = null;
        stateFilePath = null;
        return this.snapshot();
      }

      const resolvedDir = path.resolve(nextWorkspacePath.trim());
      const resolvedFile = path.join(resolvedDir, STATE_FILENAME);

      let hydrated = false;
      try {
        const raw = await readFile(resolvedFile, "utf8");
        const parsed = JSON.parse(raw);
        hydrated = hydrateFromParsed(parsed);
      } catch {
        // Missing, unreadable, or corrupt state file: stay resilient in memory.
      }

      workspacePath = resolvedDir;
      stateFilePath = resolvedFile;

      if (hydrated) {
        emit();
      }

      return this.snapshot();
    },

    async flush() {
      while (persistPromise) {
        await persistPromise;
      }
    },

    setEnabled(nextEnabled, options = {}) {
      enabled = Boolean(nextEnabled);
      if (enabled) {
        if (options.reasoningEffort === "xhigh") {
          reasoningEffortRequested = "xhigh";
        } else if (options.reasoningEffort === null) {
          reasoningEffortRequested = null;
        }
      } else {
        reasoningEffortRequested = null;
      }
      schedulePersist();
      emit();
      return this.snapshot();
    },

    setActiveView(view) {
      const normalized = normalizeView(view);
      if (!normalized) {
        return activeView;
      }
      if (normalized !== activeView) {
        activeView = normalized;
        schedulePersist();
        emit();
      }
      return activeView;
    },

    armNextTurn() {
      nextTurnArmed = true;
    },

    consumeNextTurn() {
      const wasArmed = nextTurnArmed;
      nextTurnArmed = false;
      return wasArmed;
    },

    recordActivation(kind) {
      if (Object.prototype.hasOwnProperty.call(activations, kind)) {
        activations[kind] += 1;
        schedulePersist();
        emit();
      }
    },

    recordNotice({ command = null, message, level = "info" } = {}) {
      const text = typeof message === "string" ? message : String(message ?? "");
      const normalizedLevel =
        typeof level === "string" && level.trim() ? level.trim() : "info";
      const entry = {
        id: ++noticeSeq,
        timestamp: new Date().toISOString(),
        command: typeof command === "string" ? command : null,
        level: normalizedLevel,
        message: text,
      };
      notices.push(entry);
      if (notices.length > MAX_NOTICES) {
        notices.splice(0, notices.length - MAX_NOTICES);
      }
      schedulePersist();
      emit();
      return { ...entry };
    },

    setSelectedRunId(runId) {
      selectedRunId = normalizeRunId(runId);
      schedulePersist();
      emit();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    snapshot() {
      return {
        enabled,
        reasoningEffortRequested,
        nextTurnArmed,
        selectedRunId,
        activeView,
        activations: { ...activations },
        notices: notices.map((n) => ({ ...n })),
        lastNotice: notices.length > 0 ? { ...notices[notices.length - 1] } : null,
      };
    },
  };
}
