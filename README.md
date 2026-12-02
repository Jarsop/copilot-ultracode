# copilot-ultracode

A lean, native port of Claude Code's **Ultracode** mode for **GitHub Copilot CLI** and **GitHub Copilot Desktop** (`1.0.115-7+`).

Built with zero external runtime dependencies (pure Node.js `>=20` ES modules + `@microsoft/copilot-sdk/extension`) on top of Copilot's native **Dynamic Workflows** (`defineWorkflow`), interactive **Canvases** (`createCanvas`), eager extension hooks, slash commands, focused agent tools, and skills.

## Requirements

- **GitHub Copilot CLI / Desktop `1.0.115-7+`** (modern `joinSession({ tools: { definitions }, interaction: { commands }, hooks: { handlers }, canvases: { definitions }, workflows })` API)
- **Node.js `>=20.0.0`**

## Features

### 1. Strict keyword trigger (`ultracode: <task>`)
- `onUserPromptSubmitted` activates one-shot Ultracode guidance **only** when the human prompt begins with the explicit prefix `ultracode: <task>` (`^ultracode:\s+\S`, case-insensitive).
- Strips host-injected XML envelopes (`<canvas-context>`, `<cross_session_message>`, `<system_reminder>`, `<current_datetime>`, `<app_user_message_source_json>`) and Markdown fenced/inline code before matching.
- Zero false positives on `<canvas-context>` payloads, ordinary prose mentioning `ultracode`, slash commands (`/ultracode ...`), or code blocks.
- Does not mutate persistent session mode.

### 2. Session control (`/ultracode`)
- `/ultracode` — open/focus the Ultracode Canvas (or emit CLI status) without changing `ON`/`OFF` state.
- `/ultracode on` — enable session-wide Ultracode mode, leaving reasoning effort unchanged.
- `/ultracode off` — disable session-wide Ultracode mode.
- `/ultracode xhigh` — enable session-wide Ultracode mode and request `reasoningEffort: "xhigh"` via `session.setModel(...)` when supported.
- `/ultracode status` — inspect current mode, requested effort, active model, Dynamic Workflows availability, project trust status, registered workflows, and session activation counts.
- `/ultracode <task>` — arm Ultracode for a single turn and dispatch `<task>` immediately.
- Session state (`enabled`, `reasoningEffortRequested`, `selectedRunId`, `activeView`, `activations`, `notices`) persists in `session.workspacePath/ultracode-state.json` across `extensions_reload`.

### 3. Reusable saved workflows & opt-in project trust
- **Personal workflows (`~/.copilot/workflows/`)**: auto-loaded on startup. Supports symlinked `~/.copilot` / `~/.copilot/workflows` directories for dotfiles setups while strictly rejecting symlinked target workflow files.
- **Project workflows (`.copilot/workflows/`)**: **opt-in by default** — no project `.mjs` file is ever imported until the repository is explicitly trusted.
  - Trust decisions are stored by canonical repository realpath in `~/.copilot/extensions/ultracode/trusted-projects.json`.
  - Use `/workflows trust` and `/workflows untrust`, or the trust banner in the Canvas **Workflows** tab (which lists detected files before any `import()`), then run `extensions_reload`.
  - Enforces strict no-symlink checks on `.copilot`, `workflows`, and workflow files.
  - When saving a `project`-scoped workflow inside a monorepo, writes to the closest existing `.copilot/workflows/` between `cwd` and git root (falling back to `<gitRoot>/.copilot/workflows`).
- Eligible non-reserved saved workflows auto-register as native Dynamic Workflows and `/<name>` slash commands on startup.
- Manage workflows and runs with:
  `/workflows [list|runs|inspect|pause|resume|cancel|run|trust|untrust|delete|help]`
  - `resume` is non-blocking (starts resumption in the background and streams progress via `workflow.run_updated`).
- **2 focused agent tools**:
  - `ultracode_save_workflow` — validates `WorkflowJsonSchema`, symlink safety, and JS syntax before saving a `.mjs` workflow to `personal` or `project` scope.
  - `ultracode_delete_workflow` — deletes a saved workflow by name and scope (refusing symlinks).

### 4. Bundled Dynamic Workflow (`deep-research`)
- `deep-research` (and `/deep-research <question>`) is the sole bundled workflow.
- **3 phases**: `Decompose` → `Research & Verify` → `Synthesize`.
- Fans out research across distinct angles, gathers cited claims, adversarially verifies every claim (explicitly separating `verified`, `unverified`, and `refuted` — never labeling unverifiable claims as `refuted`), and synthesizes a cited Markdown report.
- Every structured-output object schema sets `additionalProperties: false` with all properties listed in `required` for native CAPI structured outputs.
- Arguments: `{ question: string, angles?: string[], maxAngles?: integer, context?: string }`.

### 5. Copilot Desktop Canvas v2 (`ultracode`)
- Implemented in `extensions/ultracode/lib/canvas.mjs` with extracted frontend assets in `extensions/ultracode/lib/canvas-ui/{index.html,styles.css,app.js}`.
- Reuses an already-open `ultracode` panel via `session.rpc.canvas.listOpen()` instead of creating duplicates; mode changes (`on`/`off`/`xhigh`) update open panels silently over SSE.
- **Compact header** with explicit segmented mode control: **`OFF` | `ON` | `ON · xhigh`**.
- **3 tabs** driven by the Canvas `view` parameter:
  - **Runs** — live runs list and drill-down built on the real SDK `WorkflowRunDetail` schema (`progress.records[].text`, paginated `getRunProgress`, `consumed.nanoAiu`, `phases`, filterable `agents`, `terminal.failure`/`error`) with Inspect, Pause, non-blocking Resume, and Cancel controls.
  - **Workflows** — bundled and saved workflows with inline Run form + micro-confirmation, delete controls, and opt-in project trust banner; DOM-patched SSE updates preserve in-progress form inputs.
  - **Journal** — recent slash-command outputs and session notices.
- Exposes Canvas actions: `get_state`, `set_mode`, and `refresh`.
- Continues emitting `session.log()` for Copilot CLI's terminal timeline and degrades gracefully on runtimes without Canvas support.

### 6. Ultracode skill (`skills/ultracode/`)
- Concise orchestration skill (`SKILL.md` + `references/workflow-patterns.md`) aligned with Copilot SDK `1.0.115-7+` Dynamic Workflows conventions.

## Installation

### Local user installation (Copilot CLI & Copilot Desktop)

```bash
node scripts/install.mjs
```

This copies files recursively without symlinks (for Protected Mode compatibility):
- `extensions/ultracode/` (including `lib/canvas-ui/`) → `~/.copilot/extensions/ultracode/`
- `skills/ultracode/` → `~/.copilot/skills/ultracode/`
- Preserves any existing `~/.copilot/extensions/ultracode/trusted-projects.json` across upgrades and reinstalls.

Preview changes or target a custom Copilot home directory (`--target`, `--copilot-home`, or `COPILOT_HOME`):

```bash
node scripts/install.mjs --dry-run
node scripts/install.mjs --target /path/to/.copilot
node scripts/install.mjs --copilot-home /path/to/.copilot
```

> If your `~/.copilot` is a symlink (dotfiles setup), pass `--copilot-home` / `--target` pointing to the resolved target directory — the installer refuses to write through symlinked destinations.

### Uninstallation

```bash
node scripts/uninstall.mjs
```

Removes the installed extension files and skill while preserving:
- `~/.copilot/workflows/` (user-authored saved workflows)
- `~/.copilot/extensions/ultracode/trusted-projects.json` (project trust registry)

Supports the same `--target`, `--copilot-home`, `--dry-run`, and `--help` flags via the shared `scripts/cli-args.mjs` parser.

## Runtime notes

- Intentionally omits `extensions/ultracode/extension.json` so the extension starts eagerly and `onUserPromptSubmitted` hooks plus pre-registered Dynamic Workflows are active from turn 1.
- Dynamically checks for `defineWorkflow`, `session.workflow`, and `createCanvas` / `session.rpc.canvas` at runtime so runtimes without Canvas or Dynamic Workflows support degrade cleanly without crashing.

## Testing

```bash
node --test test/*.test.mjs
```
