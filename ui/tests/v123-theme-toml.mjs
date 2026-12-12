// A reader for the small part of TOML a theme file uses (the six example files and what the desk writes): comments, [tables] and [a.b] tables, bare keys,
// and values that are "strings", numbers, booleans or arrays of those. Not a TOML parser: it refuses what it does not know, so a test that reads an
// example file cannot pass on a line it did not understand. Not a test file itself.

export function parseToml(text) {
  const root = {};
  let table = root;
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const at = `line ${index + 1}`;
    const line = stripComment(raw).trim();
    if (line === "") return;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) {
      table = root;
      for (const part of header[1].split(".")) {
        if (typeof table[part] !== "object" || table[part] === null) table[part] = {};
        table = table[part];
      }
      return;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!pair) throw new Error(`${at}: not a line of a theme file: ${raw}`);
    if (pair[1] in table) throw new Error(`${at}: ${pair[1]} twice`);
    table[pair[1]] = value(pair[2].trim(), at);
  });
  return root;
}

/** The text of a line without its comment (a # outside a string). */
function stripComment(line) {
  let inString = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === "\\" && inString) i += 1;
    else if (c === '"') inString = !inString;
    else if (c === "#" && !inString) return line.slice(0, i);
  }
  return line;
}

function value(text, at) {
  if (text.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"$/.exec(text);
    if (!m) throw new Error(`${at}: a string that does not end: ${text}`);
    return m[1].replace(/\\(["\\])/g, "$1");
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((part) => value(part.trim(), at));
  }
  throw new Error(`${at}: a value this reader does not know: ${text}`);
}
