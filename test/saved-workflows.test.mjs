import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deleteWorkflow,
  discoverSavedWorkflows,
  saveWorkflow,
  validateWorkflowJsonSchema,
} from "../extensions/ultracode/lib/saved-workflows.mjs";

async function makeTempDir(prefix) {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

function validWorkflowSource(name, tag = "v1") {
  return `
export const meta = {
  name: ${JSON.stringify(name)},
  description: "Test workflow ${name} (${tag})",
  phases: [{ title: "Run" }],
  argsSchema: {
    type: "object",
    properties: { input: { type: "string" } }
  }
};
export const run = async (ctx) => {
  ctx.phase("Run");
  return { tag: ${JSON.stringify(tag)}, args: ctx.args };
};
export default { meta, run };
`;
}

test("discovers personal and project workflows up to git root with project precedence", async () => {
  const root = await makeTempDir("ultracode-wf-");
  try {
    const personalDir = path.join(root, "home-copilot", "workflows");
    const repoRoot = path.join(root, "repo");
    const nestedDir = path.join(repoRoot, "packages", "app");

    await mkdir(personalDir, { recursive: true });
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".copilot", "workflows"), { recursive: true });
    await mkdir(path.join(nestedDir, ".copilot", "workflows"), { recursive: true });

    // Personal-only workflow
    await writeFile(path.join(personalDir, "personal-only.mjs"), validWorkflowSource("personal-only", "personal"));
    // Shared name overridden by repo root, then overridden again by nestedDir
    await writeFile(path.join(personalDir, "shared-wf.mjs"), validWorkflowSource("shared-wf", "personal"));
    await writeFile(path.join(repoRoot, ".copilot", "workflows", "shared-wf.mjs"), validWorkflowSource("shared-wf", "repo-root"));
    await writeFile(path.join(nestedDir, ".copilot", "workflows", "shared-wf.mjs"), validWorkflowSource("shared-wf", "nested"));
    // Reserved command name still loads as workflow, but slashCommandEligible is false
    await writeFile(path.join(personalDir, "status.mjs"), validWorkflowSource("status", "personal"));

    const result = await discoverSavedWorkflows({ cwd: nestedDir, personalDir });
    assert.equal(result.warnings.length, 0);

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

test("rejects symlinked workflow files, symlinked workflows dirs, and symlinked .copilot parents", async () => {
  const root = await makeTempDir("ultracode-symlink-");
  try {
    const outsideDir = path.join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "evil.mjs");
    await writeFile(outsideFile, validWorkflowSource("evil", "outside"));

    // 1. Symlinked file inside real personal dir
    const personalDir = path.join(root, "personal-workflows");
    await mkdir(personalDir, { recursive: true });
    await symlink(outsideFile, path.join(personalDir, "evil.mjs"));

    // 2. Symlinked workflows directory inside project
    const repoA = path.join(root, "repo-a");
    await mkdir(path.join(repoA, ".git"), { recursive: true });
    await mkdir(path.join(repoA, ".copilot"), { recursive: true });
    await symlink(outsideDir, path.join(repoA, ".copilot", "workflows"));

    const resA = await discoverSavedWorkflows({ cwd: repoA, personalDir });
    assert.equal(resA.workflows.length, 0);
    assert.equal(resA.warnings.length, 2);
    assert.ok(resA.warnings.some((w) => w.reason.includes("symlinked workflow file")));
    assert.ok(resA.warnings.some((w) => w.reason.includes("symlinked directory")));

    // 3. Symlinked .copilot parent directory
    const repoB = path.join(root, "repo-b");
    await mkdir(path.join(repoB, ".git"), { recursive: true });
    const fakeCopilot = path.join(root, "fake-copilot");
    await mkdir(path.join(fakeCopilot, "workflows"), { recursive: true });
    await writeFile(path.join(fakeCopilot, "workflows", "sneaky.mjs"), validWorkflowSource("sneaky"));
    await symlink(fakeCopilot, path.join(repoB, ".copilot"));

    const resB = await discoverSavedWorkflows({
      cwd: repoB,
      personalDir: path.join(root, "empty-personal"),
    });
    assert.equal(resB.workflows.length, 0);
    assert.equal(resB.warnings.length, 1);
    assert.match(resB.warnings[0].reason, /symlinked parent directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("saveWorkflow validates schemas and syntax, saves cleanly, and deleteWorkflow removes safely", async () => {
  const root = await makeTempDir("ultracode-crud-");
  try {
    const personalDir = path.join(root, "personal");

    // Reject invalid WorkflowJsonSchema keywords
    assert.equal(
      validateWorkflowJsonSchema({ type: "object", additionalProperties: false }).valid,
      false
    );
    assert.equal(
      validateWorkflowJsonSchema({ type: "string", pattern: "^[a-z]+$" }).valid,
      false
    );
    assert.equal(
      validateWorkflowJsonSchema({
        type: "object",
        required: ["target"],
        properties: { target: { type: "string" } },
      }).valid,
      true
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

    const saved = await saveWorkflow({
      name: "release-check",
      description: "Verify release checklist",
      phases: [{ title: "Verify" }],
      argsSchema: {
        type: "object",
        required: ["version"],
        properties: { version: { type: "string" } },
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
