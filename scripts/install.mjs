#!/usr/bin/env node
import { cp, lstat, mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * Parse CLI flags: --target <dir> and --dry-run.
 */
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

async function assertNotSymlinkIfExists(targetPath) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${targetPath}`);
    }
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return;
    }
    throw err;
  }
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
 * Install copilot-ultracode extension and skill into a Copilot config directory.
 * Uses recursive copy (never symlinks) so Protected Mode no-follow rules never block loading.
 */
export async function installLocal({
  repoRoot = REPO_ROOT,
  targetDir = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
  dryRun = false,
} = {}) {
  const srcExt = path.join(repoRoot, "extensions", "ultracode");
  const srcSkill = path.join(repoRoot, "skills", "ultracode");
  const destExt = path.join(targetDir, "extensions", "ultracode");
  const destSkill = path.join(targetDir, "skills", "ultracode");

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
  await copyDirectoryClean(srcExt, destExt, dryRun);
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
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: node scripts/install.mjs [--target <copilot-dir>] [--dry-run]\n"
      );
      process.exit(0);
    }
    const result = await installLocal(opts);
    const prefix = result.dryRun ? "[dry-run] Would install" : "Installed";
    process.stdout.write(
      `${prefix} copilot-ultracode into ${result.targetDir}:\n` +
        `  - extension: ${result.installedExtensionDir}\n` +
        `  - skill:     ${result.installedSkillDir}\n` +
        `Reload extensions or restart Copilot CLI / Desktop to activate.\n`
    );
  } catch (err) {
    process.stderr.write(`Install failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
