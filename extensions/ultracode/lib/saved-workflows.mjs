import {
  lstat,
  mkdir,
  readdir,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const WORKFLOW_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const RESERVED_COMMAND_NAMES = new Set([
  "ultracode",
  "workflows",
  "deep-research",
  "help",
  "clear",
  "exit",
  "quit",
  "model",
  "plan",
  "agent",
  "agents",
  "mcp",
  "skills",
  "skill",
  "plugin",
  "plugins",
  "compact",
  "resume",
  "diff",
  "review",
  "login",
  "logout",
  "usage",
  "status",
  "cwd",
  "cd",
  "context",
  "session",
  "theme",
  "feedback",
  "bug",
  "reset",
  "subagents",
]);

const ALLOWED_SCHEMA_TYPES = new Set([
  "null",
  "boolean",
  "integer",
  "number",
  "string",
  "array",
  "object",
]);

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  "type",
  "required",
  "enum",
  "const",
  "properties",
  "items",
  "anyOf",
  "oneOf",
  "allOf",
  "description",
  "title",
]);

/**
 * Validate a workflow name against Copilot's workflow naming constraints.
 */
export function isValidWorkflowName(name) {
  return typeof name === "string" && WORKFLOW_NAME_RE.test(name);
}

/**
 * Validate that a schema fits Copilot's WorkflowJsonSchema subset.
 * Returns `{ valid: true }` or `{ valid: false, error: string }`.
 */
export function validateWorkflowJsonSchema(schema, at = "argsSchema") {
  if (schema === undefined) {
    return { valid: true };
  }
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return { valid: false, error: `${at} must be a JSON object` };
  }

  for (const key of Object.keys(schema)) {
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      return {
        valid: false,
        error: `${at}.${key} is outside Copilot's WorkflowJsonSchema subset (allowed: type, required, enum, const, properties, items, anyOf, oneOf, allOf, description, title)`,
      };
    }
  }

  if ("type" in schema) {
    const t = schema.type;
    if (typeof t === "string") {
      if (!ALLOWED_SCHEMA_TYPES.has(t)) {
        return { valid: false, error: `${at}.type "${t}" is not a valid JSON Schema type` };
      }
    } else if (Array.isArray(t) && t.length > 0) {
      for (const item of t) {
        if (typeof item !== "string" || !ALLOWED_SCHEMA_TYPES.has(item)) {
          return { valid: false, error: `${at}.type contains invalid type "${String(item)}"` };
        }
      }
    } else {
      return { valid: false, error: `${at}.type must be a valid type string or non-empty array` };
    }
  }

  if ("required" in schema) {
    if (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== "string")) {
      return { valid: false, error: `${at}.required must be an array of strings` };
    }
  }

  if ("enum" in schema) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      return { valid: false, error: `${at}.enum must be a non-empty array` };
    }
  }

  if ("properties" in schema) {
    if (
      schema.properties === null ||
      typeof schema.properties !== "object" ||
      Array.isArray(schema.properties)
    ) {
      return { valid: false, error: `${at}.properties must be an object` };
    }
    for (const [prop, subschema] of Object.entries(schema.properties)) {
      const check = validateWorkflowJsonSchema(subschema, `${at}.properties.${prop}`);
      if (!check.valid) return check;
    }
  }

  if ("items" in schema) {
    const check = validateWorkflowJsonSchema(schema.items, `${at}.items`);
    if (!check.valid) return check;
  }

  for (const combiner of ["anyOf", "oneOf", "allOf"]) {
    if (combiner in schema) {
      if (!Array.isArray(schema[combiner]) || schema[combiner].length === 0) {
        return { valid: false, error: `${at}.${combiner} must be a non-empty array` };
      }
      for (let i = 0; i < schema[combiner].length; i += 1) {
        const check = validateWorkflowJsonSchema(schema[combiner][i], `${at}.${combiner}[${i}]`);
        if (!check.valid) return check;
      }
    }
  }

  return { valid: true };
}

/**
 * Validate a workflow definition object ({ meta, run }).
 */
export function validateWorkflowDefinition(def, expectedName = null) {
  if (!def || typeof def !== "object") {
    return { valid: false, error: "Workflow definition must be an object with { meta, run }" };
  }
  const { meta, run } = def;
  if (!meta || typeof meta !== "object") {
    return { valid: false, error: "Workflow definition must include a `meta` object" };
  }
  if (!isValidWorkflowName(meta.name)) {
    return {
      valid: false,
      error: `Invalid workflow name "${String(meta.name)}": must match ${WORKFLOW_NAME_RE}`,
    };
  }
  if (expectedName && meta.name !== expectedName) {
    return {
      valid: false,
      error: `Workflow meta.name "${meta.name}" does not match filename "${expectedName}"`,
    };
  }
  if (typeof meta.description !== "string" || meta.description.trim().length === 0) {
    return { valid: false, error: "Workflow meta.description must be a non-empty string" };
  }
  if (!Array.isArray(meta.phases) || meta.phases.length === 0) {
    return { valid: false, error: "Workflow meta.phases must be a non-empty array" };
  }
  const seenPhases = new Set();
  for (const phase of meta.phases) {
    if (!phase || typeof phase !== "object" || typeof phase.title !== "string" || !phase.title.trim()) {
      return { valid: false, error: "Each phase in meta.phases must have a non-empty string title" };
    }
    if (seenPhases.has(phase.title)) {
      return { valid: false, error: `Duplicate phase title "${phase.title}"` };
    }
    seenPhases.add(phase.title);
  }
  if (meta.argsSchema !== undefined) {
    const schemaCheck = validateWorkflowJsonSchema(meta.argsSchema);
    if (!schemaCheck.valid) return schemaCheck;
  }
  if (typeof run !== "function") {
    return { valid: false, error: "Workflow definition must include a `run` function" };
  }
  return { valid: true };
}

/**
 * Resolve the personal saved-workflows directory (~/.copilot/workflows).
 */
export function getPersonalWorkflowsDir(options = {}) {
  if (options.personalDir) {
    return path.resolve(options.personalDir);
  }
  if (process.env.COPILOT_ULTRACODE_USER_WORKFLOWS_DIR) {
    return path.resolve(process.env.COPILOT_ULTRACODE_USER_WORKFLOWS_DIR);
  }
  const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  return path.join(copilotHome, "workflows");
}

async function pathExists(p) {
  try {
    await lstat(p);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Find the nearest enclosing git root (directory containing `.git`) starting at `cwd`.
 * Returns `null` if `cwd` is not inside a git repository.
 */
export async function findGitRoot(cwd) {
  let current = path.resolve(cwd);
  while (true) {
    if (await pathExists(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Walk from `cwd` up to the git root (or just `cwd` if outside a git repo)
 * and collect all `.copilot/workflows` candidate paths in order from farthest
 * ancestor to closest directory so closer directories override ancestors.
 */
export async function getProjectWorkflowsDirs(cwd, options = {}) {
  if (options.projectDirs) {
    return options.projectDirs.map((d) => path.resolve(d));
  }
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const gitRoot = await findGitRoot(resolvedCwd);
  const stopAt = gitRoot || resolvedCwd;

  const chain = [];
  let current = resolvedCwd;
  while (true) {
    chain.push(path.join(current, ".copilot", "workflows"));
    if (current === stopAt) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // Return ancestor-first so closer directories override parent directories.
  chain.reverse();
  return chain;
}

/**
 * Check Claude-style symlink safety for a workflows directory:
 * - Neither `.copilot` nor `workflows` itself may be a symlink.
 * - Must exist and be a real directory.
 */
async function inspectSafeWorkflowsDir(dirPath) {
  const parentDir = path.dirname(dirPath);
  if (path.basename(parentDir) === ".copilot") {
    try {
      const parentStat = await lstat(parentDir);
      if (parentStat.isSymbolicLink()) {
        return {
          status: "rejected",
          reason: `Refusing to load workflows from symlinked parent directory: ${parentDir}`,
        };
      }
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { status: "missing" };
      }
      return { status: "rejected", reason: `Unable to stat ${parentDir}: ${err.message}` };
    }
  }

  let dirStat;
  try {
    dirStat = await lstat(dirPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "rejected", reason: `Unable to stat ${dirPath}: ${err.message}` };
  }

  if (dirStat.isSymbolicLink()) {
    return {
      status: "rejected",
      reason: `Refusing to load workflows from symlinked directory: ${dirPath}`,
    };
  }
  if (!dirStat.isDirectory()) {
    return {
      status: "rejected",
      reason: `Workflows path is not a directory: ${dirPath}`,
    };
  }

  const realDir = await realpath(dirPath);
  return { status: "ok", realDir };
}

/**
 * Check Claude-style symlink & containment safety for a single workflow file.
 */
async function inspectSafeWorkflowFile(filePath, realDir) {
  let fileStat;
  try {
    fileStat = await lstat(filePath);
  } catch (err) {
    return { ok: false, reason: `Unable to stat ${filePath}: ${err.message}` };
  }

  if (fileStat.isSymbolicLink()) {
    return {
      ok: false,
      reason: `Refusing to load symlinked workflow file: ${filePath}`,
    };
  }
  if (!fileStat.isFile()) {
    return {
      ok: false,
      reason: `Skipping non-regular file: ${filePath}`,
    };
  }

  const realFile = await realpath(filePath);
  const rel = path.relative(realDir, realFile);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return {
      ok: false,
      reason: `Refusing workflow file resolving outside workflows directory: ${filePath}`,
    };
  }

  return { ok: true, realFile, mtimeMs: fileStat.mtimeMs };
}

async function importSavedWorkflowModule(realFile, mtimeMs) {
  const url = `${pathToFileURL(realFile).href}?mtime=${encodeURIComponent(String(mtimeMs))}`;
  const mod = await import(url);

  if (mod && typeof mod.default === "function") {
    return await mod.default();
  }
  if (mod && mod.default && typeof mod.default === "object") {
    return mod.default;
  }
  if (mod && mod.meta && typeof mod.run === "function") {
    return { meta: mod.meta, run: mod.run, agents: mod.agents };
  }
  throw new Error(
    "Saved workflow module must export default `{ meta, run }` (or named `meta` and `run`)"
  );
}

/**
 * Discover saved workflows across personal (~/.copilot/workflows) and project
 * (.copilot/workflows walking up from cwd to git root).
 * Project workflows override personal workflows of the same name.
 * Symlinks and invalid workflow definitions are rejected safely and reported in `warnings`.
 */
export async function discoverSavedWorkflows({
  cwd = process.cwd(),
  personalDir,
  projectDirs,
} = {}) {
  const resolvedPersonalDir = getPersonalWorkflowsDir({ personalDir });
  const resolvedProjectDirs = await getProjectWorkflowsDirs(cwd, { projectDirs });

  const sources = [
    { scope: "personal", dir: resolvedPersonalDir },
    ...resolvedProjectDirs.map((dir) => ({ scope: "project", dir })),
  ];

  const byName = new Map();
  const warnings = [];
  const overridden = [];

  for (const source of sources) {
    const dirCheck = await inspectSafeWorkflowsDir(source.dir);
    if (dirCheck.status === "missing") {
      continue;
    }
    if (dirCheck.status === "rejected") {
      warnings.push({
        scope: source.scope,
        path: source.dir,
        reason: dirCheck.reason,
      });
      continue;
    }

    let entries;
    try {
      entries = await readdir(source.dir);
    } catch (err) {
      warnings.push({
        scope: source.scope,
        path: source.dir,
        reason: `Unable to read directory: ${err.message}`,
      });
      continue;
    }

    entries.sort();
    for (const entryName of entries) {
      if (!entryName.endsWith(".mjs") && !entryName.endsWith(".js")) {
        continue;
      }

      const stem = entryName.replace(/\.(mjs|js)$/, "");
      const filePath = path.join(source.dir, entryName);

      if (!isValidWorkflowName(stem)) {
        warnings.push({
          scope: source.scope,
          path: filePath,
          reason: `Invalid workflow filename "${entryName}": stem must match ${WORKFLOW_NAME_RE}`,
        });
        continue;
      }

      const fileCheck = await inspectSafeWorkflowFile(filePath, dirCheck.realDir);
      if (!fileCheck.ok) {
        warnings.push({
          scope: source.scope,
          path: filePath,
          reason: fileCheck.reason,
        });
        continue;
      }

      let definition;
      try {
        definition = await importSavedWorkflowModule(fileCheck.realFile, fileCheck.mtimeMs);
      } catch (err) {
        warnings.push({
          scope: source.scope,
          path: filePath,
          reason: `Failed to import workflow: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      const validation = validateWorkflowDefinition(definition, stem);
      if (!validation.valid) {
        warnings.push({
          scope: source.scope,
          path: filePath,
          reason: validation.error,
        });
        continue;
      }

      const record = {
        name: definition.meta.name,
        scope: source.scope,
        filePath,
        definition,
        slashCommandEligible: !RESERVED_COMMAND_NAMES.has(definition.meta.name.toLowerCase()),
      };

      if (byName.has(record.name)) {
        const previous = byName.get(record.name);
        overridden.push({
          name: record.name,
          previousScope: previous.scope,
          previousPath: previous.filePath,
          winnerScope: record.scope,
          winnerPath: record.filePath,
        });
      }
      byName.set(record.name, record);
    }
  }

  return {
    workflows: Array.from(byName.values()),
    warnings,
    overridden,
    personalDir: resolvedPersonalDir,
    projectDirs: resolvedProjectDirs,
  };
}

/**
 * Determine the target workflows directory for save/delete operations.
 */
export async function resolveTargetWorkflowsDir({
  scope = "personal",
  cwd = process.cwd(),
  personalDir,
  projectDir,
} = {}) {
  if (scope === "personal") {
    return getPersonalWorkflowsDir({ personalDir });
  }
  if (scope === "project") {
    if (projectDir) {
      return path.resolve(projectDir);
    }
    const gitRoot = await findGitRoot(cwd);
    const base = gitRoot || path.resolve(cwd);
    return path.join(base, ".copilot", "workflows");
  }
  throw new Error(`Invalid scope "${scope}": expected "personal" or "project"`);
}

async function assertNoSymlinkForWrite(targetDir, filePath) {
  const parent = path.dirname(targetDir);
  if (path.basename(parent) === ".copilot") {
    try {
      const pStat = await lstat(parent);
      if (pStat.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlinked directory: ${parent}`);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }

  try {
    const dStat = await lstat(targetDir);
    if (dStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked directory: ${targetDir}`);
    }
    if (!dStat.isDirectory()) {
      throw new Error(`Target workflows path is not a directory: ${targetDir}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  try {
    const fStat = await lstat(filePath);
    if (fStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked file: ${filePath}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
}

/**
 * Render a clean, self-contained ES module for a saved workflow.
 */
export function renderSavedWorkflowModule({ meta, runBody }) {
  const trimmedRun = String(runBody || "").trim();
  if (!trimmedRun) {
    throw new Error("runBody must be a non-empty JavaScript function expression");
  }

  // Validate JS syntax of runBody and ensure it is a function expression before writing to disk.
  const FUNCTION_EXPR_RE = /^(?:async\s+)?(?:function\b|\(|[a-zA-Z_$][a-zA-Z0-9_$]*\s*=>)/;
  if (!FUNCTION_EXPR_RE.test(trimmedRun)) {
    throw new Error(
      "runBody must be a JavaScript function expression (e.g. `async (ctx) => { ... }`)"
    );
  }
  try {
    // eslint-disable-next-line no-new-func
    new Function(`return (${trimmedRun});`);
  } catch (err) {
    throw new Error(
      `Invalid JavaScript in runBody: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const metaJson = JSON.stringify(meta, null, 2);
  return [
    "// Saved Copilot Ultracode Dynamic Workflow",
    `export const meta = ${metaJson};`,
    "",
    `export const run = ${trimmedRun};`,
    "",
    "export default { meta, run };",
    "",
  ].join("\n");
}

/**
 * Save a reusable workflow `.mjs` file into personal or project workflows dir.
 */
export async function saveWorkflow({
  name,
  description,
  phases,
  argsSchema,
  limits,
  runBody,
  scope = "personal",
  cwd = process.cwd(),
  personalDir,
  projectDir,
}) {
  if (!isValidWorkflowName(name)) {
    throw new Error(`Invalid workflow name "${String(name)}": must match ${WORKFLOW_NAME_RE}`);
  }

  const meta = {
    name,
    description,
    phases,
  };
  if (argsSchema !== undefined) {
    meta.argsSchema = argsSchema;
  }
  if (limits !== undefined) {
    meta.limits = limits;
  }

  // Validate definition structure before writing.
  const precheck = validateWorkflowDefinition({ meta, run: () => {} }, name);
  if (!precheck.valid) {
    throw new Error(precheck.error);
  }

  const source = renderSavedWorkflowModule({ meta, runBody });
  const targetDir = await resolveTargetWorkflowsDir({ scope, cwd, personalDir, projectDir });
  const filePath = path.join(targetDir, `${name}.mjs`);

  await assertNoSymlinkForWrite(targetDir, filePath);
  await mkdir(targetDir, { recursive: true });
  await writeFile(filePath, source, { encoding: "utf8", mode: 0o644 });

  // Verify the written file actually imports cleanly and produces a valid workflow.
  const dirReal = await realpath(targetDir);
  const fileCheck = await inspectSafeWorkflowFile(filePath, dirReal);
  if (!fileCheck.ok) {
    throw new Error(fileCheck.reason);
  }
  const imported = await importSavedWorkflowModule(fileCheck.realFile, fileCheck.mtimeMs);
  const validation = validateWorkflowDefinition(imported, name);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  return {
    name,
    scope,
    filePath,
    slashCommandEligible: !RESERVED_COMMAND_NAMES.has(name.toLowerCase()),
  };
}

/**
 * Delete a saved workflow file from personal or project workflows dir.
 * Refuses symlinks and invalid names.
 */
export async function deleteWorkflow({
  name,
  scope = "personal",
  cwd = process.cwd(),
  personalDir,
  projectDir,
}) {
  if (!isValidWorkflowName(name)) {
    throw new Error(`Invalid workflow name "${String(name)}": must match ${WORKFLOW_NAME_RE}`);
  }

  const targetDir = await resolveTargetWorkflowsDir({ scope, cwd, personalDir, projectDir });
  const dirCheck = await inspectSafeWorkflowsDir(targetDir);
  if (dirCheck.status === "missing") {
    return { deleted: false, name, scope, reason: `Workflows directory does not exist: ${targetDir}` };
  }
  if (dirCheck.status === "rejected") {
    throw new Error(dirCheck.reason);
  }

  for (const ext of [".mjs", ".js"]) {
    const candidate = path.join(targetDir, `${name}${ext}`);
    let info;
    try {
      info = await lstat(candidate);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to delete symlinked workflow file: ${candidate}`);
    }
    if (!info.isFile()) {
      throw new Error(`Refusing to delete non-regular file: ${candidate}`);
    }
    const realCandidate = await realpath(candidate);
    const rel = path.relative(dirCheck.realDir, realCandidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Refusing to delete file outside workflows directory: ${candidate}`);
    }
    await unlink(candidate);
    return { deleted: true, name, scope, filePath: candidate };
  }

  return {
    deleted: false,
    name,
    scope,
    reason: `Saved workflow "${name}" not found in ${targetDir}`,
  };
}
