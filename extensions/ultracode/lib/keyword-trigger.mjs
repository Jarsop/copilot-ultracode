const ULTRACODE_PREFIX_RE = /^ultracode:\s+\S/i;

const XML_ENVELOPE_TOKEN_RE =
  /<(\/?)(canvas-context|cross_session_message|system_reminder|current_datetime|app_user_message_source_json)(?=[\s/>])(?:\s(?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)?(\/?)>/gi;

/**
 * Strip host/runtime-injected XML envelopes (case-insensitive, multiline,
 * with optional attributes, self-closing, or nested tags) before inspecting
 * human-authored prompt text.
 */
export function stripXmlEnvelopes(text) {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }

  const stack = [];
  const ranges = [];
  XML_ENVELOPE_TOKEN_RE.lastIndex = 0;

  let match;
  while ((match = XML_ENVELOPE_TOKEN_RE.exec(text)) !== null) {
    const isClose = match[1] === "/";
    const tag = match[2].toLowerCase();
    const isSelfClosing = match[3] === "/";
    const start = match.index;
    const end = start + match[0].length;

    if (!isClose && isSelfClosing) {
      ranges.push([start, end]);
      continue;
    }

    if (!isClose) {
      stack.push({ tag, start });
      continue;
    }

    // Match the innermost open envelope tag of the same name.
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].tag === tag) {
        ranges.push([stack[i].start, end]);
        stack.length = i;
        break;
      }
    }
  }

  if (ranges.length === 0) {
    return text;
  }

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const range of ranges) {
    if (merged.length === 0 || range[0] > merged[merged.length - 1][1]) {
      merged.push([range[0], range[1]]);
    } else if (range[1] > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = range[1];
    }
  }

  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      out += text.slice(cursor, start);
    }
    out += "\n";
    cursor = end;
  }
  if (cursor < text.length) {
    out += text.slice(cursor);
  }

  return out;
}

/**
 * Strip fenced code blocks (``` and ~~~) line by line so code examples
 * mentioning `ultracode` do not trigger Ultracode mode.
 */
function stripFencedCodeBlocks(text) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let activeFenceChar = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceChar === null) {
      const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        const marker = openMatch[1];
        const fenceChar = marker[0];
        // CommonMark: backtick info strings cannot contain backticks.
        if (fenceChar === "`" && line.slice(openMatch[0].length).includes("`")) {
          kept.push(line);
        } else {
          activeFenceChar = fenceChar;
          activeFenceLen = marker.length;
        }
        continue;
      }
      kept.push(line);
    } else {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }
  }

  return kept.join("\n");
}

/**
 * Strip CommonMark inline code spans (`...`, ``...``, etc.) so literal
 * backtick mentions like `ultracode` do not trigger Ultracode mode.
 */
function stripInlineCodeSpans(text) {
  let out = "";
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i];
      i += 1;
      continue;
    }

    // Count opening backticks.
    let tickCount = 0;
    while (i + tickCount < text.length && text[i + tickCount] === "`") {
      tickCount += 1;
    }

    // Find matching closing run of exact length `tickCount`.
    let search = i + tickCount;
    let closeStart = -1;
    while (search < text.length) {
      if (text[search] === "`") {
        let runLen = 0;
        while (search + runLen < text.length && text[search + runLen] === "`") {
          runLen += 1;
        }
        if (runLen === tickCount) {
          closeStart = search;
          break;
        }
        search += runLen;
      } else {
        search += 1;
      }
    }

    if (closeStart !== -1) {
      out += " ";
      i = closeStart + tickCount;
    } else {
      // Unclosed backtick sequence is literal text.
      out += text.slice(i, i + tickCount);
      i += tickCount;
    }
  }

  return out;
}

/**
 * Normalize a user prompt by stripping host XML envelopes, fenced code blocks,
 * and inline code spans, and detecting slash commands.
 */
export function stripCodeAndCommands(prompt) {
  if (typeof prompt !== "string" || prompt.length === 0) {
    return { isSlashCommand: false, stripped: "" };
  }

  const withoutEnvelopes = stripXmlEnvelopes(prompt);
  if (withoutEnvelopes.trimStart().startsWith("/")) {
    return { isSlashCommand: true, stripped: "" };
  }

  const withoutFences = stripFencedCodeBlocks(withoutEnvelopes);
  const stripped = stripInlineCodeSpans(withoutFences);

  if (stripped.trimStart().startsWith("/")) {
    return { isSlashCommand: true, stripped: "" };
  }

  return { isSlashCommand: false, stripped };
}

/**
 * Returns true if the human-authored prompt starts with the explicit
 * `ultracode: <task>` prefix (case-insensitive) after stripping host XML
 * envelopes, fenced code blocks, and inline code spans.
 */
export function hasUltracodeKeyword(prompt) {
  const { isSlashCommand, stripped } = stripCodeAndCommands(prompt);
  if (isSlashCommand || stripped.length === 0) {
    return false;
  }
  return ULTRACODE_PREFIX_RE.test(stripped.trimStart());
}
