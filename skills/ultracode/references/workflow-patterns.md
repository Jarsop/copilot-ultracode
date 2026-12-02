# Copilot Ultracode — Dynamic Workflow Patterns

Concrete, copy-ready patterns for Copilot's Dynamic Workflows API (SDK `1.0.115-7+`). Every `options.schema` below uses an object root, `additionalProperties: false` on every object, and all properties listed in `required` to enable provider-native structured output on supported routes.

---

## 1. Multi-Stage Per-Item Pipeline (No Barrier Latency)

Use `ctx.pipeline` whenever each item moves through independent stages (e.g., audit -> adversarial verify). Fast items finish verification while slow items are still auditing.

```js
export const meta = {
  name: "audit-pipeline",
  description: "Audit files and adversarially verify candidate findings. args: { files: string[] }",
  phases: [
    { title: "Audit & Verify", detail: "Audit each file and verify findings per item" },
    { title: "Rank", detail: "Deduplicate and rank confirmed findings" },
  ],
  argsSchema: {
    type: "object",
    required: ["files"],
    properties: {
      files: { type: "array", items: { type: "string" } },
    },
  },
};

export const run = async (ctx) => {
  const files = Array.isArray(ctx.args?.files) ? ctx.args.files : [];
  if (files.length === 0) return { findings: [] };

  const candidateSchema = {
    type: "object",
    additionalProperties: false,
    required: ["findings"],
    properties: {
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["severity", "title", "location", "evidence"],
          properties: {
            severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
            title: { type: "string" },
            location: { type: "string" },
            evidence: { type: "string" },
          },
        },
      },
    },
  };

  ctx.phase("Audit & Verify");
  const verifiedPerFile = await ctx.pipeline(
    files,
    async (file, _item, index) =>
      ctx.agent(`Audit ${file} for bugs and security issues.`, {
        label: `audit:${index}:${file}`,
        schema: candidateSchema,
      }),
    async (audited, file, index) => {
      if (audited === null || audited.findings.length === 0) {
        return { file, findings: [] };
      }
      const verified = await ctx.agent(
        `Try to disprove each finding in ${file}:\n${JSON.stringify(audited.findings)}`,
        { label: `verify:${index}:${file}`, schema: candidateSchema }
      );
      return verified === null ? null : { file, findings: verified.findings };
    }
  );

  ctx.phase("Rank");
  const confirmed = verifiedPerFile
    .filter((entry) => entry !== null)
    .flatMap((entry) => entry.findings.map((f) => ({ file: entry.file, ...f })));

  ctx.log(`Confirmed ${confirmed.length} findings across ${files.length} files.`);
  return { findings: confirmed };
};

export default { meta, run };
```

---

## 2. Parallel Fan-Out / Fan-In (True Barrier)

Use `ctx.parallel` when the next phase needs every result at once (global merge, ranking, or cross-comparison).

```js
const reviewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["file", "findings"],
  properties: {
    file: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "location", "title", "detail"],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          location: { type: "string" },
          title: { type: "string" },
          detail: { type: "string" },
        },
      },
    },
  },
};

ctx.phase("Review");
const reviews = await ctx.parallel(
  files.map((file, i) => () =>
    ctx.agent(`Review ${file} for regressions and edge cases.`, {
      label: `review:${i}:${file}`,
      schema: reviewSchema,
    })
  )
);

ctx.phase("Merge");
const valid = reviews.filter((r) => r !== null);
const report = await ctx.agent(
  `Merge and deduplicate these reviews into one ranked report:\n${JSON.stringify(valid)}`,
  { label: "merge:report" }
);
```

---

## 3. Adversarial Research Verification (`verified` / `unverified` / `refuted`)

Keep missing evidence separate from refutation:

```js
const verdictSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["claim", "status", "rationale", "sources"],
        properties: {
          claim: { type: "string" },
          status: { type: "string", enum: ["verified", "unverified", "refuted"] },
          rationale: { type: "string" },
          sources: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};
```

Verification rules:
- `"verified"`: confirmed by primary source or direct tool evidence.
- `"unverified"`: evidence missing, ambiguous, or inaccessible.
- `"refuted"`: direct contradicting primary evidence found.

---

## 4. Iterative Convergence Loop with 2-Round Stagnation Guard

Include a stagnation exit so an unfixable failure stops after 2 consecutive no-progress rounds:

```js
const fixRoundSchema = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "failureCount", "signature", "madeChanges", "summary"],
  properties: {
    passed: { type: "boolean" },
    failureCount: { type: "integer" },
    signature: { type: "string" },
    madeChanges: { type: "boolean" },
    summary: { type: "string" },
  },
};

let noProgressStreak = 0;
let prevFailures = baseline.failureCount;
let prevSignature = baseline.signature;

for (let round = 1; round <= maxRounds; round += 1) {
  const res = await ctx.agent(fixPrompt, {
    label: `fix:round-${round}`,
    schema: fixRoundSchema,
  });

  if (res === null) {
    noProgressStreak += 1;
    if (noProgressStreak >= 2) break;
    continue;
  }

  if (res.passed) {
    return { passed: true, rounds: round, stopReason: "green" };
  }

  const progressed =
    res.failureCount < prevFailures ||
    (res.madeChanges && res.signature !== prevSignature);

  noProgressStreak = progressed ? 0 : noProgressStreak + 1;
  prevFailures = res.failureCount;
  prevSignature = res.signature;

  if (noProgressStreak >= 2) {
    return { passed: false, rounds: round, stopReason: "no_progress" };
  }
}
```

---

## 5. Durable Steps & Top-Level `ctx.pause`

```js
// Journal expensive deterministic computation by versioned key.
const plan = await ctx.step("build-plan-v1", async () => {
  return { files: ["src/a.mjs", "src/b.mjs"] };
});

// Top-level only — call ctx.pause() outside parallel() and pipeline().
await ctx.pause("approve-before-applying");

// On resume, build-plan-v1 replays from the journal and execution continues here.
ctx.phase("Apply");
```

---

## 6. Saved Workflow Module Template

Save in `~/.copilot/workflows/<name>.mjs` (personal, auto-loaded) or `<repo>/.copilot/workflows/<name>.mjs` (project — opt-in via `/workflows trust`, overrides personal). Match the filename stem to `meta.name`.

```js
// ~/.copilot/workflows/release-check.mjs
export const meta = {
  name: "release-check",
  description: "Verify changelog, tests, and version tags before release. args: { version: string }",
  phases: [
    { title: "Check", detail: "Verify release prerequisites in parallel" },
    { title: "Summarize", detail: "Produce go/no-go checklist" },
  ],
  argsSchema: {
    type: "object",
    required: ["version"],
    properties: {
      version: { type: "string" },
    },
  },
};

export const run = async (ctx) => {
  const version = String(ctx.args?.version || "").trim();
  if (!version) throw new Error("version is required");

  ctx.phase("Check");
  const checks = await ctx.parallel([
    () => ctx.agent(`Check CHANGELOG for ${version}`, { label: "check:changelog" }),
    () => ctx.agent(`Run test suite for ${version}`, { label: "check:tests" }),
  ]);

  ctx.phase("Summarize");
  return {
    version,
    results: checks.filter((c) => c !== null),
  };
};

export default { meta, run };
```

After saving (and running `/workflows trust` for project scope), reload extensions (`extensions_reload`) or restart Copilot CLI / Desktop to invoke via `/release-check 1.2.0`, `/workflows run release-check {"version":"1.2.0"}`, or `run_dynamic_workflow({ name: "release-check", args: { version: "1.2.0" } })`.
