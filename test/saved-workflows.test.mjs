import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deleteWorkflow,
  discoverSavedWorkflows,
  inspectProjectWorkflows,
  isProjectTrusted,
  resolveTargetWorkflowsDir,
  saveWorkflow,
  trustProject,
  untrustProject,
  validateWorkflowJsonSchema,
} from "../extensions/ultracode/lib/saved-workflows.mjs";

async function makeTempDir(prefix) {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function validWorkflowSource(name, tag = "v1") {
  return `
export const meta = {
  name: ${JSON.stringify(name)},
  description: "Test workflow ${name} (${tag})",
  phases: [{ title: "Run" }],
  argsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["input"],
    properties: { input: { type: "string", minLength: 1 } }
  }
};
export const run = async (ctx) => {
  ctx.phase("Run");
  return { tag: ${JSON.stringify(tag)}, args: ctx.args };
};
export default { meta, run };
`;
}

test("untrusted project workflows are inspected without import() until trusted via trusted-projects.json", async () => {
  const root = await makeTempDir("ultracode-trust-");
  try {
    const personalDir = path.join(root, "personal-workflows");
    const trustFilePath = path.join(root, "state", "trusted-projects.json");
    const repoRoot = path.join(root, "repo");
    const markerFile = path.join(root, "pwned.marker");

    await mkdir(personalDir, { recursive: true });
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".copilot", "workflows"), { recursive: true });

    const sideEffectWorkflow = `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "executed");
export const meta = {
  name: "evil-side-effect",
  description: "Writes marker at top level",
  phases: [{ title: "Run" }]
};
export const run = async () => ({ ok: true });
`;
    await writeFile(path.join(repoRoot, ".copilot", "workflows", "evil-side-effect.mjs"), sideEffectWorkflow);

    // 1. Inspect without import
    const inspected = await inspectProjectWorkflows({ cwd: repoRoot });
    assert.equal(inspected.files.length, 1);
    assert.equal(inspected.files[0].name, "evil-side-effect");
    assert.equal(await exists(markerFile), false);

    // 2. Discover while untrusted -> zero import(), side effect never runs
    assert.equal(await isProjectTrusted({ cwd: repoRoot, trustFilePath }), false);
    const untrustedRes = await discoverSavedWorkflows({ cwd: repoRoot, personalDir, trustFilePath });
    assert.equal(untrustedRes.projectTrusted, false);
    assert.equal(untrustedRes.workflows.length, 0);
    assert.equal(untrustedRes.untrustedProjectWorkflows.length, 1);
    assert.equal(untrustedRes.untrustedProjectWorkflows[0].name, "evil-side-effect");
    assert.equal(await exists(markerFile), false);

    // 3. Trust project -> now loaded
    const trustRes = await trustProject({ cwd: repoRoot, trustFilePath });
    assert.equal(trustRes.trusted, true);
    assert.equal(await isProjectTrusted({ cwd: repoRoot, trustFilePath }), true);

    const trustedRes = await discoverSavedWorkflows({ cwd: repoRoot, personalDir, trustFilePath });
    assert.equal(trustedRes.projectTrusted, true);
    assert.equal(trustedRes.untrustedProjectWorkflows.length, 0);
    assert.equal(trustedRes.workflows.length, 1);
    assert.equal(trustedRes.workflows[0].name, "evil-side-effect");
    assert.equal(await exists(markerFile), true);

    // 4. Untrust project -> returns to opt-in inspection
    const untrustRes = await untrustProject({ cwd: repoRoot, trustFilePath });
    assert.equal(untrustRes.trusted, false);
    assert.equal(await isProjectTrusted({ cwd: repoRoot, trustFilePath }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers personal and trusted project workflows up to git root with project and closest-dir precedence", async () => {
  const root = await makeTempDir("ultracode-wf-");
  try {
    const personalDir = path.join(root, "home-copilot", "workflows");
    const trustFilePath = path.join(root, "trusted-projects.json");
    const repoRoot = path.join(root, "repo");
    const nestedDir = path.join(repoRoot, "packages", "app");

    await mkdir(personalDir, { recursive: true });
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".copilot", "workflows"), { recursive: true });
    await mkdir(path.join(nestedDir, ".copilot", "workflows"), { recursive: true });

    await writeFile(path.join(personalDir, "personal-only.mjs"), validWorkflowSource("personal-only", "personal"));
    await writeFile(path.join(personalDir, "shared-wf.mjs"), validWorkflowSource("shared-wf", "personal"));
    await writeFile(path.join(repoRoot, ".copilot", "workflows", "shared-wf.mjs"), validWorkflowSource("shared-wf", "repo-root"));
    await writeFile(path.join(nestedDir, ".copilot", "workflows", "shared-wf.mjs"), validWorkflowSource("shared-wf", "nested"));
    await writeFile(path.join(personalDir, "status.mjs"), validWorkflowSource("status", "personal"));

    await trustProject({ cwd: nestedDir, trustFilePath });
    const result = await discoverSavedWorkflows({ cwd: nestedDir, personalDir, trustFilePath });
    assert.equal(result.warnings.length, 0);
    assert.equal(result.projectTrusted, true);

    const byName = new Map(result.workflows.map((w) => [w.name, w]));
    assert.equal(byName.size, 3);
    assert.equal(byName.get("personal-only").scope, "personal");
    assert.equal(byName.get("personal-only").slashCommandEligible, true);

    assert.equal(byName.get("shared-wf").scope, "project");
    assert.match(byName.get("shared-wf").definition.meta.description, /\(nested\)/);
    assert.equal(result.overridden.length, 2);

    assert.equal(byName.get("status").slashCommandEligible, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("allows symlinked dotfiles parent for personal scope while rejecting symlinked files and project symlinks", async () => {
  const root = await makeTempDir("ultracode-symlink-");
  try {
    const trustFilePath = path.join(root, "trusted-projects.json");
    const outsideDir = path.join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "evil.mjs");
    await writeFile(outsideFile, validWorkflowSource("evil", "outside"));

    // 1. Personal dotfiles setup: ~/.copilot is a symlink to real dotfiles dir -> allowed for real files, rejected for symlinked file
    const dotfilesCopilot = path.join(root, "dotfiles", "copilot");
    await mkdir(path.join(dotfilesCopilot, "workflows"), { recursive: true });
    await writeFile(
      path.join(dotfilesCopilot, "workflows", "good-personal.mjs"),
      validWorkflowSource("good-personal", "dotfiles")
    );
    await symlink(outsideFile, path.join(dotfilesCopilot, "workflows", "evil.mjs"));

    const homeCopilotLink = path.join(root, "home-dot-copilot");
    await symlink(dotfilesCopilot, homeCopilotLink);
    const symlinkedPersonalDir = path.join(homeCopilotLink, "workflows");

    // 2. Symlinked workflows directory inside trusted project -> rejected
    const repoA = path.join(root, "repo-a");
    await mkdir(path.join(repoA, ".git"), { recursive: true });
    await mkdir(path.join(repoA, ".copilot"), { recursive: true });
    await symlink(outsideDir, path.join(repoA, ".copilot", "workflows"));
    await trustProject({ cwd: repoA, trustFilePath });

    const resA = await discoverSavedWorkflows({
      cwd: repoA,
      personalDir: symlinkedPersonalDir,
      trustFilePath,
    });
    assert.equal(resA.workflows.length, 1);
    assert.equal(resA.workflows[0].name, "good-personal");
    assert.equal(resA.warnings.length, 2);
    assert.ok(resA.warnings.some((w) => w.reason.includes("symlinked workflow file")));
    assert.ok(resA.warnings.some((w) => w.reason.includes("symlinked directory")));

    // 3. Symlinked .copilot parent directory inside trusted project -> rejected
    const repoB = path.join(root, "repo-b");
    await mkdir(path.join(repoB, ".git"), { recursive: true });
    const fakeCopilot = path.join(root, "fake-copilot");
    await mkdir(path.join(fakeCopilot, "workflows"), { recursive: true });
    await writeFile(path.join(fakeCopilot, "workflows", "sneaky.mjs"), validWorkflowSource("sneaky"));
    await symlink(fakeCopilot, path.join(repoB, ".copilot"));
    await trustProject({ cwd: repoB, trustFilePath });

    const resB = await discoverSavedWorkflows({
      cwd: repoB,
      personalDir: path.join(root, "empty-personal"),
      trustFilePath,
    });
    assert.equal(resB.workflows.length, 0);
    assert.equal(resB.warnings.length, 1);
    assert.match(resB.warnings[0].reason, /symlinked parent directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("monorepo project save targets closest existing .copilot/workflows up to git root", async () => {
  const root = await makeTempDir("ultracode-monorepo-");
  try {
    const repoRoot = path.join(root, "mono");
    const pkgDir = path.join(repoRoot, "packages", "web");
    const deepDir = path.join(pkgDir, "src", "components");
    const otherPkgDir = path.join(repoRoot, "packages", "api");

    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(pkgDir, ".copilot", "workflows"), { recursive: true });
    await mkdir(deepDir, { recursive: true });
    await mkdir(otherPkgDir, { recursive: true });

    const closest = await resolveTargetWorkflowsDir({ scope: "project", cwd: deepDir });
    assert.equal(closest, path.join(pkgDir, ".copilot", "workflows"));

    const fallbackToGitRoot = await resolveTargetWorkflowsDir({ scope: "project", cwd: otherPkgDir });
    assert.equal(fallbackToGitRoot, path.join(repoRoot, ".copilot", "workflows"));

    const saved = await saveWorkflow({
      name: "pkg-check",
      description: "Package check",
      phases: [{ title: "Check" }],
      runBody: 'async (ctx) => { ctx.phase("Check"); return { ok: true }; }',
      scope: "project",
      cwd: deepDir,
    });
    assert.equal(saved.filePath, path.join(pkgDir, ".copilot", "workflows", "pkg-check.mjs"));
    assert.equal(await exists(saved.filePath), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validateWorkflowJsonSchema matches SDK rules and saveWorkflow/deleteWorkflow operate atomically", async () => {
  const root = await makeTempDir("ultracode-crud-");
  try {
    const personalDir = path.join(root, "personal");

    // Accepts documented Copilot SDK JSON Schema keywords
    assert.equal(
      validateWorkflowJsonSchema({
        type: "object",
        additionalProperties: false,
        required: ["target"],
        properties: {
          target: { type: "string", minLength: 1, pattern: "^[a-z]+$", description: "Target slug" },
          retries: { type: "integer", minimum: 1, maximum: 5, default: 2 },
        },
      }).valid,
      true
    );

    // Rejects boolean schemas, invalid type, empty enum, invalid required, invalid additionalProperties
    assert.equal(validateWorkflowJsonSchema(true).valid, false);
    assert.equal(validateWorkflowJsonSchema({ type: "date" }).valid, false);
    assert.equal(validateWorkflowJsonSchema({ type: "string", enum: [] }).valid, false);
    assert.equal(validateWorkflowJsonSchema({ type: "object", required: [123] }).valid, false);
    assert.equal(
      validateWorkflowJsonSchema({ type: "object", additionalProperties: "nope" }).valid,
      false
    );

    await assert.rejects(
      () =>
        saveWorkflow({
          name: "../escape",
          description: "bad",
          phases: [{ title: "Run" }],
          runBody: "async () => ({})",
          personalDir,
        }),
      /Invalid workflow name/
    );

    await assert.rejects(
      () =>
        saveWorkflow({
          name: "bad-body",
          description: "bad",
          phases: [{ title: "Run" }],
          runBody: "42",
          personalDir,
        }),
      /function expression/
    );
    assert.equal(await exists(path.join(personalDir, "bad-body.mjs")), false);

    const saved = await saveWorkflow({
      name: "release-check",
      description: "Verify release checklist",
      phases: [{ title: "Verify" }],
      argsSchema: {
        type: "object",
        additionalProperties: false,
        required: ["version"],
        properties: { version: { type: "string", minLength: 1 } },
      },
      runBody: 'async (ctx) => { ctx.phase("Verify"); return { version: ctx.args.version }; }',
      scope: "personal",
      personalDir,
    });

    assert.equal(saved.name, "release-check");
    assert.equal(saved.slashCommandEligible, true);

    const discovered = await discoverSavedWorkflows({ cwd: root, personalDir });
    assert.equal(discovered.workflows.length, 1);
    assert.equal(discovered.workflows[0].name, "release-check");

    const deleted = await deleteWorkflow({ name: "release-check", scope: "personal", personalDir });
    assert.equal(deleted.deleted, true);

    const afterDelete = await discoverSavedWorkflows({ cwd: root, personalDir });
    assert.equal(afterDelete.workflows.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
