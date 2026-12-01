#!/usr/bin/env node
import { lstat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function parseArgs(argv) {
  let targetDir = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--target requires a directory path");
      }
      targetDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value) {
        throw new Error("--target requires a directory path");
      }
      targetDir = path.resolve(value);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      return { help: true, targetDir, dryRun };
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { help: false, targetDir, dryRun };
}

async function removeIfRealDir(targetPath, dryRun) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink target: ${targetPath}`);
    }
    if (!dryRun) {
      await rm(targetPath, { recursive: true, force: true });
    }
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/**
 * Remove installed copilot-ultracode extension and skill.
 * Preserves user-authored saved workflows in <targetDir>/workflows/.
 */
export async function uninstallLocal({
  targetDir = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
  dryRun = false,
} = {}) {
  const extDir = path.join(targetDir, "extensions", "ultracode");
  const skillDir = path.join(targetDir, "skills", "ultracode");

  const removedExtension = await removeIfRealDir(extDir, dryRun);
  const removedSkill = await removeIfRealDir(skillDir, dryRun);

  return {
    dryRun,
    targetDir,
    removedExtension,
    removedSkill,
    preservedWorkflowsDir: path.join(targetDir, "workflows"),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: node scripts/uninstall.mjs [--target <copilot-dir>] [--dry-run]\n"
      );
      process.exit(0);
    }
    const result = await uninstallLocal(opts);
    const verb = result.dryRun ? "[dry-run] Would remove" : "Removed";
    process.stdout.write(
      `${verb} copilot-ultracode from ${result.targetDir}:\n` +
        `  - extension: ${result.removedExtension ? "removed" : "not present"}\n` +
        `  - skill:     ${result.removedSkill ? "removed" : "not present"}\n` +
        `  - preserved: ${result.preservedWorkflowsDir} (user saved workflows kept untouched)\n`
    );
  } catch (err) {
    process.stderr.write(`Uninstall failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
