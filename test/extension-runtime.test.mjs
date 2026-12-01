import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startUltracodeExtension } from "../extensions/ultracode/lib/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("extensions/ultracode has NO extension.json so eager startup is preserved", async () => {
  await assert.rejects(
    () => access(path.join(REPO_ROOT, "extensions", "ultracode", "extension.json")),
    { code: "ENOENT" }
  );
});

test("startUltracodeExtension wires hooks, tools, commands, and workflows cleanly (1.0.115-7 + 1.0.109)", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ultracode-runtime-"));
  try {
    const personalDir = path.join(tempRoot, "workflows");
    await mkdir(personalDir, { recursive: true });
    await writeFile(
      path.join(personalDir, "custom-scan.mjs"),
      `
export const meta = {
  name: "custom-scan",
  description: "Custom scan workflow",
  phases: [{ title: "Scan" }]
};
export const run = async (ctx) => { ctx.phase("Scan"); return { ok: true }; };
export default { meta, run };
`
    );

    let capturedConfig = null;
    const logs = [];
    const mockSdk = {
      defineWorkflow: (def) => ({ __handle: true, meta: def.meta }),
      joinSession: async (config) => {
        capturedConfig = config;
        return {
          log: async (msg, opts) => logs.push({ msg, opts }),
          send: async () => "msg-1",
          setModel: async () => {},
          rpc: { model: { getCurrent: async () => ({ modelId: "gpt-5.4" }) } },
        };
      },
    };

    const runtime = await startUltracodeExtension({
      sdk: mockSdk,
      cwd: tempRoot,
      personalDir,
    });

    // Legacy top-level keys used for 1.0.109 + 1.0.115-7 compatibility
    assert.ok(Array.isArray(capturedConfig.tools));
    assert.ok(Array.isArray(capturedConfig.commands));
    assert.ok(typeof capturedConfig.hooks?.onUserPromptSubmitted === "function");
    assert.equal(capturedConfig.workflows.length, 5); // 4 bundled + 1 saved

    // Commands include /ultracode, /workflows, /deep-research, and /custom-scan
    const cmdNames = capturedConfig.commands.map((c) => c.name);
    assert.ok(cmdNames.includes("ultracode"));
    assert.ok(cmdNames.includes("workflows"));
    assert.ok(cmdNames.includes("deep-research"));
    assert.ok(cmdNames.includes("custom-scan"));

    // Hook behavior:
    const hook = capturedConfig.hooks.onUserPromptSubmitted;
    assert.equal(await hook({ prompt: "plain question" }), undefined);
    assert.equal(await hook({ prompt: "mentions `ultracode` in backticks" }), undefined);
    assert.equal(await hook({ prompt: "/ultracode on" }), undefined);

    const kwRes = await hook({ prompt: "ultracode: audit auth" });
    assert.ok(kwRes?.additionalContext);
    assert.match(kwRes.additionalContext, /one-shot `ultracode` keyword trigger/);
    assert.match(kwRes.additionalContext, /custom-scan/);
    assert.equal(runtime.state.enabled, false, "Keyword trigger must not enable persistent session mode");

    // Agent tools: status, set_mode, save, list, delete
    const toolByName = new Map(capturedConfig.tools.map((t) => [t.name, t]));
    const setModeRes = await toolByName.get("ultracode_set_mode").handler({ enabled: true });
    assert.equal(setModeRes.resultType, "success");
    assert.equal(runtime.state.enabled, true);

    const sessionRes = await hook({ prompt: "normal prompt while session mode is ON" });
    assert.match(sessionRes.additionalContext, /session-wide `\/ultracode` mode/);

    // Slash commands remain ignored even when session mode is ON
    assert.equal(await hook({ prompt: "/clear" }), undefined);

    const statusRes = await toolByName.get("ultracode_status").handler({});
    assert.equal(statusRes.resultType, "success");
    const statusJson = JSON.parse(statusRes.textResultForLlm);
    assert.equal(statusJson.enabled, true);
    assert.equal(statusJson.dynamicWorkflowsAvailable, true);
    assert.equal(statusJson.savedWorkflows.length, 1);

    const saveRes = await toolByName.get("ultracode_save_workflow").handler({
      name: "triage-bugs",
      description: "Triage incoming bugs",
      phases: [{ title: "Triage" }],
      runBody: 'async (ctx) => { ctx.phase("Triage"); return { done: true }; }',
      scope: "personal",
    });
    assert.equal(saveRes.resultType, "success");

    const listRes = await toolByName.get("ultracode_list_saved_workflows").handler({});
    assert.equal(listRes.resultType, "success");
    const listJson = JSON.parse(listRes.textResultForLlm);
    assert.equal(listJson.saved.length, 2);

    const delRes = await toolByName.get("ultracode_delete_workflow").handler({
      name: "triage-bugs",
      scope: "personal",
    });
    assert.equal(delRes.resultType, "success");

    // Compatibility mode: older CLI (e.g. 1.0.109) without defineWorkflow
    let legacyConfig = null;
    const legacyRuntime = await startUltracodeExtension({
      sdk: {
        joinSession: async (cfg) => {
          legacyConfig = cfg;
          return { log: async () => {} };
        },
      },
      cwd: tempRoot,
      personalDir,
    });
    assert.equal(legacyRuntime.dynamicWorkflowsAvailable, false);
    assert.equal("workflows" in legacyConfig, false);
    assert.equal(legacyConfig.tools.length, 5);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("bundled workflows validate cleanly against real Copilot SDK defineWorkflow when present", async (t) => {
  const sdkPath = "/tmp/.mount_GitHubikhaLO/usr/lib/GitHub Copilot/copilot-sdk/extension.js";
  try {
    await access(sdkPath);
  } catch {
    t.skip("Local mounted Copilot SDK not present");
    return;
  }

  const realSdk = await import(pathToFileURL(sdkPath).href);
  assert.equal(typeof realSdk.defineWorkflow, "function");

  const { createBundledWorkflowHandles } = await import(
    "../extensions/ultracode/lib/bundled-workflows.mjs"
  );
  const handles = createBundledWorkflowHandles(realSdk.defineWorkflow);
  assert.equal(handles.length, 4);
  for (const handle of handles) {
    assert.ok(handle.meta.name);
    assert.ok(handle.meta.phases.length >= 2);
  }
});
