import * as copilotSdk from "@microsoft/copilot-sdk/extension";
import { startUltracodeExtension } from "./lib/runtime.mjs";

// Eagerly join the foreground session (no extension.json sidecar) so
// onUserPromptSubmitted keyword hooks and Dynamic Workflows are active from turn 1.
await startUltracodeExtension({
  sdk: copilotSdk,
  cwd: process.cwd(),
});
