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
  additionalProperties: false,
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
  additionalProperties: false,
  required: ["angle", "claims"],
  properties: {
    angle: { type: "string" },
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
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
  additionalProperties: false,
  required: ["angle", "verdicts"],
  properties: {
    angle: { type: "string" },
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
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

/**
 * deep-research:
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
        if (!verdict || typeof verdict !== "object") continue;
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

export const BUNDLED_WORKFLOW_DEFINITIONS = [deepResearchDefinition];

export function createBundledWorkflowHandles(defineWorkflowFn) {
  return BUNDLED_WORKFLOW_DEFINITIONS.map((def) => defineWorkflowFn(def));
}
