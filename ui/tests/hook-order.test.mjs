// React counts the hooks of a component on every draw. A hook after an early return, behind `||` / `&&` / `?:` or in an `if` runs on one draw and not on the next,
// and the whole panel is replaced by "Minified React error #300" (the chart's window with Labs on, 23.12). This reads every file of src/ and names each one.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** useStore(...), React.useState(...), and the `.use()` of a cell or a preference */
const isHook = (node) => ts.isCallExpression(node) && /^(React\.)?use[A-Z]\w*$|\.use$/.test(node.expression.getText());
const isComponent = (name) => /^(use[A-Z]|[A-Z])/.test(name);

function returns(node) {
  let found = false;
  (function visit(at) {
    if (found || ts.isFunctionLike(at)) return;
    if (ts.isReturnStatement(at)) found = true;
    else ts.forEachChild(at, visit);
  })(node);
  return found;
}

export function badHooks(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const say = (node, why) => found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 50)} ${why}`);
  const body = (block) => {
    let left = false;
    const visit = (node, sometimes) => {
      if (ts.isFunctionLike(node)) return;
      if (isHook(node)) {
        if (left) say(node, "after an early return");
        else if (sometimes) say(node, "runs on some draws only");
      }
      if (ts.isBinaryExpression(node) && ["||", "&&", "??"].includes(node.operatorToken.getText())) {
        visit(node.left, sometimes);
        visit(node.right, true);
      } else if (ts.isConditionalExpression(node)) {
        visit(node.condition, sometimes);
        visit(node.whenTrue, true);
        visit(node.whenFalse, true);
      } else if (ts.isIfStatement(node)) {
        visit(node.expression, sometimes);
        visit(node.thenStatement, true);
        if (node.elseStatement) visit(node.elseStatement, true);
      } else ts.forEachChild(node, (child) => visit(child, sometimes || ts.isIterationStatement(node, false)));
    };
    for (const statement of block.statements) {
      visit(statement, false);
      left ||= returns(statement);
    }
  };
  (function walk(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body && isComponent(node.name.text)) body(node.body);
    if (ts.isVariableDeclaration(node) && node.initializer && isComponent(node.name.getText())) {
      let value = node.initializer;
      if (ts.isCallExpression(value) && /memo|forwardRef/.test(value.expression.getText())) value = value.arguments[0];
      if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) && ts.isBlock(value.body)) body(value.body);
    }
    ts.forEachChild(node, walk);
  })(source);
  return found;
}

test("the reader finds a hook that does not run on every draw", () => {
  const of = (code) => badHooks("a.tsx", `function Panel(props) {\n${code}\n}`).length;
  assert.equal(of("const a = useA() || useB(0) !== null; return a;"), 1);
  assert.equal(of("if (!props.on) return null; const a = useA(); return a;"), 1);
  assert.equal(of("const a = props.on ? cell.use() : null; return a;"), 1);
  assert.equal(of("if (props.on) { useA(); } return null;"), 1);
  assert.equal(of("const a = useA(); const b = useB(0); const c = a || b !== null; const f = () => { if (c) return 1; }; useC(); return f;"), 0);
});

test("every hook of the desk runs on every draw of its component", () => {
  const files = fs.readdirSync(path.join(UI, "src"), { recursive: true }).map(String).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.length > 300, `${files.length} files read`);
  const found = files.flatMap((name) => badHooks(`src/${name.replaceAll("\\", "/")}`, fs.readFileSync(path.join(UI, "src", name), "utf8")));
  assert.deepEqual(found, []);
});
