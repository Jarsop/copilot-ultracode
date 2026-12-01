import test from "node:test";
import assert from "node:assert/strict";
import { access, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installLocal } from "../scripts/install.mjs";
import { uninstallLocal } from "../scripts/uninstall.mjs";

test("installLocal copies extension and skill without symlinks, and uninstallLocal preserves workflows", async () => {
  const targetDir = await mkdtemp(path.join(os.tmpdir(), "ultracode-install-"));
  try {
    // Pre-populate a user saved workflow that uninstall MUST preserve
    const userWorkflows = path.join(targetDir, "workflows");
    await mkdir(userWorkflows, { recursive: true });
    const savedFile = path.join(userWorkflows, "keep-me.mjs");
    await writeFile(savedFile, "export default {};\n");

    // Dry run should not create destination directories
    const dry = await installLocal({ targetDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    await assert.rejects(() => access(dry.installedExtensionDir), { code: "ENOENT" });

    // Real install
    const installed = await installLocal({ targetDir });
    const extStat = await lstat(installed.installedExtensionDir);
    const skillStat = await lstat(installed.installedSkillDir);
    assert.equal(extStat.isDirectory(), true);
    assert.equal(extStat.isSymbolicLink(), false);
    assert.equal(skillStat.isDirectory(), true);
    assert.equal(skillStat.isSymbolicLink(), false);

    await access(path.join(installed.installedExtensionDir, "extension.mjs"));
    await access(path.join(installed.installedSkillDir, "SKILL.md"));
    await assert.rejects(
      () => access(path.join(installed.installedExtensionDir, "extension.json")),
      { code: "ENOENT" }
    );

    // Uninstall removes extension and skill, keeps workflows/
    const removed = await uninstallLocal({ targetDir });
    assert.equal(removed.removedExtension, true);
    assert.equal(removed.removedSkill, true);
    await assert.rejects(() => access(installed.installedExtensionDir), { code: "ENOENT" });
    await assert.rejects(() => access(installed.installedSkillDir), { code: "ENOENT" });
    await access(savedFile);
  } finally {
    await rm(targetDir, { recursive: true, force: true });
  }
});

test("installLocal refuses to write through symlinked destination", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ultracode-install-sym-"));
  try {
    const realTarget = path.join(root, "real");
    const linkTarget = path.join(root, "link");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, linkTarget);

    await assert.rejects(() => installLocal({ targetDir: linkTarget }), /symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
