'use strict';
// Looks at a file right after Vix changed it, so that her mistakes come back to her at once instead of to the user:
// code that no longer parses, and names that nothing defines.
const cp = require('child_process');
const acorn = require('acorn');
const jsx = require('acorn-jsx');
const { lint, languageOf } = require('./lint');
const { which } = require('./lint-tools');

const JS = /\.[cm]?jsx?$/i;
const PYTHON = /\.pyw?$/i;
const PARSER = acorn.Parser.extend(jsx());
/** Names a page or an older script has without defining them. Node's own are asked of Node. */
const GLOBALS = new Set(('window document navigator location history localStorage sessionStorage alert confirm prompt self parent top screen Image Audio Option Node Element HTMLElement '
  + 'Event KeyboardEvent MouseEvent CustomEvent FileReader XMLHttpRequest requestAnimationFrame cancelAnimationFrame getComputedStyle matchMedia IntersectionObserver ResizeObserver '
  + 'MutationObserver DOMParser AudioContext Worker Notification indexedDB caches open close scrollTo addEventListener removeEventListener dispatchEvent innerWidth innerHeight devicePixelRatio '
  + 'require module exports __dirname __filename arguments undefined NaN Infinity describe it test expect beforeEach afterEach beforeAll afterAll before after jest vi $ jQuery React define importScripts').split(' '));

/** The names a JavaScript text uses that it never defines, wherever that would be. null if it cannot be parsed. */
function undefinedInJs(text) {
  let tree = null;
  for (const sourceType of ['module', 'script']) {
    try { tree = PARSER.parse(text, { ecmaVersion: 'latest', sourceType, allowReturnOutsideFunction: true, allowHashBang: true }); break; } catch { /* perhaps the other kind */ }
  }
  if (!tree) return null;
  const bound = new Set();
  const used = new Map();
  const bind = (p) => {
    if (!p) return;
    if (p.type === 'Identifier') bound.add(p.name);
    else if (p.type === 'ObjectPattern') p.properties.forEach((q) => bind(q.type === 'RestElement' ? q.argument : q.value));
    else if (p.type === 'ArrayPattern') p.elements.forEach(bind);
    else if (p.type === 'AssignmentPattern') bind(p.left);
    else if (p.type === 'RestElement') bind(p.argument);
  };
  const walk = (node, parent, key) => {
    if (node.type === 'VariableDeclarator') bind(node.id);
    else if (/Function/.test(node.type)) { bind(node.id); node.params.forEach(bind); } else if (/^Class(Declaration|Expression)$/.test(node.type)) bind(node.id);
    else if (/^Import.*Specifier$/.test(node.type)) { bind(node.local); return; } else if (node.type === 'CatchClause') bind(node.param);
    else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') bound.add(node.left.name); // makes a global in old scripts
    if (node.type === 'Identifier') {
      const name = (parent.type === 'MemberExpression' && key === 'property' && !parent.computed)
        || (/^(Property|MethodDefinition|PropertyDefinition)$/.test(parent.type) && key === 'key' && !parent.computed && !parent.shorthand)
        || /^(LabeledStatement|BreakStatement|ContinueStatement|MetaProperty|ExportSpecifier|ExportAllDeclaration)$/.test(parent.type)
        || (parent.type === 'UnaryExpression' && parent.operator === 'typeof');
      if (!name && !used.has(node.name)) used.set(node.name, text.slice(0, node.start).split('\n').length);
    }
    for (const [k, v] of Object.entries(node)) for (const child of Array.isArray(v) ? v : [v]) if (child && typeof child.type === 'string') walk(child, node, k);
  };
  walk(tree, { type: '' }, '');
  return [...used].filter(([name]) => !bound.has(name) && !GLOBALS.has(name) && !(name in globalThis)).map(([name, line]) => ({ name, line }));
}

const PY = `
import sys, json, symtable, builtins, warnings
warnings.simplefilter("ignore")
src = sys.stdin.buffer.read().decode("utf-8", "replace")
try:
    compile(src, "file", "exec")
except (SyntaxError, ValueError) as e:
    print(json.dumps({"line": getattr(e, "lineno", 1) or 1, "message": getattr(e, "msg", None) or str(e)})); sys.exit()
top = symtable.symtable(src, "file", "exec")
bound, used, star = set(), set(), "import *" in src
def walk(t):
    for s in t.get_symbols():
        if (t is top and (s.is_assigned() or s.is_imported() or s.is_namespace())) or (s.is_declared_global() and s.is_assigned()): bound.add(s.get_name())
        if s.is_referenced() and (t is top or s.is_global()): used.add(s.get_name())
    for c in t.get_children(): walk(c)
walk(top)
print(json.dumps({"names": [] if star else sorted(n for n in used - bound if not hasattr(builtins, n) and not (n.startswith("__") and n.endswith("__")))}))
`;
/** What Python itself says about a text: { line, message }, or { names } that nothing defines. null without Python. */
function askPython(text) {
  const bin = which('python') || which('python3');
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = cp.execFile(bin, ['-I', '-c', PY], { windowsHide: true, timeout: 5000, encoding: 'utf8' }, (_err, out) => { try { resolve(JSON.parse(out)); } catch { resolve(null); } });
    child.stdin.on('error', () => { /* it ended early */ });
    child.stdin.end(text);
  });
}

/** { broken: { line, message } or null, names: [{ name, line }] } for a text that is, or would be, the file `rel`. */
async function check(rel, text) {
  if (PYTHON.test(rel)) {
    const said = await askPython(text);
    if (said) return said.message ? { broken: { line: said.line, message: said.message }, names: [] } : { broken: null, names: said.names.map((name) => ({ name, line: text.split('\n').findIndex((l) => new RegExp(`(?<![\\w.])${name}(?!\\w)`).test(l)) + 1 })) };
  }
  if (!languageOf(rel)) return { broken: null, names: [] };
  const wrong = lint(text, rel).find((p) => p.code === 'syntax' && p.severity === 'error');
  if (wrong) return { broken: { line: wrong.line + 1, message: wrong.message }, names: [] };
  return { broken: null, names: (JS.test(rel) && undefinedInJs(text)) || [] };
}

/** What is wrong with the text `after` and was not with `before` (null for a new file): { broken, names }. */
async function compare(rel, before, after) {
  const now = await check(rel, after);
  if (!now.broken && !now.names.length) return now;
  const then = before ? await check(rel, before) : { broken: null, names: [] };
  // A file that did not parse before may take several steps to mend.
  const names = then.broken ? now.names : now.names.filter((n) => !then.names.some((o) => o.name === n.name));
  // The file used and defined this name before, and now only uses it: the change took away the line that it came from.
  const lost = before && !then.broken && names.find((n) => new RegExp(`(?<![\\w$.])${n.name.replace(/\$/g, '\\$')}(?![\\w$])`).test(before));
  return { broken: then.broken ? null : now.broken, names, lost: lost || null };
}

module.exports = { compare, check, undefinedInJs, GLOBALS, PY };
