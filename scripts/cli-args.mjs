import os from "node:os";
import path from "node:path";

/**
 * Resolve default Copilot home directory from COPILOT_HOME or ~/.copilot.
 */
export function resolveDefaultTargetDir({ env = process.env, homeDir = os.homedir() } = {}) {
  return env?.COPILOT_HOME ? path.resolve(env.COPILOT_HOME) : path.join(homeDir, ".copilot");
}

/**
 * Parse shared CLI flags for install/uninstall scripts:
 * - --target <dir> | --target=<dir>
 * - --copilot-home <dir> | --copilot-home=<dir>
 * - --dry-run
 * - -h | --help
 */
export function parseArgs(argv = [], { env = process.env, homeDir = os.homedir() } = {}) {
  let targetDir = resolveDefaultTargetDir({ env, homeDir });
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" || arg === "--copilot-home") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`${arg} requires a directory path`);
      }
      targetDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value) {
        throw new Error("--target requires a directory path");
      }
      targetDir = path.resolve(value);
    } else if (arg.startsWith("--copilot-home=")) {
      const value = arg.slice("--copilot-home=".length);
      if (!value) {
        throw new Error("--copilot-home requires a directory path");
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

export const parseCliArgs = parseArgs;
