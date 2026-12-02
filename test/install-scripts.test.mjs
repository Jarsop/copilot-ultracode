import test from "node:test";
import assert from "node:assert/strict";
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as sharedParseArgs, parseCliArgs } from "../scripts/cli-args.mjs";
import { installLocal, parseArgs as installParseArgs, REPO_ROOT } from "../scripts/install.mjs";
import { parseArgs as uninstallParseArgs, uninstallLocal } from "../scripts/uninstall.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(TEST_DIR, `.tmp-${prefix}-`));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("parseArgs is shared across cli-args, install, and uninstall scripts", () => {
  assert.equal(installParseArgs, sharedParseArgs);
  assert.equal(uninstallParseArgs, sharedParseArgs);
  assert.equal(parseCliArgs, sharedParseArgs);

  const defaultOpts = sharedParseArgs([], { env: {}, homeDir: "/fake/home" });
  assert.deepEqual(defaultOpts, {
    help: false,
    targetDir: path.join("/fake/home", ".copilot"),
    dryRun: false,
  });

  const envOpts = sharedParseArgs([], {
    env: { COPILOT_HOME: "/custom/copilot-home" },
    homeDir: "/fake/home",
  });
  assert.equal(envOpts.targetDir, path.resolve("/custom/copilot-home"));

  const targetOpts = sharedParseArgs(["--target", "custom-dir", "--dry-run"]);
  assert.equal(targetOpts.targetDir, path.resolve("custom-dir"));
  assert.equal(targetOpts.dryRun, true);
  assert.equal(targetOpts.help, false);

  const copilotHomeOpts = sharedParseArgs(["--copilot-home=/opt/copilot"]);
  assert.equal(copilotHomeOpts.targetDir, path.resolve("/opt/copilot"));

  const copilotHomeSpaceOpts = sharedParseArgs(["--copilot-home", "/opt/copilot2"]);
  assert.equal(copilotHomeSpaceOpts.targetDir, path.resolve("/opt/copilot2"));

  const helpOpts = sharedParseArgs(["--help"]);
  assert.equal(helpOpts.help, true);

  assert.throws(() => sharedParseArgs(["--target"]), /requires a directory path/);
  assert.throws(() => sharedParseArgs(["--target="]), /requires a directory path/);
  assert.throws(() => sharedParseArgs(["--target", "--dry-run"]), /requires a directory path/);
  assert.throws(() => sharedParseArgs(["--copilot-home"]), /requires a directory path/);
  assert.throws(() => sharedParseArgs(["--copilot-home="]), /requires a directory path/);
  assert.throws(() => sharedParseArgs(["--unknown-flag"]), /Unknown option/);
});

test("installLocal copies extension and skill without symlinks, and uninstallLocal preserves workflows", async () => {
  await withTempDir("install", async (targetDir) => {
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

    // If canvas-ui/index.html is present in the real repo, verify it was copied too
    let repoHasCanvasUi = false;
    try {
      await access(path.join(REPO_ROOT, "extensions", "ultracode", "lib", "canvas-ui", "index.html"));
      repoHasCanvasUi = true;
    } catch {
      repoHasCanvasUi = false;
    }
    if (repoHasCanvasUi) {
      await access(path.join(installed.installedExtensionDir, "lib", "canvas-ui", "index.html"));
    }

    // Uninstall removes extension and skill, keeps workflows/
    const removed = await uninstallLocal({ targetDir });
    assert.equal(removed.removedExtension, true);
    assert.equal(removed.removedSkill, true);
    assert.equal(removed.preservedTrustFile, null);
    await assert.rejects(() => access(installed.installedExtensionDir), { code: "ENOENT" });
    await assert.rejects(() => access(installed.installedSkillDir), { code: "ENOENT" });
    await access(savedFile);
  });
});

test("installLocal recursively copies lib/canvas-ui/index.html and assets without symlinks", async () => {
  await withTempDir("canvas-ui", async (root) => {
    const fakeRepo = path.join(root, "repo");
    const targetDir = path.join(root, "copilot-home");
    const uiDir = path.join(fakeRepo, "extensions", "ultracode", "lib", "canvas-ui");
    const skillDir = path.join(fakeRepo, "skills", "ultracode");

    await mkdir(uiDir, { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(fakeRepo, "extensions", "ultracode", "extension.mjs"), "export {};\n");
    await writeFile(path.join(uiDir, "index.html"), "<!doctype html><title>Ultracode</title>\n");
    await writeFile(path.join(uiDir, "styles.css"), "body { color: inherit; }\n");
    await writeFile(path.join(uiDir, "app.js"), "console.log('ready');\n");
    await writeFile(path.join(skillDir, "SKILL.md"), "# Ultracode\n");

    const installed = await installLocal({ repoRoot: fakeRepo, targetDir });

    const copiedIndex = path.join(installed.installedExtensionDir, "lib", "canvas-ui", "index.html");
    const copiedCss = path.join(installed.installedExtensionDir, "lib", "canvas-ui", "styles.css");
    const copiedJs = path.join(installed.installedExtensionDir, "lib", "canvas-ui", "app.js");

    const indexStat = await lstat(copiedIndex);
    assert.equal(indexStat.isFile(), true);
    assert.equal(indexStat.isSymbolicLink(), false);
    assert.equal(await readFile(copiedIndex, "utf8"), "<!doctype html><title>Ultracode</title>\n");
    await access(copiedCss);
    await access(copiedJs);
  });
});

test("installLocal upgrade and uninstallLocal preserve trusted-projects.json", async () => {
  await withTempDir("trust-preserve", async (targetDir) => {
    await installLocal({ targetDir });

    const trustPath = path.join(targetDir, "extensions", "ultracode", "trusted-projects.json");
    const trustPayload = JSON.stringify(
      { version: 1, trustedProjects: { "/repo/alpha": { trustedAt: "2026-12-02T00:00:00.000Z" } } },
      null,
      2
    );
    await writeFile(trustPath, trustPayload, "utf8");

    // Re-running installLocal (upgrade) must preserve trusted-projects.json verbatim
    const dryUpgrade = await installLocal({ targetDir, dryRun: true });
    assert.equal(dryUpgrade.preservedTrustFile, trustPath);

    const upgraded = await installLocal({ targetDir });
    assert.equal(upgraded.preservedTrustFile, trustPath);
    assert.equal(await readFile(trustPath, "utf8"), trustPayload);
    await access(path.join(upgraded.installedExtensionDir, "extension.mjs"));

    // Dry-run uninstall must not delete extension files or trust registry
    const dryUninstall = await uninstallLocal({ targetDir, dryRun: true });
    assert.equal(dryUninstall.removedExtension, true);
    assert.equal(dryUninstall.preservedTrustFile, trustPath);
    await access(path.join(upgraded.installedExtensionDir, "extension.mjs"));

    // Real uninstall must remove extension code + skill, but preserve trusted-projects.json
    const uninstalled = await uninstallLocal({ targetDir });
    assert.equal(uninstalled.removedExtension, true);
    assert.equal(uninstalled.removedSkill, true);
    assert.equal(uninstalled.preservedTrustFile, trustPath);
    await assert.rejects(
      () => access(path.join(upgraded.installedExtensionDir, "extension.mjs")),
      { code: "ENOENT" }
    );
    await assert.rejects(() => access(upgraded.installedSkillDir), { code: "ENOENT" });
    assert.equal(await readFile(trustPath, "utf8"), trustPayload);

    // Reinstalling after uninstall still preserves trusted-projects.json
    const reinstalled = await installLocal({ targetDir });
    assert.equal(reinstalled.preservedTrustFile, trustPath);
    assert.equal(await readFile(trustPath, "utf8"), trustPayload);
    await access(path.join(reinstalled.installedExtensionDir, "extension.mjs"));
  });
});

test("installLocal and uninstallLocal refuse symlinked targets and trust files", async () => {
  await withTempDir("symlink", async (root) => {
    const realTarget = path.join(root, "real");
    const linkTarget = path.join(root, "link");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, linkTarget);

    await assert.rejects(() => installLocal({ targetDir: linkTarget }), /symlink/);

    // Symlinked trusted-projects.json must be rejected by both installLocal and uninstallLocal
    const safeTarget = path.join(root, "safe");
    await installLocal({ targetDir: safeTarget });
    const outsideFile = path.join(root, "outside.json");
    await writeFile(outsideFile, "{}", "utf8");
    const symlinkedTrust = path.join(safeTarget, "extensions", "ultracode", "trusted-projects.json");
    await symlink(outsideFile, symlinkedTrust);

    await assert.rejects(() => installLocal({ targetDir: safeTarget }), /symlink/);
    await assert.rejects(() => uninstallLocal({ targetDir: safeTarget }), /symlink/);

    // Symlinked skill directory must be rejected by uninstallLocal
    const symSkillTarget = path.join(root, "sym-skill");
    await mkdir(path.join(symSkillTarget, "skills"), { recursive: true });
    const outsideSkill = path.join(root, "outside-skill");
    await mkdir(outsideSkill, { recursive: true });
    await symlink(outsideSkill, path.join(symSkillTarget, "skills", "ultracode"));

    await assert.rejects(() => uninstallLocal({ targetDir: symSkillTarget }), /symlink/);
  });
});
