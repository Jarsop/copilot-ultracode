const ULTRACODE_WORD_RE = /(?<![A-Za-z0-9_/-])ultracode(?![A-Za-z0-9_/-])/i;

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
 * Normalize a user prompt by detecting slash commands and removing fenced
 * code blocks and inline code spans.
 */
export function stripCodeAndCommands(prompt) {
  if (typeof prompt !== "string" || prompt.length === 0) {
    return { isSlashCommand: false, stripped: "" };
  }

  if (prompt.trimStart().startsWith("/")) {
    return { isSlashCommand: true, stripped: "" };
  }

  const withoutFences = stripFencedCodeBlocks(prompt);
  const stripped = stripInlineCodeSpans(withoutFences);
  return { isSlashCommand: false, stripped };
}

/**
 * Returns true if the prompt contains the standalone word `ultracode`
 * (case-insensitive) outside slash commands, fenced code blocks, and inline code.
 */
export function hasUltracodeKeyword(prompt) {
  const { isSlashCommand, stripped } = stripCodeAndCommands(prompt);
  if (isSlashCommand || stripped.length === 0) {
    return false;
  }
  return ULTRACODE_WORD_RE.test(stripped);
}
