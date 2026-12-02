import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createUltracodeState, STATE_FILENAME } from "../extensions/ultracode/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

async function withTempWorkspace(fn) {
  const dir = await mkdtemp(path.join(REPO_ROOT, ".tmp-state-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("persists and rehydrates state across instances sharing the same workspacePath", async () => {
  await withTempWorkspace(async (workspaceDir) => {
    const state1 = createUltracodeState();
    assert.equal(state1.activeView, "workflows");
    assert.equal("toggle" in state1, false);

    await state1.attachWorkspace(workspaceDir);
    state1.setEnabled(true, { reasoningEffort: "xhigh" });
    state1.setSelectedRunId("run-abc");
    state1.setActiveView("journal");
    state1.recordActivation("keyword");
    state1.recordActivation("session");
    state1.recordNotice({ command: "/ultracode", message: "Enabled xhigh", level: "info" });
    state1.armNextTurn();
    await state1.flush();

    const stateFile = path.join(workspaceDir, STATE_FILENAME);
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(raw.enabled, true);
    assert.equal(raw.reasoningEffortRequested, "xhigh");
    assert.equal(raw.selectedRunId, "run-abc");
    assert.equal(raw.activeView, "journal");
    assert.deepEqual(raw.activations, { keyword: 1, session: 1, task: 0 });
    assert.equal(raw.notices.length, 1);
    assert.equal("nextTurnArmed" in raw, false, "nextTurnArmed must never be persisted");

    // Atomic write must leave no dangling .tmp files behind.
    const entries = await readdir(workspaceDir);
    assert.deepEqual(entries, [STATE_FILENAME]);

    // Second instance rehydrates persisted fields, emits on load, and keeps nextTurnArmed false.
    const state2 = createUltracodeState();
    let notifications = 0;
    state2.subscribe(() => {
      notifications += 1;
    });

    await state2.attachWorkspace(workspaceDir);
    assert.equal(notifications, 1);
    assert.equal(state2.enabled, true);
    assert.equal(state2.reasoningEffortRequested, "xhigh");
    assert.equal(state2.selectedRunId, "run-abc");
    assert.equal(state2.activeView, "journal");
    assert.equal(state2.consumeNextTurn(), false);

    const snap = state2.snapshot();
    assert.deepEqual(snap.activations, { keyword: 1, session: 1, task: 0 });
    assert.equal(snap.notices.length, 1);
    assert.equal(snap.lastNotice.message, "Enabled xhigh");

    // Subsequent notice continues monotonic id sequence.
    const nextNotice = state2.recordNotice({ message: "Second notice" });
    assert.equal(nextNotice.id, 2);
    await state2.flush();
  });
});

test("caps notices at 30 entries and validates activeView transitions", async () => {
  await withTempWorkspace(async (workspaceDir) => {
    const state = createUltracodeState();
    await state.attachWorkspace(workspaceDir);

    assert.equal(state.setActiveView("invalid-tab"), "workflows");
    assert.equal(state.setActiveView("runs"), "runs");
    assert.equal(state.activeView, "runs");

    for (let i = 1; i <= 35; i += 1) {
      state.recordNotice({ message: `Notice ${i}` });
    }
    await state.flush();

    const snap = state.snapshot();
    assert.equal(snap.notices.length, 30);
    assert.equal(snap.notices[0].message, "Notice 6");
    assert.equal(snap.notices[29].message, "Notice 35");

    const persisted = JSON.parse(await readFile(path.join(workspaceDir, STATE_FILENAME), "utf8"));
    assert.equal(persisted.notices.length, 30);
    assert.equal(persisted.notices[0].id, 6);
    assert.equal(persisted.notices[29].id, 35);
  });
});

test("defaults activeView to runs when persisted state has selectedRunId without activeView", async () => {
  await withTempWorkspace(async (workspaceDir) => {
    await writeFile(
      path.join(workspaceDir, STATE_FILENAME),
      JSON.stringify({ enabled: true, selectedRunId: "run-99" }),
      "utf8"
    );

    const state = createUltracodeState();
    await state.attachWorkspace(workspaceDir);
    assert.equal(state.selectedRunId, "run-99");
    assert.equal(state.activeView, "runs");
  });
});

test("degrades gracefully on missing, corrupt, or unwritable workspacePath", async () => {
  // Missing / empty workspace stays in-memory silently.
  const memState = createUltracodeState();
  await memState.attachWorkspace(undefined);
  await memState.attachWorkspace("");
  memState.setEnabled(true);
  await memState.flush();
  assert.equal(memState.enabled, true);

  await withTempWorkspace(async (workspaceDir) => {
    // Corrupt JSON does not crash attachWorkspace and recovers on next write.
    const stateFile = path.join(workspaceDir, STATE_FILENAME);
    await writeFile(stateFile, "{corrupt json", "utf8");

    const state = createUltracodeState();
    await state.attachWorkspace(workspaceDir);
    assert.equal(state.enabled, false);

    state.setEnabled(true);
    await state.flush();
    const repaired = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(repaired.enabled, true);

    // Unwritable workspacePath (regular file treated as directory) never throws.
    const blockerFile = path.join(workspaceDir, "not-a-dir");
    await writeFile(blockerFile, "file", "utf8");
    const unwritableState = createUltracodeState();
    await unwritableState.attachWorkspace(path.join(blockerFile, "nested"));
    unwritableState.setEnabled(true);
    unwritableState.recordNotice({ message: "still works in memory" });
    await unwritableState.flush();
    assert.equal(unwritableState.enabled, true);
    assert.equal(unwritableState.snapshot().notices.length, 1);
  });
});
