# copilot-ultracode

A native port of Claude Code's **Ultracode** mode for **GitHub Copilot CLI** and **GitHub Copilot Desktop**.

Built with zero external runtime dependencies (pure Node.js ES modules + `@microsoft/copilot-sdk/extension`) on top of Copilot's native **Dynamic Workflows** (`defineWorkflow`), eager extension hooks, slash commands, agent tools, and skills.

## Features

1. **Keyword trigger (`ultracode`)**:
   - `onUserPromptSubmitted` hook detects standalone `ultracode` (case-insensitive, including punctuation such as `ultracode:` or `(ultracode)`).
   - Ignores `` `ultracode` `` in inline backticks, fenced code blocks (```` ``` ```` / `~~~`), slash commands (`/ultracode ...`), and compound identifiers (`copilot-ultracode`, `ultracode_status`, `skills/ultracode`).
   - Activates Ultracode orchestration guidance for that turn without mutating persistent session defaults.

2. **Session toggle (`/ultracode`)**:
   - `/ultracode` — toggle session-wide Ultracode mode on/off (in-memory, session-only).
   - `/ultracode on` — enable session-wide Ultracode mode, leaving reasoning effort unchanged (matching Claude Code v2.1.284+).
   - `/ultracode off` — disable session-wide Ultracode mode.
   - `/ultracode status` — inspect mode, model/reasoning effort, Dynamic Workflows availability, and registered workflows.
   - `/ultracode xhigh` — enable session-wide Ultracode mode and request `reasoningEffort: "xhigh"` via `session.setModel(...)` when supported.
   - `/ultracode <task>` — activate Ultracode for a single task and dispatch it immediately.

3. **Reusable saved workflows**:
   - Stored in `~/.copilot/workflows/` (personal) and `.copilot/workflows/` (project, walking up from `cwd` to git root; project overrides personal).
   - Strict symlink-rejection and path-containment safety checks (no-follow verification on directories and files).
   - Auto-registers each non-reserved saved workflow as a native Dynamic Workflow and a `/<name>` slash command on startup.
   - Manage runs and workflows with `/workflows [list|runs|inspect|pause|resume|cancel|run]` and agent tools:
     - `ultracode_save_workflow`
     - `ultracode_list_saved_workflows`
     - `ultracode_delete_workflow`
     - `ultracode_status`
     - `ultracode_set_mode`

4. **Bundled Dynamic Workflows**:
   - `deep-research` (plus `/deep-research <question>`) — decomposes a question into research angles, gathers & cross-checks sources, adversarially verifies each claim (labeling unverifiable claims as `unverified` rather than `refuted`), and synthesizes a cited report.
   - `audit-and-verify` — discovers target files, audits each file and adversarially verifies findings via `ctx.pipeline`, then deduplicates and ranks confirmed findings.
   - `parallel-review` — reviews target/changed files concurrently via `ctx.parallel`, then merges and ranks findings into one concise report.
   - `fix-until-green` — runs a verification command via an agent, diagnoses & applies minimal fixes, and iterates until checks pass or 2 consecutive rounds make no progress.

5. **Ultracode skill (`skills/ultracode/`)**:
   - Teaches Copilot the Ultracode orchestration discipline and Copilot's exact Dynamic Workflows API (`dynamic_workflows_manage`, `run_dynamic_workflow`, `defineWorkflow`, unique `label` memoization rules, `null` guards, `ctx.pipeline` vs `ctx.parallel`, `WorkflowJsonSchema` subset rules).

## Installation

### Local user installation (Copilot CLI & Copilot Desktop)

```bash
node scripts/install.mjs
```

This copies (without symlinks, for Protected Mode compatibility):
- `extensions/ultracode/` -> `~/.copilot/extensions/ultracode/`
- `skills/ultracode/` -> `~/.copilot/skills/ultracode/`

To install into a custom Copilot home directory or preview changes:

```bash
node scripts/install.mjs --dry-run
node scripts/install.mjs --target /path/to/.copilot
```

To uninstall (preserving `~/.copilot/workflows/`):

```bash
node scripts/uninstall.mjs
```

## Runtime compatibility (Copilot CLI 1.0.109 vs Desktop 1.0.115-7+)

- Uses legacy top-level `joinSession({ tools, commands, hooks, workflows })` options, which Copilot SDK 1.0.115-7 automatically migrates while remaining compatible with older CLIs (such as 1.0.109).
- Dynamically checks for `defineWorkflow` and `session.workflow` at runtime: on Copilot CLI / Desktop builds with Dynamic Workflows (e.g. 1.0.115-7), all bundled and saved workflows register natively; on older CLI versions without Dynamic Workflows, the keyword hook, `/ultracode` toggle, saved-workflow CRUD tools, and skill continue working cleanly without crashing.
- Intentionally omits `extension.json` so the extension starts eagerly and `onUserPromptSubmitted` hooks plus pre-registered Dynamic Workflows are active from turn 1.

## Testing

```bash
node --test test/*.test.mjs
```
