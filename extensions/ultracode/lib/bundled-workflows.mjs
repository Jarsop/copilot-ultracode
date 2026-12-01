const SEVERITY_ORDER = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const ANGLES_SCHEMA = {
  type: "object",
  required: ["angles"],
  properties: {
    angles: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const RESEARCH_CLAIMS_SCHEMA = {
  type: "object",
  required: ["angle", "claims"],
  properties: {
    angle: { type: "string" },
    claims: {
      type: "array",
      items: {
        type: "object",
        required: ["claim", "evidence", "sources"],
        properties: {
          claim: { type: "string" },
          evidence: { type: "string" },
          sources: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
    },
  },
};

const VERIFIED_CLAIMS_SCHEMA = {
  type: "object",
  required: ["angle", "verdicts"],
  properties: {
    angle: { type: "string" },
    verdicts: {
      type: "array",
      items: {
        type: "object",
        required: ["claim", "status", "rationale", "sources"],
        properties: {
          claim: { type: "string" },
          status: {
            type: "string",
            enum: ["verified", "unverified", "refuted"],
          },
          rationale: { type: "string" },
          sources: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
    },
  },
};

const FILE_LIST_SCHEMA = {
  type: "object",
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const CANDIDATE_FINDINGS_SCHEMA = {
  type: "object",
  required: ["file", "findings"],
  properties: {
    file: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "title", "location", "evidence", "impact"],
        properties: {
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
          title: { type: "string" },
          location: { type: "string" },
          evidence: { type: "string" },
          impact: { type: "string" },
        },
      },
    },
  },
};

const VERIFIED_FINDINGS_SCHEMA = {
  type: "object",
  required: ["file", "confirmed", "rejected"],
  properties: {
    file: { type: "string" },
    confirmed: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "title", "location", "evidence", "impact", "verification"],
        properties: {
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
          title: { type: "string" },
          location: { type: "string" },
          evidence: { type: "string" },
          impact: { type: "string" },
          verification: { type: "string" },
        },
      },
    },
    rejected: {
      type: "array",
      items: {
        type: "object",
        required: ["title", "reason"],
        properties: {
          title: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
};

const FILE_REVIEW_SCHEMA = {
  type: "object",
  required: ["file", "findings"],
  properties: {
    file: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "location", "title", "detail", "suggestion"],
        properties: {
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
          location: { type: "string" },
          title: { type: "string" },
          detail: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
  },
};

const CHECK_RESULT_SCHEMA = {
  type: "object",
  required: ["passed", "failureCount", "signature", "summary"],
  properties: {
    passed: { type: "boolean" },
    failureCount: { type: "integer" },
    signature: { type: "string" },
    summary: { type: "string" },
  },
};

const FIX_ROUND_SCHEMA = {
  type: "object",
  required: ["passed", "failureCount", "signature", "madeChanges", "changesSummary", "summary"],
  properties: {
    passed: { type: "boolean" },
    failureCount: { type: "integer" },
    signature: { type: "string" },
    madeChanges: { type: "boolean" },
    changesSummary: { type: "string" },
    summary: { type: "string" },
  },
};

/**
 * 1. deep-research:
 * Fans out research across distinct angles, gathers & cross-checks sources,
 * adversarially verifies each claim (labeling unverifiable claims as `unverified`
 * rather than `refuted`), and synthesizes a cited report.
 */
export const deepResearchDefinition = {
  meta: {
    name: "deep-research",
    description:
      "Fan out research across distinct angles, cross-check sources, adversarially verify claims (labeling unverifiable claims as unverified rather than refuted), and synthesize a cited report. args: { question: string, angles?: string[], maxAngles?: integer, context?: string }.",
    phases: [
      { title: "Decompose", detail: "Break the research question into distinct angles" },
      {
        title: "Research & Verify",
        detail: "Gather cited claims per angle and adversarially verify each claim",
      },
      { title: "Synthesize", detail: "Synthesize verified findings into a cited report" },
    ],
    argsSchema: {
      type: "object",
      required: ["question"],
      properties: {
        question: { type: "string" },
        angles: { type: "array", items: { type: "string" } },
        maxAngles: { type: "integer" },
        context: { type: "string" },
      },
    },
  },
  run: async (ctx) => {
    const args = ctx.args && typeof ctx.args === "object" ? ctx.args : {};
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) {
      throw new Error('deep-research requires a non-empty string `args.question`.');
    }

    const maxAngles = clampInt(args.maxAngles, 4, 1, 8);
    const extraContext = typeof args.context === "string" ? args.context.trim() : "";

    ctx.phase("Decompose");
    let angles = normalizeStringArray(args.angles);
    if (angles.length === 0) {
      const decomposed = await ctx.agent(
        [
          `Decompose this research question into ${maxAngles} distinct, non-overlapping research angles:`,
          `Question: ${question}`,
          extraContext ? `Context: ${extraContext}` : "",
          "Return concise, concrete angles that can be investigated independently.",
        ]
          .filter(Boolean)
          .join("\n"),
        { label: "decompose:angles", schema: ANGLES_SCHEMA }
      );
      if (decomposed !== null && Array.isArray(decomposed.angles)) {
        angles = normalizeStringArray(decomposed.angles);
      }
    }

    if (angles.length === 0) {
      angles = [
        "Core mechanics, official documentation, and primary sources",
        "Design tradeoffs, alternatives, and ecosystem comparisons",
        "Limitations, edge cases, failure modes, and recent changes",
      ];
    }

    if (angles.length > maxAngles) {
      ctx.log(`Capping research angles from ${angles.length} to ${maxAngles}.`);
      angles = angles.slice(0, maxAngles);
    }

    ctx.phase("Research & Verify");
    const verifiedBundles = await ctx.pipeline(
      angles,
      async (angle, _item, index) => {
        const gathered = await ctx.agent(
          [
            `Research question: ${question}`,
            `Assigned angle: ${angle}`,
            extraContext ? `Context: ${extraContext}` : "",
            "Investigate this angle thoroughly using primary sources, local code/docs, or web tools as appropriate.",
            "Return concrete, falsifiable claims with supporting evidence snippets and explicit source citations (file paths, URLs, or doc names).",
          ]
            .filter(Boolean)
            .join("\n"),
          { label: `research:${index}`, schema: RESEARCH_CLAIMS_SCHEMA }
        );
        return gathered;
      },
      async (gathered, angle, index) => {
        if (gathered === null || !Array.isArray(gathered.claims) || gathered.claims.length === 0) {
          return null;
        }
        const verified = await ctx.agent(
          [
            `You are an independent adversarial verifier checking research claims for:`,
            `Question: ${question}`,
            `Angle: ${angle}`,
            "",
            "Rules:",
            "1. Cross-check every claim against primary sources or direct tool evidence.",
            '2. Label each claim as "verified" ONLY when confirmed by direct evidence.',
            '3. Label a claim as "unverified" when evidence is missing, ambiguous, inaccessible, or insufficient — NEVER label an unverifiable claim as "refuted".',
            '4. Label a claim as "refuted" ONLY when you have direct contradicting evidence.',
            "",
            `Candidate claims JSON:\n${JSON.stringify(gathered.claims, null, 2)}`,
          ].join("\n"),
          { label: `verify:${index}`, schema: VERIFIED_CLAIMS_SCHEMA }
        );
        return verified;
      }
    );

    const validBundles = verifiedBundles.filter((entry) => entry !== null);
    const verifiedClaims = [];
    const unverifiedClaims = [];
    const refutedClaims = [];

    for (const bundle of validBundles) {
      const verdicts = Array.isArray(bundle.verdicts) ? bundle.verdicts : [];
      for (const verdict of verdicts) {
        const item = {
          angle: bundle.angle,
          claim: verdict.claim,
          rationale: verdict.rationale,
          sources: normalizeStringArray(verdict.sources),
        };
        if (verdict.status === "verified") {
          verifiedClaims.push(item);
        } else if (verdict.status === "refuted") {
          refutedClaims.push(item);
        } else {
          unverifiedClaims.push(item);
        }
      }
    }

    ctx.phase("Synthesize");
    const synthesized = await ctx.agent(
      [
        `Synthesize a clear, well-structured Markdown research report answering:`,
        `Question: ${question}`,
        "",
        "Requirements:",
        "- Ground conclusions in the verified claims and include inline source citations.",
        "- Explicitly separate `Verified Findings`, `Unverified / Open Questions` (never frame unverified claims as refuted), and `Refuted Claims` (only if non-empty).",
        "- Be concise and actionable.",
        "",
        `Verified claims (${verifiedClaims.length}):\n${JSON.stringify(verifiedClaims, null, 2)}`,
        `Unverified claims (${unverifiedClaims.length}):\n${JSON.stringify(unverifiedClaims, null, 2)}`,
        `Refuted claims (${refutedClaims.length}):\n${JSON.stringify(refutedClaims, null, 2)}`,
      ].join("\n"),
      { label: "synthesize:report" }
    );

    const report =
      synthesized !== null && typeof synthesized === "string"
        ? synthesized
        : [
            `# Research Summary: ${question}`,
            "",
            `- Angles investigated: ${angles.length} (${validBundles.length} verified)`,
            `- Verified claims: ${verifiedClaims.length}`,
            `- Unverified claims: ${unverifiedClaims.length}`,
            `- Refuted claims: ${refutedClaims.length}`,
          ].join("\n");

    ctx.log(
      `deep-research complete: ${verifiedClaims.length} verified, ${unverifiedClaims.length} unverified, ${refutedClaims.length} refuted.`
    );

    return {
      question,
      angles,
      verifiedAnglesCount: validBundles.length,
      verifiedClaims,
      unverifiedClaims,
      refutedClaims,
      report,
    };
  },
};

/**
 * 2. audit-and-verify:
 * Discovers target files, runs per-file audit + adversarial verification via
 * ctx.pipeline (no barrier between audit and verification), then deduplicates
 * and ranks confirmed findings.
 */
export const auditAndVerifyDefinition = {
  meta: {
    name: "audit-and-verify",
    description:
      "Discover target files, audit each file and adversarially verify candidate findings via ctx.pipeline, then deduplicate and rank confirmed findings. args: { files?: string[], scope?: string, focus?: string, maxFiles?: integer }.",
    phases: [
      { title: "Discover", detail: "Identify target files to audit" },
      { title: "Audit & Verify", detail: "Audit each file and adversarially verify findings" },
      { title: "Rank & Report", detail: "Deduplicate and rank confirmed findings" },
    ],
    argsSchema: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" } },
        scope: { type: "string" },
        focus: { type: "string" },
        maxFiles: { type: "integer" },
      },
    },
  },
  run: async (ctx) => {
    const args = ctx.args && typeof ctx.args === "object" ? ctx.args : {};
    const scope = typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : "current workspace";
    const focus =
      typeof args.focus === "string" && args.focus.trim()
        ? args.focus.trim()
        : "bugs, security vulnerabilities, race conditions, and logic errors";
    const maxFiles = clampInt(args.maxFiles, 20, 1, 100);

    ctx.phase("Discover");
    let files = normalizeStringArray(args.files);
    if (files.length === 0) {
      const discovered = await ctx.agent(
        [
          `List the most relevant source files to audit in ${scope}.`,
          `Audit focus: ${focus}`,
          `Return up to ${maxFiles} concrete file paths (exclude lockfiles, vendored code, and generated build outputs).`,
        ].join("\n"),
        { label: "discover:files", schema: FILE_LIST_SCHEMA }
      );
      if (discovered !== null && Array.isArray(discovered.files)) {
        files = normalizeStringArray(discovered.files);
      }
    }

    if (files.length > maxFiles) {
      ctx.log(`Capping audit file list from ${files.length} to ${maxFiles}.`);
      files = files.slice(0, maxFiles);
    }

    if (files.length === 0) {
      ctx.phase("Rank & Report");
      return {
        auditedFilesCount: 0,
        confirmedCount: 0,
        rejectedCount: 0,
        findings: [],
        summary: "No target files found to audit.",
      };
    }

    ctx.phase("Audit & Verify");
    const pipelineResults = await ctx.pipeline(
      files,
      async (file, _item, index) => {
        return await ctx.agent(
          [
            `Audit file: ${file}`,
            `Focus: ${focus}`,
            "Read the file carefully and report only concrete, high-signal defects with exact line/symbol locations and concrete evidence.",
            "Do not report style nits or speculative issues without evidence.",
          ].join("\n"),
          { label: `audit:${index}:${file}`, schema: CANDIDATE_FINDINGS_SCHEMA }
        );
      },
      async (audited, file, index) => {
        if (audited === null) {
          return null;
        }
        const candidates = Array.isArray(audited.findings) ? audited.findings : [];
        if (candidates.length === 0) {
          return { file, confirmed: [], rejected: [] };
        }
        return await ctx.agent(
          [
            `You are an adversarial verifier reviewing candidate audit findings for ${file}.`,
            "Try to DISPROVE each candidate finding by checking the actual file, callers, tests, and invariants.",
            "Confirm a finding ONLY if you verify the bug/vulnerability is real and reachable; otherwise place it in `rejected` with a clear reason.",
            "",
            `Candidate findings:\n${JSON.stringify(candidates, null, 2)}`,
          ].join("\n"),
          { label: `verify:${index}:${file}`, schema: VERIFIED_FINDINGS_SCHEMA }
        );
      }
    );

    ctx.phase("Rank & Report");
    const aggregated = await ctx.step("dedupe-and-rank-v1", () => {
      const valid = pipelineResults.filter((entry) => entry !== null);
      const seen = new Set();
      const confirmed = [];
      let rejectedCount = 0;

      for (const entry of valid) {
        rejectedCount += Array.isArray(entry.rejected) ? entry.rejected.length : 0;
        for (const item of Array.isArray(entry.confirmed) ? entry.confirmed : []) {
          const dedupeKey = `${entry.file}::${String(item.location || "").toLowerCase()}::${String(item.title || "").toLowerCase()}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          confirmed.push({
            file: entry.file,
            severity: item.severity,
            title: item.title,
            location: item.location,
            evidence: item.evidence,
            impact: item.impact,
            verification: item.verification,
          });
        }
      }

      confirmed.sort((a, b) => {
        const sevA = SEVERITY_ORDER[a.severity] ?? 99;
        const sevB = SEVERITY_ORDER[b.severity] ?? 99;
        if (sevA !== sevB) return sevA - sevB;
        return a.file.localeCompare(b.file);
      });

      return {
        auditedFilesCount: valid.length,
        confirmedCount: confirmed.length,
        rejectedCount,
        findings: confirmed,
      };
    });

    const summary =
      aggregated.confirmedCount === 0
        ? `Audited ${aggregated.auditedFilesCount}/${files.length} files; 0 confirmed findings (${aggregated.rejectedCount} candidate findings disproved).`
        : `Audited ${aggregated.auditedFilesCount}/${files.length} files; ${aggregated.confirmedCount} confirmed findings (${aggregated.rejectedCount} candidate findings disproved).`;

    ctx.log(summary);
    return { ...aggregated, summary };
  },
};

/**
 * 3. parallel-review:
 * Reviews changed or target files concurrently via ctx.parallel, then merges
 * and ranks findings into one concise report.
 */
export const parallelReviewDefinition = {
  meta: {
    name: "parallel-review",
    description:
      "Review changed or target files concurrently via ctx.parallel and merge/rank findings into one concise report. args: { files?: string[], baseRef?: string, focus?: string, maxFiles?: integer }.",
    phases: [
      { title: "Discover", detail: "Determine changed or target files to review" },
      { title: "Review", detail: "Review each file concurrently" },
      { title: "Merge", detail: "Merge and rank findings into one concise report" },
    ],
    argsSchema: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" } },
        baseRef: { type: "string" },
        focus: { type: "string" },
        maxFiles: { type: "integer" },
      },
    },
  },
  run: async (ctx) => {
    const args = ctx.args && typeof ctx.args === "object" ? ctx.args : {};
    const baseRef = typeof args.baseRef === "string" && args.baseRef.trim() ? args.baseRef.trim() : "HEAD";
    const focus =
      typeof args.focus === "string" && args.focus.trim()
        ? args.focus.trim()
        : "correctness, edge cases, regressions, security, and maintainability";
    const maxFiles = clampInt(args.maxFiles, 20, 1, 100);

    ctx.phase("Discover");
    let files = normalizeStringArray(args.files);
    if (files.length === 0) {
      const discovered = await ctx.agent(
        [
          `List changed files in the current workspace (comparing against ${baseRef} and unstaged/staged changes).`,
          `Return up to ${maxFiles} file paths.`,
        ].join("\n"),
        { label: "discover:changed-files", schema: FILE_LIST_SCHEMA }
      );
      if (discovered !== null && Array.isArray(discovered.files)) {
        files = normalizeStringArray(discovered.files);
      }
    }

    if (files.length > maxFiles) {
      ctx.log(`Capping review file list from ${files.length} to ${maxFiles}.`);
      files = files.slice(0, maxFiles);
    }

    if (files.length === 0) {
      ctx.phase("Merge");
      return {
        reviewedFilesCount: 0,
        failedFilesCount: 0,
        findingsCount: 0,
        findings: [],
        report: "No changed or target files found to review.",
      };
    }

    ctx.phase("Review");
    const rawReviews = await ctx.parallel(
      files.map((file, index) => () =>
        ctx.agent(
          [
            `Review file: ${file}`,
            `Base ref: ${baseRef}`,
            `Focus: ${focus}`,
            "Inspect the file (and diff if available). Return only actionable findings with severity, exact location, concise detail, and concrete suggestion.",
          ].join("\n"),
          { label: `review:${index}:${file}`, schema: FILE_REVIEW_SCHEMA }
        )
      )
    );

    ctx.phase("Merge");
    const validReviews = rawReviews.filter((entry) => entry !== null);
    const failedFilesCount = files.length - validReviews.length;

    const findings = [];
    for (const review of validReviews) {
      for (const item of Array.isArray(review.findings) ? review.findings : []) {
        findings.push({
          file: review.file,
          severity: item.severity,
          location: item.location,
          title: item.title,
          detail: item.detail,
          suggestion: item.suggestion,
        });
      }
    }

    findings.sort((a, b) => {
      const sevA = SEVERITY_ORDER[a.severity] ?? 99;
      const sevB = SEVERITY_ORDER[b.severity] ?? 99;
      if (sevA !== sevB) return sevA - sevB;
      return a.file.localeCompare(b.file);
    });

    let report;
    if (findings.length === 0) {
      report = `Reviewed ${validReviews.length}/${files.length} files cleanly — no actionable findings.`;
    } else {
      const merged = await ctx.agent(
        [
          "Merge and deduplicate these per-file code review findings into one concise Markdown review report ranked by severity (critical -> high -> medium -> low).",
          "Keep exact file/line references and concrete fix suggestions. Do not invent new issues.",
          "",
          `Findings JSON:\n${JSON.stringify(findings, null, 2)}`,
        ].join("\n"),
        { label: "merge:report" }
      );
      report =
        merged !== null && typeof merged === "string"
          ? merged
          : `Reviewed ${validReviews.length}/${files.length} files with ${findings.length} ranked findings.`;
    }

    ctx.log(
      `parallel-review complete: ${validReviews.length}/${files.length} files reviewed, ${findings.length} findings.`
    );

    return {
      reviewedFilesCount: validReviews.length,
      failedFilesCount,
      findingsCount: findings.length,
      findings,
      report,
    };
  },
};

/**
 * 4. fix-until-green:
 * Runs a verification command via an agent, diagnoses & fixes failures, and
 * repeats until checks pass or 2 consecutive rounds make no progress.
 */
export const fixUntilGreenDefinition = {
  meta: {
    name: "fix-until-green",
    description:
      "Run a check/test command via an agent, diagnose and fix failures iteratively, and stop when checks pass or 2 consecutive rounds make no progress. args: { command: string, maxRounds?: integer, scope?: string }.",
    phases: [
      { title: "Check", detail: "Run the verification command to establish baseline status" },
      { title: "Iterate", detail: "Diagnose failures, apply targeted fixes, and re-verify" },
      { title: "Summary", detail: "Record final verification status and round history" },
    ],
    argsSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string" },
        maxRounds: { type: "integer" },
        scope: { type: "string" },
      },
    },
  },
  run: async (ctx) => {
    const args = ctx.args && typeof ctx.args === "object" ? ctx.args : {};
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) {
      throw new Error('fix-until-green requires a non-empty string `args.command`.');
    }
    const maxRounds = clampInt(args.maxRounds, 6, 1, 20);
    const scope = typeof args.scope === "string" ? args.scope.trim() : "";

    ctx.phase("Check");
    const baseline = await ctx.agent(
      [
        `Run the verification command: \`${command}\``,
        scope ? `Scope/context: ${scope}` : "",
        "Do NOT edit any files yet. Report whether checks passed, the failure count (0 if passed), a short stable failure signature summarizing the failing tests/errors, and a concise summary.",
      ]
        .filter(Boolean)
        .join("\n"),
      { label: "check:round-0", schema: CHECK_RESULT_SCHEMA }
    );

    if (baseline === null) {
      ctx.phase("Summary");
      return {
        passed: false,
        rounds: 0,
        stopReason: "baseline_failed",
        command,
        history: [],
      };
    }

    const history = [
      {
        round: 0,
        passed: baseline.passed,
        failureCount: baseline.failureCount,
        signature: baseline.signature,
        summary: baseline.summary,
      },
    ];

    if (baseline.passed) {
      ctx.phase("Summary");
      ctx.log(`Verification command \`${command}\` is already green.`);
      return {
        passed: true,
        rounds: 0,
        stopReason: "already_green",
        command,
        history,
      };
    }

    ctx.phase("Iterate");
    let previousFailureCount = baseline.failureCount;
    let previousSignature = baseline.signature;
    let previousSummary = baseline.summary;
    let noProgressStreak = 0;
    let passed = false;
    let stopReason = "max_rounds";
    let roundsCompleted = 0;

    for (let round = 1; round <= maxRounds; round += 1) {
      roundsCompleted = round;
      const result = await ctx.agent(
        [
          `Fix round ${round}/${maxRounds} for verification command: \`${command}\``,
          scope ? `Scope/context: ${scope}` : "",
          `Previous failure count: ${previousFailureCount}`,
          `Previous failure signature: ${previousSignature}`,
          `Previous summary: ${previousSummary}`,
          "",
          "Instructions:",
          "1. Diagnose the root cause of the current failure(s).",
          "2. Apply minimal, targeted code fixes (do not disable or weaken tests unless the test itself is provably wrong).",
          `3. Re-run \`${command}\` and report the updated pass status, failureCount, failure signature, whether files changed, and summary.`,
        ]
          .filter(Boolean)
          .join("\n"),
        { label: `fix:round-${round}`, schema: FIX_ROUND_SCHEMA }
      );

      if (result === null) {
        noProgressStreak += 1;
        history.push({
          round,
          passed: false,
          failureCount: previousFailureCount,
          signature: previousSignature,
          madeChanges: false,
          changesSummary: "Agent returned null",
          summary: "Fix round returned no result",
        });
        ctx.log(`Round ${round}: no result (no-progress streak ${noProgressStreak}/2).`);
        if (noProgressStreak >= 2) {
          stopReason = "no_progress";
          break;
        }
        continue;
      }

      history.push({
        round,
        passed: result.passed,
        failureCount: result.failureCount,
        signature: result.signature,
        madeChanges: result.madeChanges,
        changesSummary: result.changesSummary,
        summary: result.summary,
      });

      if (result.passed) {
        passed = true;
        stopReason = "green";
        ctx.log(`Round ${round}: checks passed!`);
        break;
      }

      const fewerFailures = result.failureCount < previousFailureCount;
      const newSignatureWithChanges =
        result.madeChanges &&
        typeof result.signature === "string" &&
        result.signature.trim().length > 0 &&
        result.signature.trim() !== String(previousSignature || "").trim();

      if (fewerFailures || newSignatureWithChanges) {
        noProgressStreak = 0;
        ctx.log(
          `Round ${round}: progress (${previousFailureCount} -> ${result.failureCount} failures).`
        );
      } else {
        noProgressStreak += 1;
        ctx.log(
          `Round ${round}: no measurable progress (streak ${noProgressStreak}/2; failures=${result.failureCount}).`
        );
      }

      previousFailureCount = result.failureCount;
      previousSignature = result.signature;
      previousSummary = result.summary;

      if (noProgressStreak >= 2) {
        stopReason = "no_progress";
        break;
      }
    }

    ctx.phase("Summary");
    ctx.log(`fix-until-green finished: passed=${passed}, rounds=${roundsCompleted}, stopReason=${stopReason}.`);

    return {
      passed,
      rounds: roundsCompleted,
      stopReason,
      command,
      history,
    };
  },
};

export const BUNDLED_WORKFLOW_DEFINITIONS = [
  deepResearchDefinition,
  auditAndVerifyDefinition,
  parallelReviewDefinition,
  fixUntilGreenDefinition,
];

export function createBundledWorkflowHandles(defineWorkflowFn) {
  return BUNDLED_WORKFLOW_DEFINITIONS.map((def) => defineWorkflowFn(def));
}
