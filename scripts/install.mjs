#!/usr/bin/env node
import { cp, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseCliArgs, resolveDefaultTargetDir } from "./cli-args.mjs";

export { parseArgs, parseCliArgs };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

const TRUST_FILE_NAME = "trusted-projects.json";

async function assertNotSymlinkIfExists(targetPath) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${targetPath}`);
    }
    return info;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function readPreservedTrustFile(trustFilePath) {
  const info = await assertNotSymlinkIfExists(trustFilePath);
  if (!info) {
    return null;
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to preserve non-file trust registry: ${trustFilePath}`);
  }
  return readFile(trustFilePath);
}

async function copyDirectoryClean(src, dest, dryRun) {
  await assertNotSymlinkIfExists(path.dirname(dest));
  await assertNotSymlinkIfExists(dest);

  if (dryRun) {
    return;
  }

  await mkdir(path.dirname(dest), { recursive: true });
  await rm(dest, { recursive: true, force: true });
  await cp(src, dest, { recursive: true, dereference: false });
}

/**
 * Install copilot-ultracode extension (including lib/canvas-ui/) and skill into a Copilot config directory.
 * Uses recursive copy (never symlinks) so Protected Mode no-follow rules never block loading.
 * Preserves an existing trusted-projects.json across upgrades/reinstalls.
 */
export async function installLocal({
  repoRoot = REPO_ROOT,
  targetDir = resolveDefaultTargetDir(),
  dryRun = false,
} = {}) {
  const srcExt = path.join(repoRoot, "extensions", "ultracode");
  const srcSkill = path.join(repoRoot, "skills", "ultracode");
  const destExt = path.join(targetDir, "extensions", "ultracode");
  const destSkill = path.join(targetDir, "skills", "ultracode");
  const trustFilePath = path.join(destExt, TRUST_FILE_NAME);

  // Validate source files before touching destination.
  await stat(path.join(srcExt, "extension.mjs"));
  await stat(path.join(srcSkill, "SKILL.md"));

  // Ensure eager activation: extension.json must never be installed.
  let hasExtensionJson = false;
  try {
    await lstat(path.join(srcExt, "extension.json"));
    hasExtensionJson = true;
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }
  if (hasExtensionJson) {
    throw new Error(
      "extensions/ultracode/extension.json must not exist; eager startup is required for hooks and pre-registered workflows."
    );
  }

  await assertNotSymlinkIfExists(targetDir);
  await assertNotSymlinkIfExists(path.dirname(destExt));
  await assertNotSymlinkIfExists(destExt);

  const preservedTrustData = await readPreservedTrustFile(trustFilePath);

  try {
    await copyDirectoryClean(srcExt, destExt, dryRun);
    if (!dryRun && preservedTrustData !== null) {
      await assertNotSymlinkIfExists(trustFilePath);
      await writeFile(trustFilePath, preservedTrustData, { mode: 0o600 });
    }
  } catch (err) {
    if (!dryRun && preservedTrustData !== null) {
      try {
        await mkdir(destExt, { recursive: true });
        await assertNotSymlinkIfExists(trustFilePath);
        await writeFile(trustFilePath, preservedTrustData, { mode: 0o600 });
      } catch {
        // Best-effort recovery of trusted-projects.json on failed copy.
      }
    }
    throw err;
  }

  await copyDirectoryClean(srcSkill, destSkill, dryRun);

  if (!dryRun) {
    await stat(path.join(destExt, "extension.mjs"));
    await stat(path.join(destSkill, "SKILL.md"));
  }

  return {
    dryRun,
    targetDir,
    installedExtensionDir: destExt,
    installedSkillDir: destSkill,
    preservedTrustFile: preservedTrustData !== null ? trustFilePath : null,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: node scripts/install.mjs [--target <copilot-dir> | --copilot-home <copilot-dir>] [--dry-run]\n"
      );
      process.exit(0);
    }
    const result = await installLocal(opts);
    const prefix = result.dryRun ? "[dry-run] Would install" : "Installed";
    const trustNote = result.preservedTrustFile
      ? `  - preserved: ${result.preservedTrustFile} (trusted projects registry kept)\n`
      : "";
    process.stdout.write(
      `${prefix} copilot-ultracode into ${result.targetDir}:\n` +
        `  - extension: ${result.installedExtensionDir}\n` +
        `  - skill:     ${result.installedSkillDir}\n` +
        trustNote +
        `Reload extensions or restart Copilot CLI / Desktop to activate.\n`
    );
  } catch (err) {
    process.stderr.write(`Install failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
