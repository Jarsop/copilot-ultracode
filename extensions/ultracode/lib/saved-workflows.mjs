import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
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
  "additionalProperties",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "pattern",
  "format",
  "default",
]);

/**
 * Validate a workflow name against Copilot's workflow naming constraints.
 */
export function isValidWorkflowName(name) {
  return typeof name === "string" && WORKFLOW_NAME_RE.test(name);
}

function validateSchemaNode(schema, at) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return {
      valid: false,
      error: `${at} must be a JSON object (boolean schemas are not supported)`,
    };
  }

  for (const key of Object.keys(schema)) {
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      return {
        valid: false,
        error: `${at}.${key} is outside Copilot's WorkflowJsonSchema vocabulary`,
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

  for (const strKey of ["description", "title", "pattern", "format"]) {
    if (strKey in schema && typeof schema[strKey] !== "string") {
      return { valid: false, error: `${at}.${strKey} must be a string` };
    }
  }

  for (const lenKey of ["minLength", "maxLength"]) {
    if (lenKey in schema) {
      const val = schema[lenKey];
      if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
        return { valid: false, error: `${at}.${lenKey} must be a non-negative integer` };
      }
    }
  }

  for (const numKey of ["minimum", "maximum"]) {
    if (numKey in schema) {
      const val = schema[numKey];
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return { valid: false, error: `${at}.${numKey} must be a finite number` };
      }
    }
  }

  if ("additionalProperties" in schema) {
    const ap = schema.additionalProperties;
    if (typeof ap !== "boolean") {
      if (ap === null || typeof ap !== "object" || Array.isArray(ap)) {
        return {
          valid: false,
          error: `${at}.additionalProperties must be a boolean or a JSON Schema object`,
        };
      }
      const check = validateSchemaNode(ap, `${at}.additionalProperties`);
      if (!check.valid) return check;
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
      const check = validateSchemaNode(subschema, `${at}.properties.${prop}`);
      if (!check.valid) return check;
    }
  }

  if ("items" in schema) {
    const check = validateSchemaNode(schema.items, `${at}.items`);
    if (!check.valid) return check;
  }

  for (const combiner of ["anyOf", "oneOf", "allOf"]) {
    if (combiner in schema) {
      if (!Array.isArray(schema[combiner]) || schema[combiner].length === 0) {
        return { valid: false, error: `${at}.${combiner} must be a non-empty array` };
      }
      for (let i = 0; i < schema[combiner].length; i += 1) {
        const check = validateSchemaNode(schema[combiner][i], `${at}.${combiner}[${i}]`);
        if (!check.valid) return check;
      }
    }
  }

  return { valid: true };
}

/**
 * Validate that a schema fits Copilot's WorkflowJsonSchema vocabulary,
 * including structural keywords and recorded non-enforced keywords.
 * Returns `{ valid: true }` or `{ valid: false, error: string }`.
 */
export function validateWorkflowJsonSchema(schema, at = "argsSchema") {
  if (schema === undefined) {
    return { valid: true };
  }
  return validateSchemaNode(schema, at);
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
    if (phase.detail !== undefined && typeof phase.detail !== "string") {
      return { valid: false, error: `Phase "${phase.title}" detail must be a string` };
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
  if (
    meta.limits !== undefined &&
    (meta.limits === null || typeof meta.limits !== "object" || Array.isArray(meta.limits))
  ) {
    return { valid: false, error: "Workflow meta.limits must be an object" };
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
  return path.resolve(copilotHome, "workflows");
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

function isInsideDirectory(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Resolve the path to the persistent trusted-projects registry JSON file.
 */
export function getTrustFilePath(options = {}) {
  if (options.trustFilePath) {
    return path.resolve(options.trustFilePath);
  }
  const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  return path.resolve(copilotHome, "extensions", "ultracode", "trusted-projects.json");
}

/**
 * Compute the canonical trust key for a project directory: `realpath(gitRoot || cwd)`.
 */
export async function resolveProjectTrustKey(cwd = process.cwd()) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  let gitRoot = await findGitRoot(resolvedCwd);
  if (!gitRoot) {
    try {
      const realCwd = await realpath(resolvedCwd);
      if (realCwd !== resolvedCwd) {
        gitRoot = await findGitRoot(realCwd);
      }
    } catch {
      // Non-existent cwd falls back below.
    }
  }
  const base = gitRoot || resolvedCwd;
  try {
    return await realpath(base);
  } catch {
    return path.resolve(base);
  }
}

async function readTrustedProjectsSet(trustFilePath) {
  let raw;
  try {
    raw = await readFile(trustFilePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return new Set();
    return new Set();
  }

  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.trustedProjects)
        ? parsed.trustedProjects
        : [];
    return new Set(list.filter((item) => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

async function writeTrustedProjectsSet(trustFilePath, trustedSet) {
  try {
    const existing = await lstat(trustFilePath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked trust file: ${trustFilePath}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Trust file path is not a regular file: ${trustFilePath}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  const dir = path.dirname(trustFilePath);
  let dirExists = false;
  try {
    const dirStat = await stat(dir);
    if (!dirStat.isDirectory()) {
      throw new Error(`Trust registry parent path is not a directory: ${dir}`);
    }
    dirExists = true;
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (!dirExists) {
    await mkdir(dir, { recursive: true });
  }

  const payload = JSON.stringify(
    {
      version: 1,
      trustedProjects: Array.from(trustedSet).sort(),
    },
    null,
    2
  ) + "\n";

  const tmpPath = path.join(
    dir,
    `.${path.basename(trustFilePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, trustFilePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Check whether project-scoped `.copilot/workflows/` execution is explicitly trusted
 * for the repository containing `cwd`.
 */
export async function isProjectTrusted({ cwd = process.cwd(), trustFilePath } = {}) {
  const resolvedTrustFile = getTrustFilePath({ trustFilePath });
  const projectKey = await resolveProjectTrustKey(cwd);
  const trustedSet = await readTrustedProjectsSet(resolvedTrustFile);
  return trustedSet.has(projectKey);
}

/**
 * Add the canonical project root for `cwd` to `trusted-projects.json`.
 */
export async function trustProject({ cwd = process.cwd(), trustFilePath } = {}) {
  const resolvedTrustFile = getTrustFilePath({ trustFilePath });
  const projectKey = await resolveProjectTrustKey(cwd);
  const trustedSet = await readTrustedProjectsSet(resolvedTrustFile);
  trustedSet.add(projectKey);
  await writeTrustedProjectsSet(resolvedTrustFile, trustedSet);
  return {
    trusted: true,
    projectKey,
    trustFilePath: resolvedTrustFile,
  };
}

/**
 * Remove the canonical project root for `cwd` from `trusted-projects.json`.
 */
export async function untrustProject({ cwd = process.cwd(), trustFilePath } = {}) {
  const resolvedTrustFile = getTrustFilePath({ trustFilePath });
  const projectKey = await resolveProjectTrustKey(cwd);
  const trustedSet = await readTrustedProjectsSet(resolvedTrustFile);
  const removed = trustedSet.delete(projectKey);
  if (removed || (await pathExists(resolvedTrustFile))) {
    await writeTrustedProjectsSet(resolvedTrustFile, trustedSet);
  }
  return {
    trusted: false,
    projectKey,
    trustFilePath: resolvedTrustFile,
  };
}

/**
 * Check symlink safety for a workflows directory:
 * - For `scope === "personal"`: allow symlinked `~/.copilot` or `~/.copilot/workflows`
 *   (dotfiles compatibility), while requiring the resolved target to be an existing directory.
 * - For `scope === "project"`: refuse symlinked `.copilot` parent, symlinked `workflows` dir,
 *   and any `realpath` escaping `projectRoot`.
 */
async function inspectSafeWorkflowsDir(dirPath, { scope = "project", projectRoot = null } = {}) {
  if (scope === "personal") {
    let dirLstat;
    try {
      dirLstat = await lstat(dirPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { status: "missing" };
      }
      return { status: "rejected", reason: `Unable to stat ${dirPath}: ${err.message}` };
    }

    let resolvedStat = dirLstat;
    if (dirLstat.isSymbolicLink()) {
      try {
        resolvedStat = await stat(dirPath);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          return {
            status: "rejected",
            reason: `Workflows symlink target does not exist: ${dirPath}`,
          };
        }
        return { status: "rejected", reason: `Unable to stat ${dirPath}: ${err.message}` };
      }
    }

    if (!resolvedStat.isDirectory()) {
      return {
        status: "rejected",
        reason: `Workflows path is not a directory: ${dirPath}`,
      };
    }

    const realDir = await realpath(dirPath);
    return { status: "ok", realDir };
  }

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
  if (projectRoot && !isInsideDirectory(projectRoot, realDir)) {
    return {
      status: "rejected",
      reason: `Refusing to load workflows resolving outside project directory: ${dirPath}`,
    };
  }

  return { status: "ok", realDir };
}

/**
 * Check Claude-style symlink & containment safety for a single workflow file.
 * Always rejects symlinked target files (in both personal and project scopes).
 */
async function inspectSafeWorkflowFile(filePath, realDir, { projectRoot = null } = {}) {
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
  if (!isInsideDirectory(realDir, realFile)) {
    return {
      ok: false,
      reason: `Refusing workflow file resolving outside workflows directory: ${filePath}`,
    };
  }
  if (projectRoot && !isInsideDirectory(projectRoot, realFile)) {
    return {
      ok: false,
      reason: `Refusing workflow file resolving outside project directory: ${filePath}`,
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

async function scanWorkflowDir(dir, { scope, projectRoot = null }) {
  const entriesOut = [];
  const warnings = [];

  const dirCheck = await inspectSafeWorkflowsDir(dir, { scope, projectRoot });
  if (dirCheck.status === "missing") {
    return { entries: entriesOut, warnings };
  }
  if (dirCheck.status === "rejected") {
    warnings.push({
      scope,
      path: dir,
      reason: dirCheck.reason,
    });
    return { entries: entriesOut, warnings };
  }

  let dirEntries;
  try {
    dirEntries = await readdir(dir);
  } catch (err) {
    warnings.push({
      scope,
      path: dir,
      reason: `Unable to read directory: ${err.message}`,
    });
    return { entries: entriesOut, warnings };
  }

  dirEntries.sort();
  for (const entryName of dirEntries) {
    if (!entryName.endsWith(".mjs") && !entryName.endsWith(".js")) {
      continue;
    }

    const stem = entryName.replace(/\.(mjs|js)$/, "");
    const filePath = path.join(dir, entryName);

    if (!isValidWorkflowName(stem)) {
      warnings.push({
        scope,
        path: filePath,
        reason: `Invalid workflow filename "${entryName}": stem must match ${WORKFLOW_NAME_RE}`,
      });
      continue;
    }

    const fileCheck = await inspectSafeWorkflowFile(filePath, dirCheck.realDir, { projectRoot });
    if (!fileCheck.ok) {
      warnings.push({
        scope,
        path: filePath,
        reason: fileCheck.reason,
      });
      continue;
    }

    entriesOut.push({
      name: stem,
      scope,
      fileName: entryName,
      filePath,
      dir,
      realFile: fileCheck.realFile,
      mtimeMs: fileCheck.mtimeMs,
    });
  }

  return { entries: entriesOut, warnings };
}

async function scanProjectWorkflowsInternal({ cwd = process.cwd(), projectDirs } = {}) {
  const projectKey = await resolveProjectTrustKey(cwd);
  const resolvedProjectDirs = await getProjectWorkflowsDirs(cwd, { projectDirs });
  const enforceProjectRoot = !projectDirs ? projectKey : null;

  const entries = [];
  const warnings = [];

  for (const dir of resolvedProjectDirs) {
    const scan = await scanWorkflowDir(dir, {
      scope: "project",
      projectRoot: enforceProjectRoot,
    });
    entries.push(...scan.entries);
    warnings.push(...scan.warnings);
  }

  return {
    projectKey,
    projectDirs: resolvedProjectDirs,
    entries,
    warnings,
  };
}

/**
 * Inspect candidate project `.copilot/workflows/` files without ever executing `import()`.
 */
export async function inspectProjectWorkflows({ cwd = process.cwd(), projectDirs } = {}) {
  const scan = await scanProjectWorkflowsInternal({ cwd, projectDirs });
  return {
    projectKey: scan.projectKey,
    projectDirs: scan.projectDirs,
    files: scan.entries.map(({ name, scope, fileName, filePath, dir }) => ({
      name,
      scope,
      fileName,
      filePath,
      dir,
    })),
    warnings: scan.warnings,
  };
}

/**
 * Discover saved workflows across personal (~/.copilot/workflows) and project
 * (.copilot/workflows walking up from cwd to git root).
 *
 * Personal workflows always auto-load (allowing symlinked `~/.copilot` for dotfiles,
 * while rejecting symlinked target files).
 * Project workflows are opt-in via `trusted-projects.json`: when untrusted, project
 * files are inspected without calling `import()` and returned in `untrustedProjectWorkflows`.
 * When trusted, project workflows override personal workflows of the same name and
 * closer project directories override ancestor directories.
 */
export async function discoverSavedWorkflows({
  cwd = process.cwd(),
  personalDir,
  projectDirs,
  trustFilePath,
  trustProjectOverride,
} = {}) {
  const resolvedPersonalDir = getPersonalWorkflowsDir({ personalDir });
  const personalScan = await scanWorkflowDir(resolvedPersonalDir, { scope: "personal" });
  const projectScan = await scanProjectWorkflowsInternal({ cwd, projectDirs });

  const projectTrusted =
    typeof trustProjectOverride === "boolean"
      ? trustProjectOverride
      : await isProjectTrusted({ cwd, trustFilePath });

  const byName = new Map();
  const warnings = [...personalScan.warnings, ...projectScan.warnings];
  const overridden = [];

  const entriesToLoad = projectTrusted
    ? [...personalScan.entries, ...projectScan.entries]
    : [...personalScan.entries];

  for (const entry of entriesToLoad) {
    let definition;
    try {
      definition = await importSavedWorkflowModule(entry.realFile, entry.mtimeMs);
    } catch (err) {
      warnings.push({
        scope: entry.scope,
        path: entry.filePath,
        reason: `Failed to import workflow: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const validation = validateWorkflowDefinition(definition, entry.name);
    if (!validation.valid) {
      warnings.push({
        scope: entry.scope,
        path: entry.filePath,
        reason: validation.error,
      });
      continue;
    }

    const record = {
      name: definition.meta.name,
      scope: entry.scope,
      filePath: entry.filePath,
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

  const untrustedProjectWorkflows = projectTrusted
    ? []
    : projectScan.entries.map(({ name, scope, fileName, filePath, dir }) => ({
        name,
        scope,
        fileName,
        filePath,
        dir,
      }));

  return {
    workflows: Array.from(byName.values()),
    warnings,
    overridden,
    personalDir: resolvedPersonalDir,
    projectDirs: projectScan.projectDirs,
    projectKey: projectScan.projectKey,
    projectTrusted,
    untrustedProjectWorkflows,
  };
}

/**
 * Determine the target workflows directory for save/delete operations.
 * For `scope: "project"` in a monorepo, selects the closest existing non-symlinked
 * `.copilot/workflows/` walking from `cwd` up to `gitRoot`, falling back to
 * `<gitRoot || cwd>/.copilot/workflows`.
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
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const gitRoot = await findGitRoot(resolvedCwd);
    const projectKey = await resolveProjectTrustKey(resolvedCwd);
    const candidates = await getProjectWorkflowsDirs(resolvedCwd);

    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const candidate = candidates[i];
      const check = await inspectSafeWorkflowsDir(candidate, {
        scope: "project",
        projectRoot: projectKey,
      });
      if (check.status === "ok") {
        return candidate;
      }
    }

    const base = gitRoot || resolvedCwd;
    return path.join(base, ".copilot", "workflows");
  }
  throw new Error(`Invalid scope "${scope}": expected "personal" or "project"`);
}

async function assertNoSymlinkForWrite(
  targetDir,
  filePath,
  { scope = "personal", projectRoot = null } = {}
) {
  if (scope === "project") {
    if (projectRoot) {
      let ancestor = targetDir;
      while (true) {
        try {
          await lstat(ancestor);
          const realAncestor = await realpath(ancestor);
          if (!isInsideDirectory(projectRoot, realAncestor)) {
            throw new Error(
              `Refusing to write workflows outside project directory: ${targetDir}`
            );
          }
          break;
        } catch (err) {
          if (err && err.code === "ENOENT") {
            const parent = path.dirname(ancestor);
            if (parent === ancestor) break;
            ancestor = parent;
            continue;
          }
          throw err;
        }
      }
    }

    const parent = path.dirname(targetDir);
    if (path.basename(parent) === ".copilot") {
      try {
        const pStat = await lstat(parent);
        if (pStat.isSymbolicLink()) {
          throw new Error(`Refusing to write through symlinked directory: ${parent}`);
        }
        if (!pStat.isDirectory()) {
          throw new Error(`Parent workflows path is not a directory: ${parent}`);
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
      if (projectRoot) {
        const realTargetDir = await realpath(targetDir);
        if (!isInsideDirectory(projectRoot, realTargetDir)) {
          throw new Error(
            `Refusing to write workflows outside project directory: ${targetDir}`
          );
        }
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  } else {
    try {
      const dLstat = await lstat(targetDir);
      let resolvedStat = dLstat;
      if (dLstat.isSymbolicLink()) {
        try {
          resolvedStat = await stat(targetDir);
        } catch (err) {
          if (err && err.code === "ENOENT") {
            throw new Error(`Workflows symlink target does not exist: ${targetDir}`);
          }
          throw err;
        }
      }
      if (!resolvedStat.isDirectory()) {
        throw new Error(`Target workflows path is not a directory: ${targetDir}`);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }

  try {
    const fStat = await lstat(filePath);
    if (fStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked file: ${filePath}`);
    }
    if (!fStat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${filePath}`);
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
 * Save a reusable workflow `.mjs` file atomically into personal or project workflows dir.
 * Writes and verifies a temporary module in the target directory before renaming into place,
 * so a failed post-write validation never leaves a broken `.mjs` file on disk.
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

  // Validate definition structure before touching disk.
  const precheck = validateWorkflowDefinition({ meta, run: () => {} }, name);
  if (!precheck.valid) {
    throw new Error(precheck.error);
  }

  const source = renderSavedWorkflowModule({ meta, runBody });
  const targetDir = await resolveTargetWorkflowsDir({ scope, cwd, personalDir, projectDir });
  const projectRoot = scope === "project" && !projectDir ? await resolveProjectTrustKey(cwd) : null;
  const filePath = path.join(targetDir, `${name}.mjs`);

  await assertNoSymlinkForWrite(targetDir, filePath, { scope, projectRoot });

  let dirAlreadyExists = false;
  try {
    const existingStat = await stat(targetDir);
    if (existingStat.isDirectory()) {
      dirAlreadyExists = true;
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (!dirAlreadyExists) {
    await mkdir(targetDir, { recursive: true });
  }

  const dirCheck = await inspectSafeWorkflowsDir(targetDir, { scope, projectRoot });
  if (dirCheck.status !== "ok") {
    throw new Error(dirCheck.reason || `Unable to verify workflows directory: ${targetDir}`);
  }

  const tmpFilePath = path.join(
    targetDir,
    `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp.mjs`
  );

  try {
    await writeFile(tmpFilePath, source, { encoding: "utf8", mode: 0o644 });

    const fileCheck = await inspectSafeWorkflowFile(tmpFilePath, dirCheck.realDir, { projectRoot });
    if (!fileCheck.ok) {
      throw new Error(fileCheck.reason);
    }
    const imported = await importSavedWorkflowModule(fileCheck.realFile, fileCheck.mtimeMs);
    const validation = validateWorkflowDefinition(imported, name);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    // Re-check destination is not a symlink before atomic rename.
    try {
      const destStat = await lstat(filePath);
      if (destStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlinked file: ${filePath}`);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }

    await rename(tmpFilePath, filePath);
  } catch (err) {
    await unlink(tmpFilePath).catch(() => {});
    throw err;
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

  let candidateDirs;
  let projectRoot = null;

  if (scope === "personal") {
    candidateDirs = [getPersonalWorkflowsDir({ personalDir })];
  } else if (scope === "project") {
    if (projectDir) {
      candidateDirs = [path.resolve(projectDir)];
    } else {
      projectRoot = await resolveProjectTrustKey(cwd);
      const allProjectDirs = await getProjectWorkflowsDirs(cwd);
      candidateDirs = [...allProjectDirs].reverse();
    }
  } else {
    throw new Error(`Invalid scope "${scope}": expected "personal" or "project"`);
  }

  let existingDirCount = 0;

  for (const targetDir of candidateDirs) {
    const dirCheck = await inspectSafeWorkflowsDir(targetDir, { scope, projectRoot });
    if (dirCheck.status === "missing") {
      continue;
    }
    if (dirCheck.status === "rejected") {
      throw new Error(dirCheck.reason);
    }

    existingDirCount += 1;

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
      if (!isInsideDirectory(dirCheck.realDir, realCandidate)) {
        throw new Error(`Refusing to delete file outside workflows directory: ${candidate}`);
      }
      if (projectRoot && !isInsideDirectory(projectRoot, realCandidate)) {
        throw new Error(`Refusing to delete file outside project directory: ${candidate}`);
      }
      await unlink(candidate);
      return { deleted: true, name, scope, filePath: candidate };
    }
  }

  const fallbackDir = candidateDirs[0];
  if (existingDirCount === 0) {
    return {
      deleted: false,
      name,
      scope,
      reason: `Workflows directory does not exist: ${fallbackDir}`,
    };
  }

  return {
    deleted: false,
    name,
    scope,
    reason: `Saved workflow "${name}" not found in ${fallbackDir}`,
  };
}
