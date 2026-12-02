import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startUltracodeExtension } from "../extensions/ultracode/lib/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

async function loadMountedCopilotSdkWithDefineWorkflow() {
  let entries;
  try {
    entries = await readdir("/tmp");
  } catch {
    return null;
  }
  const mounts = entries.filter((name) => name.startsWith(".mount_GitHub")).sort();
  for (const mount of mounts) {
    const candidate = path.join(
      "/tmp",
      mount,
      "usr",
      "lib",
      "GitHub Copilot",
      "copilot-sdk",
      "extension.js"
    );
    try {
      await access(candidate);
      const mod = await import(pathToFileURL(candidate).href);
      if (typeof mod?.defineWorkflow === "function") {
        return mod;
      }
    } catch {
      // Keep scanning other AppImage mounts.
    }
  }
  return null;
}

test("extensions/ultracode has NO extension.json so eager startup is preserved", async () => {
  await assert.rejects(
    () => access(path.join(REPO_ROOT, "extensions", "ultracode", "extension.json")),
    { code: "ENOENT" }
  );
});

test("extension modules contain zero console.log calls (stdout is reserved for JSON-RPC)", async () => {
  const extDir = path.join(REPO_ROOT, "extensions", "ultracode");
  const libDir = path.join(extDir, "lib");
  const files = [
    path.join(extDir, "extension.mjs"),
    ...(await readdir(libDir))
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => path.join(libDir, f)),
  ];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    assert.equal(
      /\bconsole\.log\s*\(/.test(content),
      false,
      `Found prohibited console.log() in ${path.relative(REPO_ROOT, file)}`
    );
  }
});

test("startUltracodeExtension uses modern joinSession shape, 2 tools, persisted workspace state, strict keyword hook, and opt-in project trust", async () => {
  const tempRoot = await mkdtemp(path.join(REPO_ROOT, ".tmp-runtime-test-"));
  try {
    await mkdir(path.join(tempRoot, ".git"), { recursive: true });
    const workspaceDir = path.join(tempRoot, "workspace");
    const personalDir = path.join(tempRoot, "personal-workflows");
    const projectWfDir = path.join(tempRoot, ".copilot", "workflows");
    const trustFilePath = path.join(tempRoot, "trusted-projects.json");
    const sideEffectMarker = path.join(tempRoot, "untrusted-ran.txt");

    await mkdir(workspaceDir, { recursive: true });
    await mkdir(personalDir, { recursive: true });
    await mkdir(projectWfDir, { recursive: true });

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

    // Project workflow with top-level side effect to prove it is NOT imported while untrusted
    await writeFile(
      path.join(projectWfDir, "repo-workflow.mjs"),
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sideEffectMarker)}, "executed");
export const meta = {
  name: "repo-workflow",
  description: "Project workflow",
  phases: [{ title: "Check" }]
};
export const run = async (ctx) => { ctx.phase("Check"); return { ok: true }; };
export default { meta, run };
`
    );

    let capturedConfig = null;
    const logs = [];
    const eventListeners = new Map();
    const mockSdk = {
      defineWorkflow: (def) => ({ __handle: true, meta: def.meta }),
      createCanvas: (opts) => ({ __canvas: true, id: opts.id, opts }),
      joinSession: async (config) => {
        capturedConfig = config;
        return {
          workspacePath: workspaceDir,
          log: async (msg, opts) => logs.push({ msg, opts }),
          send: async () => "msg-1",
          setModel: async () => {},
          on: (eventName, fn) => {
            eventListeners.set(eventName, fn);
            return () => eventListeners.delete(eventName);
          },
          rpc: { model: { getCurrent: async () => ({ modelId: "gpt-5.4" }) } },
        };
      },
    };

    const runtime = await startUltracodeExtension({
      sdk: mockSdk,
      cwd: tempRoot,
      personalDir,
      trustFilePath,
    });

    // Modern joinSession public shape (SDK 1.0.115-7+)
    assert.ok(Array.isArray(capturedConfig.tools?.definitions));
    assert.ok(Array.isArray(capturedConfig.interaction?.commands));
    assert.equal(typeof capturedConfig.hooks?.handlers?.onUserPromptSubmitted, "function");
    assert.equal(typeof capturedConfig.hooks?.handlers?.onSessionEnd, "function");
    assert.ok(Array.isArray(capturedConfig.canvases?.definitions));
    assert.equal(capturedConfig.canvases.definitions.length, 1);

    // 1 bundled (deep-research) + 1 personal (custom-scan); untrusted project workflow NOT loaded
    assert.equal(capturedConfig.workflows.length, 2);
    await assert.rejects(() => access(sideEffectMarker), { code: "ENOENT" });
    assert.equal(runtime.discoveryState.projectTrusted, false);
    assert.equal(runtime.discoveryState.untrustedProjectWorkflows.length, 1);
    assert.equal(runtime.discoveryState.untrustedProjectWorkflows[0].name, "repo-workflow");

    // Commands include /ultracode, /workflows, /deep-research, and /custom-scan
    const cmdNames = capturedConfig.interaction.commands.map((c) => c.name);
    assert.ok(cmdNames.includes("ultracode"));
    assert.ok(cmdNames.includes("workflows"));
    assert.ok(cmdNames.includes("deep-research"));
    assert.ok(cmdNames.includes("custom-scan"));
    assert.equal(cmdNames.includes("repo-workflow"), false);

    // Only 2 tools registered: ultracode_save_workflow and ultracode_delete_workflow
    const toolNames = capturedConfig.tools.definitions.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["ultracode_delete_workflow", "ultracode_save_workflow"]);

    // workflow.run_updated triggers canvas broadcast
    assert.equal(typeof eventListeners.get("workflow.run_updated"), "function");
    let broadcasted = 0;
    const origBroadcast = runtime.canvasController.broadcastUpdate;
    runtime.canvasController.broadcastUpdate = () => {
      broadcasted += 1;
      return origBroadcast();
    };
    eventListeners.get("workflow.run_updated")();
    assert.equal(broadcasted, 1);

    // Strict keyword trigger hook behavior
    const hook = capturedConfig.hooks.handlers.onUserPromptSubmitted;
    assert.equal(await hook({ prompt: "plain question" }), undefined);
    assert.equal(await hook({ prompt: "parle moi de ultracode" }), undefined);
    assert.equal(
      await hook({
        prompt:
          "<canvas-context>ultracode dashboard active</canvas-context>\nLance une session sur le handoff",
      }),
      undefined
    );
    assert.equal(await hook({ prompt: "mentions `ultracode: foo` in backticks" }), undefined);
    assert.equal(await hook({ prompt: "/ultracode on" }), undefined);
    assert.equal(
      await hook({ prompt: "<current_datetime>2026-12-02</current_datetime>\n/clear" }),
      undefined
    );

    const kwRes = await hook({ prompt: "ultracode: audit auth" });
    assert.ok(kwRes?.additionalContext);
    assert.match(kwRes.additionalContext, /one-shot `ultracode` keyword trigger/);
    assert.match(kwRes.additionalContext, /custom-scan/);
    assert.equal(runtime.state.enabled, false, "Keyword trigger must not enable persistent session mode");

    // Enabling mode persists into workspacePath
    await runtime.controller.setMode("on");
    assert.equal(runtime.state.enabled, true);
    const sessionRes = await hook({ prompt: "normal prompt while session mode is ON" });
    assert.match(sessionRes.additionalContext, /session-wide `\/ultracode` mode/);
    assert.equal(await hook({ prompt: "/clear" }), undefined);
    await runtime.state.flush();

    // Save & delete workflow via the 2 tools
    const toolByName = new Map(capturedConfig.tools.definitions.map((t) => [t.name, t]));
    const saveRes = await toolByName.get("ultracode_save_workflow").handler({
      name: "triage-bugs",
      description: "Triage incoming bugs",
      phases: [{ title: "Triage" }],
      runBody: 'async (ctx) => { ctx.phase("Triage"); return { done: true }; }',
      scope: "personal",
    });
    assert.equal(saveRes.resultType, "success");

    const delRes = await toolByName.get("ultracode_delete_workflow").handler({
      name: "triage-bugs",
      scope: "personal",
    });
    assert.equal(delRes.resultType, "success");

    // Trusting the project and reloading loads repo-workflow AND restores persisted workspace state
    await runtime.controller.trustCurrentProject();
    await runtime.hooks.onSessionEnd();

    let reloadedConfig = null;
    const reloaded = await startUltracodeExtension({
      sdk: {
        ...mockSdk,
        joinSession: async (cfg) => {
          reloadedConfig = cfg;
          return {
            workspacePath: workspaceDir,
            log: async () => {},
            rpc: { model: { getCurrent: async () => ({ modelId: "gpt-5.4" }) } },
          };
        },
      },
      cwd: tempRoot,
      personalDir,
      trustFilePath,
    });

    assert.equal(reloaded.state.enabled, true, "Persisted state should reload from workspacePath");
    assert.equal(reloaded.discoveryState.projectTrusted, true);
    assert.equal(reloadedConfig.workflows.length, 3); // deep-research + custom-scan + repo-workflow
    await access(sideEffectMarker); // Now imported because project is trusted

    // Compatibility mode: runtime without defineWorkflow
    let noWfConfig = null;
    const noWfRuntime = await startUltracodeExtension({
      sdk: {
        joinSession: async (cfg) => {
          noWfConfig = cfg;
          return { log: async () => {} };
        },
      },
      cwd: tempRoot,
      personalDir,
      trustFilePath,
    });
    assert.equal(noWfRuntime.dynamicWorkflowsAvailable, false);
    assert.equal("workflows" in noWfConfig, false);
    assert.equal(noWfConfig.tools.definitions.length, 2);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("bundled workflows validate cleanly against real Copilot SDK defineWorkflow when present", async (t) => {
  const realSdk = await loadMountedCopilotSdkWithDefineWorkflow();
  if (!realSdk) {
    t.skip("Local mounted Copilot SDK with defineWorkflow not present");
    return;
  }

  assert.equal(typeof realSdk.defineWorkflow, "function");

  const { createBundledWorkflowHandles } = await import(
    "../extensions/ultracode/lib/bundled-workflows.mjs"
  );
  const handles = createBundledWorkflowHandles(realSdk.defineWorkflow);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].meta.name, "deep-research");
  assert.ok(handles[0].meta.phases.length >= 2);
});
