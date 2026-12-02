import test from "node:test";
import assert from "node:assert/strict";
import {
  hasUltracodeKeyword,
  stripCodeAndCommands,
  stripXmlEnvelopes,
} from "../extensions/ultracode/lib/keyword-trigger.mjs";

test("triggers strictly on leading `ultracode: <task>` prefix (case-insensitive)", () => {
  const positives = [
    "ultracode: audite src/auth.ts",
    "ULTRACODE: compare X et Y",
    "UltraCode: audit this entire module",
    "   ultracode:   multi-space task",
    "\n\tultracode:\trefactor parser",
    "ultracode:\nreview the diff",
    "<current_datetime>2026-12-02T22:00:00Z</current_datetime>\nultracode: research WebGPU",
    '<canvas-context canvasId="ultracode">open panel</canvas-context>\n<app_user_message_source_json>{"id":"1"}</app_user_message_source_json>\nultracode: inspect auth\n<system_reminder>context</system_reminder>',
    "<canvas-context />ultracode: check build",
  ];

  for (const prompt of positives) {
    assert.equal(hasUltracodeKeyword(prompt), true, `Expected match for: ${JSON.stringify(prompt)}`);
  }
});

test("blocks live <canvas-context> false positive and all host XML envelopes", () => {
  const negatives = [
    "<canvas-context>ultracode panel</canvas-context>\nLance une session sur le handoff",
    '<canvas-context instanceId="user-ultracode-ultracode">\nultracode: do something\n</canvas-context>\nLance une session sur le handoff',
    '<CANVAS-CONTEXT attr="x>y">\nultracode: uppercase tag\n</CANVAS-CONTEXT>\nNormal request',
    "<cross_session_message from=\"parent\">\nultracode: child work\n</cross_session_message>",
    "<cross_session_message>outer <cross_session_message>ultracode: nested</cross_session_message> tail</cross_session_message>\nStatus check",
    "<system_reminder>\n<ultracode_mode active=\"true\">ultracode: active</ultracode_mode>\n</system_reminder>\nHello world",
    "<current_datetime>2026-12-02T22:52:56Z</current_datetime>\nRegular prompt",
    '<app_user_message_source_json>{"text":"ultracode: echoed"}</app_user_message_source_json>\nNormal question',
  ];

  for (const prompt of negatives) {
    assert.equal(hasUltracodeKeyword(prompt), false, `Expected NO match for: ${JSON.stringify(prompt)}`);
  }
});

test("ignores prose mentions, bare keyword, missing task, code blocks, inline code, and slash commands", () => {
  const negatives = [
    "",
    null,
    undefined,
    "regular prompt without keyword",
    "parle moi de ultracode",
    "corrige le bug ultracode",
    "Please use ultracode: audit this",
    "ultracode",
    "ULTRACODE",
    "ultracode:",
    "ultracode:   ",
    "ultracode:\n   ",
    "ultracode:no-space",
    "ultracode audit without colon",
    "/ultracode",
    "/ultracode on",
    "  /ultracode status",
    "<canvas-context>panel</canvas-context>\n/ultracode on",
    "/workflows run ultracode",
    "`ultracode:` test",
    "`ultracode: test`",
    "``ultracode: test``",
    "```js\nultracode: test\n```",
    "~~~text\nultracode: test\n~~~",
    "```\nunclosed fence\nultracode: test",
    "Repository copilot-ultracode has tests",
    "Call ultracode_save_workflow tool",
  ];

  for (const prompt of negatives) {
    assert.equal(hasUltracodeKeyword(prompt), false, `Expected NO match for: ${JSON.stringify(prompt)}`);
  }
});

test("stripCodeAndCommands marks slash commands cleanly even after XML envelopes", () => {
  assert.deepEqual(stripCodeAndCommands("  /ultracode xhigh"), {
    isSlashCommand: true,
    stripped: "",
  });

  assert.deepEqual(
    stripCodeAndCommands("<current_datetime>2026-12-02</current_datetime>\n<canvas-context>ultracode</canvas-context>\n/workflows runs"),
    {
      isSlashCommand: true,
      stripped: "",
    }
  );
});

test("stripXmlEnvelopes preserves non-envelope tags and handles unclosed tags safely", () => {
  const text = "<custom-tag>ultracode: keep</custom-tag>";
  assert.equal(stripXmlEnvelopes(text), text);

  const unclosed = "<canvas-context>unclosed <current_datetime>2026</current_datetime> tail";
  const stripped = stripXmlEnvelopes(unclosed);
  assert.ok(!stripped.includes("2026"));
  assert.ok(stripped.includes("tail"));
});
