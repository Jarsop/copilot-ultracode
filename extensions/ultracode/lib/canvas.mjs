import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createUltracodeController } from "./controller.mjs";
import { VALID_VIEWS } from "./state.mjs";

export const ULTRACODE_CANVAS_ID = "ultracode";
export const ULTRACODE_CANVAS_INSTANCE_ID = "ultracode-panel";

const MAX_BODY_BYTES = 64 * 1024;
const VALID_VIEW_SET = new Set(VALID_VIEWS);
const VALID_MODES = new Set(["off", "on", "xhigh"]);
const VALID_DELETE_SCOPES = new Set(["personal", "project"]);
const PROGRESS_ROUTE_RE = /^\/api\/runs\/([^/]+)\/progress$/;

const STATIC_ASSETS = Object.freeze({
  "/": {
    fileUrl: new URL("./canvas-ui/index.html", import.meta.url),
    contentType: "text/html; charset=utf-8",
  },
  "/styles.css": {
    fileUrl: new URL("./canvas-ui/styles.css", import.meta.url),
    contentType: "text/css; charset=utf-8",
  },
  "/app.js": {
    fileUrl: new URL("./canvas-ui/app.js", import.meta.url),
    contentType: "application/javascript; charset=utf-8",
  },
});

function normalizeView(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return VALID_VIEW_SET.has(trimmed) ? trimmed : null;
}

function extractOpenInstances(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.instances)) return result.instances;
  if (Array.isArray(result?.canvases)) return result.canvases;
  if (Array.isArray(result?.panels)) return result.panels;
  return [];
}

function parseOptionalIntParam(raw, name, { min = 0 } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    return undefined;
  }
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`Query parameter "${name}" must be an integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`Query parameter "${name}" must be an integer >= ${min}.`);
  }
  return parsed;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * Create the native Copilot Desktop Canvas for Ultracode.
 * Delegates all business logic to `controller` and falls back cleanly when
 * `sdk.createCanvas` is absent (older CLI runtimes).
 */
export function createUltracodeCanvasController({
  sdk,
  getSession,
  state,
  controller: providedController,
  workflowRegistry,
  dynamicWorkflowsAvailable = false,
}) {
  const servers = new Map(); // instanceId -> { server, url, sseClients, keepalive }
  const assetCache = new Map();
  const CanvasErrorCtor = sdk?.CanvasError;

  const controller =
    providedController ||
    createUltracodeController({
      getSession,
      state,
      workflowRegistry: workflowRegistry || new Map(),
      dynamicWorkflowsAvailable,
    });

  function makeCanvasError(code, message) {
    if (typeof CanvasErrorCtor === "function") {
      return new CanvasErrorCtor(code, message);
    }
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function toCanvasError(err, fallbackCode = "action_failed") {
    if (typeof CanvasErrorCtor === "function" && err instanceof CanvasErrorCtor) {
      return err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return makeCanvasError(fallbackCode, message);
  }

  async function loadStaticAsset(pathname) {
    const asset = STATIC_ASSETS[pathname];
    if (!asset) return null;
    let body = assetCache.get(pathname);
    if (body === undefined) {
      body = await readFile(asset.fileUrl, "utf8");
      assetCache.set(pathname, body);
    }
    return { contentType: asset.contentType, body };
  }

  async function buildStatePayload() {
    return controller.buildDashboardState();
  }

  function broadcastUpdate() {
    const payload = `event: state\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const entry of servers.values()) {
      for (const client of entry.sseClients) {
        try {
          client.write(payload);
        } catch {
          entry.sseClients.delete(client);
        }
      }
    }
  }

  const unsubscribeState = state.subscribe(() => {
    broadcastUpdate();
  });

  async function startServer(instanceId) {
    const sseClients = new Set();
    const server = createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

        if (req.method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, reqUrl.pathname)) {
          const asset = await loadStaticAsset(reqUrl.pathname);
          res.writeHead(200, {
            "Content-Type": asset.contentType,
            "Cache-Control": "no-store",
          });
          res.end(asset.body);
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/state") {
          const payload = await buildStatePayload();
          sendJson(res, 200, payload);
          return;
        }

        if (req.method === "GET") {
          const progressMatch = PROGRESS_ROUTE_RE.exec(reqUrl.pathname);
          if (progressMatch) {
            let runId;
            try {
              runId = decodeURIComponent(progressMatch[1]);
            } catch {
              sendJson(res, 400, { error: "Invalid runId encoding." });
              return;
            }
            const beforeSeq = parseOptionalIntParam(
              reqUrl.searchParams.get("beforeSeq"),
              "beforeSeq",
              { min: 0 }
            );
            const afterSeq = parseOptionalIntParam(
              reqUrl.searchParams.get("afterSeq"),
              "afterSeq",
              { min: 0 }
            );
            const limit = parseOptionalIntParam(
              reqUrl.searchParams.get("limit"),
              "limit",
              { min: 1 }
            );
            const opts = {};
            if (beforeSeq !== undefined) opts.beforeSeq = beforeSeq;
            if (afterSeq !== undefined) opts.afterSeq = afterSeq;
            if (limit !== undefined) opts.limit = limit;

            const progress = await controller.getRunProgress(runId, opts);
            sendJson(res, 200, progress);
            return;
          }
        }

        if (req.method === "GET" && reqUrl.pathname === "/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(`event: state\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on("close", () => {
            sseClients.delete(res);
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/mode") {
          const body = await readJsonBody(req);
          const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "";
          if (!VALID_MODES.has(mode)) {
            sendJson(res, 400, {
              error: `Unsupported mode "${String(body.mode ?? body.action ?? "")}": expected "off", "on", or "xhigh".`,
            });
            return;
          }
          const result = await controller.setMode(mode, { command: `/ultracode ${mode}` });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/view") {
          const body = await readJsonBody(req);
          const view = normalizeView(body.view);
          if (!view) {
            sendJson(res, 400, {
              error: `Unsupported view "${String(body.view ?? "")}": expected "runs", "workflows", or "journal".`,
            });
            return;
          }
          state.setActiveView(view);
          sendJson(res, 200, { ok: true, activeView: state.activeView });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/workflows/run") {
          const body = await readJsonBody(req);
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!name) {
            sendJson(res, 400, { error: "Workflow name is required." });
            return;
          }
          if (workflowRegistry && !workflowRegistry.has(name)) {
            sendJson(res, 400, { error: `Unknown workflow "${name}".` });
            return;
          }
          const result = await controller.startWorkflow(name, body.rawArgs ?? "", {
            command: `/workflows run ${name}`,
          });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/workflows/delete") {
          const body = await readJsonBody(req);
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!name) {
            sendJson(res, 400, { error: "Workflow name is required." });
            return;
          }
          const scope =
            typeof body.scope === "string" && body.scope.trim()
              ? body.scope.trim().toLowerCase()
              : "personal";
          if (!VALID_DELETE_SCOPES.has(scope)) {
            sendJson(res, 400, {
              error: `Unsupported delete scope "${scope}": expected "personal" or "project".`,
            });
            return;
          }
          const result = await controller.deleteSavedWorkflow(name, scope, {
            command: `/workflows delete ${name}`,
          });
          if (!result.deleted) {
            sendJson(res, 400, { error: result.message, ...result });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/workflows/control") {
          const body = await readJsonBody(req);
          const result = await controller.controlRun({
            action: body.action,
            runId: body.runId,
          });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/project/trust") {
          const body = await readJsonBody(req);
          if (typeof body.trusted !== "boolean") {
            sendJson(res, 400, { error: '"trusted" must be a boolean.' });
            return;
          }
          const result = body.trusted
            ? await controller.trustCurrentProject({ command: "/workflows trust" })
            : await controller.untrustCurrentProject({ command: "/workflows untrust" });
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const keepalive = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(": keepalive\n\n");
        } catch {
          sseClients.delete(client);
        }
      }
    }, 15_000);
    if (typeof keepalive.unref === "function") {
      keepalive.unref();
    }

    return {
      instanceId,
      server,
      url: `http://127.0.0.1:${port}/`,
      sseClients,
      keepalive,
    };
  }

  async function closeInstance(instanceId) {
    const entry = servers.get(instanceId);
    if (!entry) return;
    servers.delete(instanceId);
    clearInterval(entry.keepalive);
    for (const client of entry.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed clients.
      }
    }
    entry.sseClients.clear();
    await new Promise((resolve) => entry.server.close(() => resolve()));
  }

  async function closeAll() {
    unsubscribeState();
    const ids = Array.from(servers.keys());
    await Promise.all(ids.map((id) => closeInstance(id)));
  }

  async function openPanel(input = {}) {
    const view = normalizeView(input?.view);
    const runId =
      typeof input?.runId === "string" && input.runId.trim() ? input.runId.trim() : null;
    const message =
      typeof input?.message === "string" && input.message.trim() ? input.message.trim() : null;
    const focus = input?.focus !== false;

    if (view) {
      state.setActiveView(view);
    }
    if (runId && runId !== state.selectedRunId) {
      state.setSelectedRunId(runId);
    }

    const session = getSession();
    let existing = null;
    if (typeof session?.rpc?.canvas?.listOpen === "function") {
      try {
        const listed = await session.rpc.canvas.listOpen();
        const openInstances = extractOpenInstances(listed);
        existing =
          openInstances.find(
            (item) =>
              item?.canvasId === ULTRACODE_CANVAS_ID &&
              typeof item?.instanceId === "string" &&
              item.instanceId.trim().length > 0
          ) || null;
      } catch {
        existing = null;
      }
    }

    if (existing && !focus) {
      broadcastUpdate();
      return true;
    }

    if (typeof session?.rpc?.canvas?.open !== "function") {
      return false;
    }

    try {
      const sanitizedInput = {};
      if (view) sanitizedInput.view = view;
      if (runId) sanitizedInput.runId = runId;
      if (message) sanitizedInput.message = message;

      await session.rpc.canvas.open({
        canvasId: ULTRACODE_CANVAS_ID,
        instanceId: existing?.instanceId || ULTRACODE_CANVAS_INSTANCE_ID,
        input: Object.keys(sanitizedInput).length > 0 ? sanitizedInput : undefined,
      });
      broadcastUpdate();
      return true;
    } catch {
      // CLI or hosts without canvas support fail cleanly here.
      return false;
    }
  }

  const canvas =
    typeof sdk?.createCanvas === "function"
      ? sdk.createCanvas({
          id: ULTRACODE_CANVAS_ID,
          displayName: "Ultracode",
          description:
            "Interactive Ultracode dashboard showing session mode, registered workflows, project trust, live Dynamic Workflow runs, and command journal.",
          inputSchema: {
            type: "object",
            properties: {
              view: { type: "string", enum: [...VALID_VIEWS] },
              runId: { type: "string" },
              message: { type: "string" },
            },
            additionalProperties: false,
          },
          actions: [
            {
              name: "get_state",
              description:
                "Return the current Ultracode mode, active model, project trust, workflows, runs, and journal.",
              handler: async () => {
                try {
                  return await buildStatePayload();
                } catch (err) {
                  throw toCanvasError(err, "state_error");
                }
              },
            },
            {
              name: "set_mode",
              description:
                "Enable or disable Ultracode mode for this session (optionally with xhigh effort).",
              inputSchema: {
                type: "object",
                required: ["enabled"],
                properties: {
                  enabled: { type: "boolean" },
                  reasoningEffort: { type: ["string", "null"], enum: ["xhigh", null] },
                },
                additionalProperties: false,
              },
              handler: async (ctx) => {
                if (typeof ctx?.input?.enabled !== "boolean") {
                  throw makeCanvasError("invalid_input", '"enabled" must be a boolean.');
                }
                const effort = ctx.input.reasoningEffort ?? null;
                if (effort !== null && effort !== "xhigh") {
                  throw makeCanvasError(
                    "invalid_input",
                    'reasoningEffort must be "xhigh" or null.'
                  );
                }
                const targetMode = !ctx.input.enabled
                  ? "off"
                  : effort === "xhigh"
                    ? "xhigh"
                    : "on";
                try {
                  await controller.setMode(targetMode, { command: `/ultracode ${targetMode}` });
                  return await buildStatePayload();
                } catch (err) {
                  throw toCanvasError(err, "mode_error");
                }
              },
            },
            {
              name: "refresh",
              description:
                "Refresh live runs and push an update to open Ultracode canvas panels.",
              inputSchema: {
                type: "object",
                properties: {
                  view: { type: "string", enum: [...VALID_VIEWS] },
                  runId: { type: "string" },
                },
                additionalProperties: false,
              },
              handler: async (ctx) => {
                if (ctx?.input?.view !== undefined) {
                  const view = normalizeView(ctx.input.view);
                  if (!view) {
                    throw makeCanvasError(
                      "invalid_input",
                      `Invalid view "${String(ctx.input.view)}": expected "runs", "workflows", or "journal".`
                    );
                  }
                  state.setActiveView(view);
                }
                if (typeof ctx?.input?.runId === "string" && ctx.input.runId.trim()) {
                  state.setSelectedRunId(ctx.input.runId.trim());
                }
                broadcastUpdate();
                try {
                  return await buildStatePayload();
                } catch (err) {
                  throw toCanvasError(err, "refresh_error");
                }
              },
            },
          ],
          open: async (ctx) => {
            if (!ctx?.instanceId || typeof ctx.instanceId !== "string" || !ctx.instanceId.trim()) {
              throw makeCanvasError("invalid_instance", "instanceId is required.");
            }
            if (ctx.input?.view !== undefined) {
              const view = normalizeView(ctx.input.view);
              if (view) {
                state.setActiveView(view);
              }
            }
            if (typeof ctx.input?.runId === "string" && ctx.input.runId.trim()) {
              const nextRunId = ctx.input.runId.trim();
              if (nextRunId !== state.selectedRunId) {
                state.setSelectedRunId(nextRunId);
              }
            }
            if (typeof ctx.input?.message === "string" && ctx.input.message.trim()) {
              const msg = ctx.input.message.trim();
              const last = state.snapshot().lastNotice;
              if (!last || last.message !== msg) {
                state.recordNotice({ command: "canvas", message: msg, level: "info" });
              }
            }

            let entry = servers.get(ctx.instanceId);
            if (!entry) {
              entry = await startServer(ctx.instanceId);
              servers.set(ctx.instanceId, entry);
            } else {
              broadcastUpdate();
            }
            return {
              url: entry.url,
              title: "Ultracode",
              status: state.enabled
                ? state.reasoningEffortRequested
                  ? `ON · ${state.reasoningEffortRequested}`
                  : "ON"
                : "OFF",
            };
          },
          onClose: async (ctx) => {
            if (ctx?.instanceId) {
              await closeInstance(ctx.instanceId);
            }
          },
        })
      : null;

  return {
    canvas,
    openPanel,
    broadcastUpdate,
    buildStatePayload,
    closeInstance,
    closeAll,
  };
}
