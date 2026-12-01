/**
 * In-memory, session-only Ultracode state.
 * Never persisted across sessions unless explicitly requested by the user.
 */
const MAX_NOTICES = 20;

export function createUltracodeState() {
  let enabled = false;
  let reasoningEffortRequested = null;
  let nextTurnArmed = false;
  let selectedRunId = null;
  let noticeSeq = 0;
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
      emit();
      return this.snapshot();
    },

    toggle() {
      return this.setEnabled(!enabled);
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
      if (kind in activations) {
        activations[kind] += 1;
        emit();
      }
    },

    recordNotice({ command = null, message, level = "info" }) {
      const text = typeof message === "string" ? message : String(message ?? "");
      const entry = {
        id: ++noticeSeq,
        timestamp: new Date().toISOString(),
        command,
        level,
        message: text,
      };
      notices.push(entry);
      if (notices.length > MAX_NOTICES) {
        notices.splice(0, notices.length - MAX_NOTICES);
      }
      emit();
      return entry;
    },

    setSelectedRunId(runId) {
      selectedRunId = typeof runId === "string" && runId.trim() ? runId.trim() : null;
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
        activations: { ...activations },
        notices: notices.map((n) => ({ ...n })),
        lastNotice: notices.length > 0 ? { ...notices[notices.length - 1] } : null,
      };
    },
  };
}
