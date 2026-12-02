#!/usr/bin/env node
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseCliArgs, resolveDefaultTargetDir } from "./cli-args.mjs";

export { parseArgs, parseCliArgs };

const TRUST_FILE_NAME = "trusted-projects.json";

async function assertNotSymlinkIfExists(targetPath) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink target: ${targetPath}`);
    }
    return info;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function removeIfRealDir(targetPath, dryRun) {
  await assertNotSymlinkIfExists(path.dirname(targetPath));
  const info = await assertNotSymlinkIfExists(targetPath);
  if (!info) {
    return false;
  }
  if (!dryRun) {
    await rm(targetPath, { recursive: true, force: true });
  }
  return true;
}

async function removeExtensionPreservingTrust(extDir, dryRun) {
  await assertNotSymlinkIfExists(path.dirname(extDir));
  const dirInfo = await assertNotSymlinkIfExists(extDir);
  if (!dirInfo) {
    return { removedExtension: false, preservedTrustFile: null };
  }

  const trustFilePath = path.join(extDir, TRUST_FILE_NAME);
  const trustInfo = await assertNotSymlinkIfExists(trustFilePath);
  if (!trustInfo) {
    if (!dryRun) {
      await rm(extDir, { recursive: true, force: true });
    }
    return { removedExtension: true, preservedTrustFile: null };
  }

  if (!trustInfo.isFile()) {
    throw new Error(`Refusing to preserve non-file trust registry: ${trustFilePath}`);
  }

  const entries = await readdir(extDir);
  const entriesToRemove = entries.filter((name) => name !== TRUST_FILE_NAME);
  if (entriesToRemove.length === 0) {
    return { removedExtension: false, preservedTrustFile: trustFilePath };
  }

  if (!dryRun) {
    for (const entry of entriesToRemove) {
      await rm(path.join(extDir, entry), { recursive: true, force: true });
    }
  }

  return { removedExtension: true, preservedTrustFile: trustFilePath };
}

/**
 * Remove installed copilot-ultracode extension and skill.
 * Preserves user-authored saved workflows in <targetDir>/workflows/ and
 * any project trust registry at <targetDir>/extensions/ultracode/trusted-projects.json.
 */
export async function uninstallLocal({
  targetDir = resolveDefaultTargetDir(),
  dryRun = false,
} = {}) {
  const extDir = path.join(targetDir, "extensions", "ultracode");
  const skillDir = path.join(targetDir, "skills", "ultracode");

  const { removedExtension, preservedTrustFile } = await removeExtensionPreservingTrust(
    extDir,
    dryRun
  );
  const removedSkill = await removeIfRealDir(skillDir, dryRun);

  return {
    dryRun,
    targetDir,
    removedExtension,
    removedSkill,
    preservedWorkflowsDir: path.join(targetDir, "workflows"),
    preservedTrustFile,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: node scripts/uninstall.mjs [--target <copilot-dir> | --copilot-home <copilot-dir>] [--dry-run]\n"
      );
      process.exit(0);
    }
    const result = await uninstallLocal(opts);
    const verb = result.dryRun ? "[dry-run] Would remove" : "Removed";
    const trustNote = result.preservedTrustFile
      ? `  - preserved: ${result.preservedTrustFile} (trusted projects registry kept untouched)\n`
      : "";
    process.stdout.write(
      `${verb} copilot-ultracode from ${result.targetDir}:\n` +
        `  - extension: ${result.removedExtension ? "removed" : "not present"}\n` +
        `  - skill:     ${result.removedSkill ? "removed" : "not present"}\n` +
        `  - preserved: ${result.preservedWorkflowsDir} (user saved workflows kept untouched)\n` +
        trustNote
    );
  } catch (err) {
    process.stderr.write(`Uninstall failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
