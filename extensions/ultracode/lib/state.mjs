/**
 * In-memory, session-only Ultracode state.
 * Never persisted across sessions unless explicitly requested by the user.
 */
export function createUltracodeState() {
  let enabled = false;
  let reasoningEffortRequested = null;
  let nextTurnArmed = false;
  const activations = {
    keyword: 0,
    session: 0,
    task: 0,
  };

  return {
    get enabled() {
      return enabled;
    },

    get reasoningEffortRequested() {
      return reasoningEffortRequested;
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
      }
    },

    snapshot() {
      return {
        enabled,
        reasoningEffortRequested,
        nextTurnArmed,
        activations: { ...activations },
      };
    },
  };
}
