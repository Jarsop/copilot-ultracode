import test from "node:test";
import assert from "node:assert/strict";
import { hasUltracodeKeyword, stripCodeAndCommands } from "../extensions/ultracode/lib/keyword-trigger.mjs";

test("detects standalone ultracode keyword case-insensitively with punctuation", () => {
  const positives = [
    "ultracode",
    "ULTRACODE",
    "UltraCode",
    "ultracode: audit this entire module",
    "Please use ultracode to research WebGPU.",
    "Can we run (ultracode) on this PR?",
    'Try "ultracode" mode here',
    "Run ultracode!",
    "Should we ultracode?",
    "Let's do ultracode, carefully.",
    "J'aimerai activer l'ultracode pour ce audit",
    "Check `some_func()` then run ultracode on it",
    "```\nconst x = 1;\n```\nNow ultracode the refactor.",
  ];

  for (const prompt of positives) {
    assert.equal(hasUltracodeKeyword(prompt), true, `Expected match for: ${JSON.stringify(prompt)}`);
  }
});

test("ignores ultracode in inline backticks, fenced code blocks, slash commands, and identifiers", () => {
  const negatives = [
    "",
    "regular prompt without keyword",
    "/ultracode",
    "/ultracode on",
    "  /ultracode status",
    "/workflows run ultracode",
    "Mentioning `ultracode` in inline code should not trigger",
    "Double backticks ``run ultracode now`` should not trigger",
    "```js\n// ultracode inside fenced block\nconst mode = 'ultracode';\n```",
    "~~~text\nultracode\n~~~",
    "```\nunclosed fence with ultracode",
    "Repository copilot-ultracode has tests",
    "Check ultracode-mode settings",
    "Call ultracode_status tool",
    "See my_ultracode helper",
    "Open skills/ultracode/SKILL.md",
    "Open ultracode/extension.mjs",
    "superultracode is different",
    "ultracodes plural should not match",
  ];

  for (const prompt of negatives) {
    assert.equal(hasUltracodeKeyword(prompt), false, `Expected NO match for: ${JSON.stringify(prompt)}`);
  }
});

test("handles unclosed inline backticks as literal text", () => {
  const prompt = "Here is a stray ` backtick and ultracode outside code";
  assert.equal(hasUltracodeKeyword(prompt), true);
});

test("stripCodeAndCommands marks slash commands cleanly", () => {
  const res = stripCodeAndCommands("  /ultracode xhigh");
  assert.equal(res.isSlashCommand, true);
  assert.equal(res.stripped, "");
});
