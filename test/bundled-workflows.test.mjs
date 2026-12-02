import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as bundledModule from "../extensions/ultracode/lib/bundled-workflows.mjs";
import {
  BUNDLED_WORKFLOW_DEFINITIONS,
  createBundledWorkflowHandles,
  deepResearchDefinition,
} from "../extensions/ultracode/lib/bundled-workflows.mjs";
import { buildUltracodeContext } from "../extensions/ultracode/lib/prompt-guidance.mjs";
import { validateWorkflowDefinition } from "../extensions/ultracode/lib/saved-workflows.mjs";

const NATIVE_SCHEMA_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "description",
  "title",
]);

const NATIVE_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function assertNativeStructuredOutputSchema(schema, at = "schema", isRoot = true) {
  assert.ok(
    schema && typeof schema === "object" && !Array.isArray(schema),
    `${at} must be a JSON object schema`
  );
  if (isRoot) {
    assert.equal(schema.type, "object", `${at} root must have type "object"`);
  }
  assert.ok(
    typeof schema.type === "string" && NATIVE_SCHEMA_TYPES.has(schema.type),
    `${at}.type must be a simple native type`
  );
  for (const key of Object.keys(schema)) {
    assert.ok(
      NATIVE_SCHEMA_KEYWORDS.has(key),
      `${at}.${key} is outside the native structured-output schema subset`
    );
  }
  if (schema.type === "object") {
    assert.equal(
      schema.additionalProperties,
      false,
      `${at} must declare additionalProperties: false`
    );
    assert.ok(
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties),
      `${at}.properties must be a non-empty object`
    );
    const propKeys = Object.keys(schema.properties);
    assert.ok(propKeys.length > 0, `${at}.properties must not be empty`);
    assert.ok(Array.isArray(schema.required), `${at}.required must be an array`);
    const requiredSet = new Set(schema.required);
    assert.equal(
      requiredSet.size,
      propKeys.length,
      `${at}.required must list every property key (${propKeys.join(", ")})`
    );
    for (const key of propKeys) {
      assert.ok(requiredSet.has(key), `${at}.required is missing property "${key}"`);
      assertNativeStructuredOutputSchema(schema.properties[key], `${at}.properties.${key}`, false);
    }
  } else if (schema.type === "array") {
    assertNativeStructuredOutputSchema(schema.items, `${at}.items`, false);
  }
}

async function resolveMountedCopilotSdk() {
  let entries = [];
  try {
    entries = await readdir("/tmp");
  } catch {
    return null;
  }
  const foundPaths = [];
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
      foundPaths.push(candidate);
    } catch {
      // Try next mount
    }
  }
  for (const candidate of foundPaths) {
    const mod = await import(pathToFileURL(candidate).href);
    const defineWorkflow =
      typeof mod.defineWorkflow === "function"
        ? mod.defineWorkflow
        : typeof mod.default?.defineWorkflow === "function"
          ? mod.default.defineWorkflow
          : null;
    if (defineWorkflow) {
      return { sdkPath: candidate, defineWorkflow };
    }
  }
  if (foundPaths.length > 0) {
    const mod = await import(pathToFileURL(foundPaths[0]).href);
    return { sdkPath: foundPaths[0], defineWorkflow: null, exportKeys: Object.keys(mod) };
  }
  return null;
}

function createMockWorkflowContext(def, args, agentResponder) {
  const declaredPhases = new Set(def.meta.phases.map((p) => p.title));
  const phaseHistory = [];
  const logs = [];
  const agentCalls = [];
  const memo = new Map();
  let inConcurrent = 0;

  return {
    phaseHistory,
    logs,
    agentCalls,
    ctx: {
      runId: "test-run-1",
      args,
      agents: {},
      signal: new AbortController().signal,
      phase(title) {
        assert.equal(
          inConcurrent,
          0,
          `ctx.phase("${title}") must not be called inside parallel/pipeline`
        );
        assert.ok(declaredPhases.has(title), `Undeclared phase title "${title}"`);
        phaseHistory.push(title);
      },
      log(message) {
        logs.push(message);
      },
      async step(_key, producer) {
        return await producer();
      },
      async agent(prompt, options = {}) {
        const key = JSON.stringify({ prompt, options });
        if (memo.has(key)) {
          return memo.get(key);
        }
        assert.ok(
          typeof options.label === "string" && options.label.length > 0,
          `Expected unique non-empty label on ctx.agent call in ${def.meta.name}`
        );
        agentCalls.push({ prompt, options });
        const result = await agentResponder(prompt, options);
        memo.set(key, result);
        return result;
      },
      async parallel(thunks) {
        inConcurrent += 1;
        try {
          return await Promise.all(
            thunks.map(async (fn) => {
              try {
                return await fn();
              } catch {
                return null;
              }
            })
          );
        } finally {
          inConcurrent -= 1;
        }
      },
      async pipeline(items, ...stages) {
        inConcurrent += 1;
        try {
          return await Promise.all(
            items.map(async (item, index) => {
              let current = item;
              for (const stage of stages) {
                try {
                  current = await stage(current, item, index);
                } catch {
                  return null;
                }
              }
              return current;
            })
          );
        } finally {
          inConcurrent -= 1;
        }
      },
    },
  };
}

test("only deep-research is bundled, passes validation, and omits guessed meta.limits", () => {
  assert.equal(BUNDLED_WORKFLOW_DEFINITIONS.length, 1);
  assert.equal(BUNDLED_WORKFLOW_DEFINITIONS[0], deepResearchDefinition);
  assert.equal(deepResearchDefinition.meta.name, "deep-research");
  assert.equal("auditAndVerifyDefinition" in bundledModule, false);
  assert.equal("parallelReviewDefinition" in bundledModule, false);
  assert.equal("fixUntilGreenDefinition" in bundledModule, false);

  const check = validateWorkflowDefinition(deepResearchDefinition);
  assert.equal(check.valid, true, check.error);
  assert.equal(deepResearchDefinition.meta.limits, undefined);
});

test("deep-research separates verified/unverified/refuted claims, handles null agents, and uses native structured output schemas", async () => {
  const { ctx, phaseHistory, agentCalls } = createMockWorkflowContext(
    deepResearchDefinition,
    { question: "How does Copilot Dynamic Workflows handle memoization?", maxAngles: 2 },
    async (_prompt, { label }) => {
      if (label === "decompose:angles") {
        return { angles: ["SDK memoization", "Resume journaling", "Extra angle to cap"] };
      }
      if (label === "research:0") {
        return {
          angle: "SDK memoization",
          claims: [
            { claim: "Identical agent calls memoize", evidence: "docs/workflows.md", sources: ["docs/workflows.md"] },
            { claim: "Hidden unverified detail", evidence: "unclear", sources: [] },
            { claim: "Calls never cache", evidence: "rumor", sources: [] },
          ],
        };
      }
      if (label === "research:1") {
        return null;
      }
      if (label === "verify:0") {
        return {
          angle: "SDK memoization",
          verdicts: [
            { claim: "Identical agent calls memoize", status: "verified", rationale: "Confirmed", sources: ["docs/workflows.md"] },
            { claim: "Hidden unverified detail", status: "unverified", rationale: "No source", sources: [] },
            { claim: "Calls never cache", status: "refuted", rationale: "Contradicted by docs", sources: ["docs/workflows.md"] },
          ],
        };
      }
      if (label === "synthesize:report") {
        return "# Cited Report\nAll verified findings.";
      }
      throw new Error(`Unexpected label: ${label}`);
    }
  );

  const result = await deepResearchDefinition.run(ctx);
  assert.deepEqual(phaseHistory, ["Decompose", "Research & Verify", "Synthesize"]);
  assert.equal(result.angles.length, 2);
  assert.equal(result.verifiedAnglesCount, 1);
  assert.equal(result.verifiedClaims.length, 1);
  assert.equal(result.unverifiedClaims.length, 1);
  assert.equal(result.refutedClaims.length, 1);
  assert.match(result.report, /Cited Report/);

  const labels = agentCalls.map((c) => c.options.label);
  assert.equal(new Set(labels).size, labels.length);

  const schemaCalls = agentCalls.filter((c) => c.options.schema !== undefined);
  assert.ok(schemaCalls.length >= 3, "Expected decompose, research, and verify schema calls");
  for (const call of schemaCalls) {
    assertNativeStructuredOutputSchema(call.options.schema, `schema(${call.options.label})`);
  }
});

test("buildUltracodeContext emits concise guidance (<20 lines) with workflow listings and optional xhigh", () => {
  const ctx = buildUltracodeContext({
    reason: "keyword",
    state: { reasoningEffortRequested: "xhigh" },
    bundledWorkflowNames: ["deep-research"],
    savedWorkflowNames: ["custom-scan"],
    dynamicWorkflowsAvailable: true,
  });
  const lines = ctx.split("\n");
  assert.ok(lines.length < 20, `Expected <20 lines, got ${lines.length}`);
  assert.match(ctx, /one-shot `ultracode` keyword trigger/);
  assert.match(ctx, /deep-research/);
  assert.match(ctx, /custom-scan/);
  assert.match(ctx, /dynamic_workflows_manage\(\{ operation: "guide" \}\)/);
  assert.match(ctx, /ultracode_save_workflow/);
  assert.match(ctx, /`xhigh`/);

  const fallback = buildUltracodeContext({
    reason: "session",
    state: {},
    dynamicWorkflowsAvailable: false,
  });
  assert.match(fallback, /session-wide `\/ultracode` mode/);
  assert.doesNotMatch(fallback, /`xhigh`/);
  assert.match(fallback, /standard subagents/);
});

test("bundled workflows validate cleanly against real Copilot SDK defineWorkflow when present", async (t) => {
  const resolved = await resolveMountedCopilotSdk();
  if (!resolved) {
    t.skip("Local mounted Copilot SDK not present");
    return;
  }

  assert.equal(
    typeof resolved.defineWorkflow,
    "function",
    `Expected defineWorkflow function in ${resolved.sdkPath} (exports: ${(resolved.exportKeys || []).join(", ")})`
  );

  const handles = createBundledWorkflowHandles(resolved.defineWorkflow);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].meta.name, "deep-research");
  assert.equal(handles[0].meta.phases.length, 3);
});
