import test from "node:test";
import assert from "node:assert/strict";
import {
  auditAndVerifyDefinition,
  BUNDLED_WORKFLOW_DEFINITIONS,
  deepResearchDefinition,
  fixUntilGreenDefinition,
  parallelReviewDefinition,
} from "../extensions/ultracode/lib/bundled-workflows.mjs";
import { validateWorkflowDefinition } from "../extensions/ultracode/lib/saved-workflows.mjs";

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

test("all bundled workflow definitions pass strict validation and omit guessed meta.limits", () => {
  assert.equal(BUNDLED_WORKFLOW_DEFINITIONS.length, 4);
  for (const def of BUNDLED_WORKFLOW_DEFINITIONS) {
    const check = validateWorkflowDefinition(def);
    assert.equal(check.valid, true, `${def.meta.name}: ${check.error}`);
    assert.equal(def.meta.limits, undefined, `${def.meta.name} must not declare guessed meta.limits`);
  }
});

test("deep-research separates verified, unverified, and refuted claims and handles null agents", async () => {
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
          ],
        };
      }
      if (label === "research:1") {
        return null; // Simulate failed subagent
      }
      if (label === "verify:0") {
        return {
          angle: "SDK memoization",
          verdicts: [
            { claim: "Identical agent calls memoize", status: "verified", rationale: "Confirmed", sources: ["docs/workflows.md"] },
            { claim: "Hidden unverified detail", status: "unverified", rationale: "No source", sources: [] },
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
  assert.equal(result.refutedClaims.length, 0);
  assert.match(result.report, /Cited Report/);

  // Every agent call must have a distinct label
  const labels = agentCalls.map((c) => c.options.label);
  assert.equal(new Set(labels).size, labels.length);
});

test("audit-and-verify pipelines audit -> adversarial verify, deduplicates, and ranks by severity", async () => {
  const { ctx, phaseHistory } = createMockWorkflowContext(
    auditAndVerifyDefinition,
    { files: ["src/a.mjs", "src/b.mjs"] },
    async (_prompt, { label }) => {
      if (label.startsWith("audit:0:")) {
        return {
          file: "src/a.mjs",
          findings: [
            { severity: "low", title: "Minor leak", location: "L10", evidence: "x", impact: "low" },
            { severity: "critical", title: "SQL injection", location: "L42", evidence: "y", impact: "rce" },
          ],
        };
      }
      if (label.startsWith("audit:1:")) {
        return { file: "src/b.mjs", findings: [] };
      }
      if (label.startsWith("verify:0:")) {
        return {
          file: "src/a.mjs",
          confirmed: [
            { severity: "low", title: "Minor leak", location: "L10", evidence: "x", impact: "low", verification: "ok" },
            { severity: "critical", title: "SQL injection", location: "L42", evidence: "y", impact: "rce", verification: "confirmed" },
            { severity: "critical", title: "SQL injection", location: "L42", evidence: "y", impact: "rce", verification: "dup" },
          ],
          rejected: [{ title: "False alarm", reason: "Guarded upstream" }],
        };
      }
      throw new Error(`Unexpected label: ${label}`);
    }
  );

  const result = await auditAndVerifyDefinition.run(ctx);
  assert.deepEqual(phaseHistory, ["Discover", "Audit & Verify", "Rank & Report"]);
  assert.equal(result.confirmedCount, 2);
  assert.equal(result.rejectedCount, 1);
  assert.equal(result.findings[0].severity, "critical");
  assert.equal(result.findings[1].severity, "low");
});

test("parallel-review handles null per-file results and merges findings", async () => {
  const { ctx, phaseHistory } = createMockWorkflowContext(
    parallelReviewDefinition,
    { files: ["a.mjs", "b.mjs"] },
    async (_prompt, { label }) => {
      if (label === "review:0:a.mjs") {
        return {
          file: "a.mjs",
          findings: [
            { severity: "high", location: "L12", title: "Null deref", detail: "d", suggestion: "s" },
          ],
        };
      }
      if (label === "review:1:b.mjs") {
        return null;
      }
      if (label === "merge:report") {
        return "Merged review report";
      }
      throw new Error(`Unexpected label: ${label}`);
    }
  );

  const result = await parallelReviewDefinition.run(ctx);
  assert.deepEqual(phaseHistory, ["Discover", "Review", "Merge"]);
  assert.equal(result.reviewedFilesCount, 1);
  assert.equal(result.failedFilesCount, 1);
  assert.equal(result.findingsCount, 1);
  assert.equal(result.report, "Merged review report");
});

test("fix-until-green stops when green and stops after 2 consecutive rounds of no progress", async () => {
  // Case 1: Fixes and turns green on round 2
  const greenRun = createMockWorkflowContext(
    fixUntilGreenDefinition,
    { command: "npm test", maxRounds: 5 },
    async (_prompt, { label }) => {
      if (label === "check:round-0") {
        return { passed: false, failureCount: 3, signature: "fail-a,fail-b,fail-c", summary: "3 failed" };
      }
      if (label === "fix:round-1") {
        return {
          passed: false,
          failureCount: 1,
          signature: "fail-c",
          madeChanges: true,
          changesSummary: "fixed a and b",
          summary: "1 failed",
        };
      }
      if (label === "fix:round-2") {
        return {
          passed: true,
          failureCount: 0,
          signature: "",
          madeChanges: true,
          changesSummary: "fixed c",
          summary: "all passed",
        };
      }
      throw new Error(`Unexpected label: ${label}`);
    }
  );
  const resGreen = await fixUntilGreenDefinition.run(greenRun.ctx);
  assert.equal(resGreen.passed, true);
  assert.equal(resGreen.rounds, 2);
  assert.equal(resGreen.stopReason, "green");

  // Case 2: 2 consecutive rounds with no progress stop early even with maxRounds=6
  const stuckRun = createMockWorkflowContext(
    fixUntilGreenDefinition,
    { command: "npm test", maxRounds: 6 },
    async (_prompt, { label }) => {
      if (label === "check:round-0") {
        return { passed: false, failureCount: 2, signature: "err-x", summary: "2 failed" };
      }
      return {
        passed: false,
        failureCount: 2,
        signature: "err-x",
        madeChanges: false,
        changesSummary: "no change",
        summary: "still 2 failed",
      };
    }
  );
  const resStuck = await fixUntilGreenDefinition.run(stuckRun.ctx);
  assert.equal(resStuck.passed, false);
  assert.equal(resStuck.rounds, 2);
  assert.equal(resStuck.stopReason, "no_progress");
});
