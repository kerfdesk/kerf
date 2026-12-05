import assert from "node:assert/strict";
import { test } from "node:test";
import { SCHEMA_LINE, fileNameOf, nameFromFile, readScriptFile, scriptNameProblem, sourceBytes, stripSchemaLine, writeScriptFile } from "../src/scriptFile.ts";

test("a file's first line names its schema and is not part of the script", () => {
  const read = readScriptFile("// schema_version: 1\nplot_line(\"a\", close)\n");
  assert.deepEqual(read, { ok: true, source: 'plot_line("a", close)\n', schema: 1 });
  // a file written by hand has no such line
  assert.deepEqual(readScriptFile("plot_line(\"h\", high)"), { ok: true, source: 'plot_line("h", high)', schema: null });
  // Windows line ends and a byte order mark do not hide the line
  assert.equal(readScriptFile("\ufeff// schema_version: 1\r\nlet x = 1\r\n").source, "let x = 1\r\n");
  assert.equal(readScriptFile("// schema_version: 1").source, "");
});

test("a file of a newer schema is refused with the words of the desk", () => {
  const read = readScriptFile("// schema_version: 2\nplot_line(\"f\", 1)");
  assert.deepEqual(read, { ok: false, error: "this file is of schema 2; this desk reads up to 1" });
  assert.equal(readScriptFile("// schema_version: 9").ok, false);
  assert.match(readScriptFile("// schema_version: abc\nlet x = 1").error, /is not a schema line/);
  assert.match(readScriptFile("// schema_version: -1\nlet x = 1").error, /is not a schema line/);
  // an older number is read, and the next save writes the current one
  assert.equal(readScriptFile("// schema_version: 0\nlet x = 1").ok, true);
});

test("a script larger than the desk takes is refused when it is read", () => {
  const big = `// a\n${"x".repeat(64 * 1024 + 1)}`;
  assert.match(readScriptFile(big).error, /at most 64 KiB/);
  assert.equal(readScriptFile(`// a\n${"x".repeat(64 * 1024 - 5)}`).ok, true);
  assert.equal(sourceBytes("é"), 2);
});

test("a saved file starts with the schema line, whatever line it had before", () => {
  assert.equal(writeScriptFile("let x = 1"), `${SCHEMA_LINE}\nlet x = 1`);
  assert.equal(SCHEMA_LINE, "// schema_version: 1");
  assert.equal(writeScriptFile("// schema_version: 0\nlet x = 1"), `${SCHEMA_LINE}\nlet x = 1`);
  assert.equal(writeScriptFile(writeScriptFile("let x = 1")), `${SCHEMA_LINE}\nlet x = 1`);
  assert.equal(stripSchemaLine("// schema_version: 1\n\nlet x"), "\nlet x");
  // a line that only looks like it is kept
  assert.equal(stripSchemaLine("let x\n// schema_version: 1"), "let x\n// schema_version: 1");
  assert.equal(fileNameOf(" My EMA "), "My EMA.kerf");
});

test("a script's name is what the desk accepts as a file name", () => {
  for (const good of ["RSI", "ema cross 2", "my_script-1", "x".repeat(48)]) assert.equal(scriptNameProblem(good), null, good);
  for (const bad of ["", " ", "../x", "a/b", "a\\b", "x.kerf", "a:b", "x".repeat(49), "Session High/Low"]) assert.match(scriptNameProblem(bad), /1-48 letters, digits, spaces, - or _/, JSON.stringify(bad));
  for (const reserved of ["CON", "com1", "Lpt9", "nul"]) assert.match(scriptNameProblem(reserved), /name Windows keeps for itself/, reserved);
  assert.equal(scriptNameProblem("COM10"), null);
});

test("the name of a picked file becomes a name the desk accepts", () => {
  assert.equal(nameFromFile("C:\\scripts\\My EMA.kerf"), "My EMA");
  assert.equal(nameFromFile("/home/me/rsi (copy).KERF"), "rsi copy");
  assert.equal(scriptNameProblem(nameFromFile("weird.name.v2.kerf")), null);
  assert.equal(nameFromFile(".kerf"), "");
  assert.ok(nameFromFile(`${"a".repeat(80)}.kerf`).length <= 48);
});
