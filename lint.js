'use strict';
// Built-in lint: finds code that cannot compile, plus a few likely mistakes, without
// any compiler installed. JavaScript, TypeScript, JSON and Lua get a real parser;
// GDScript and Papyrus their own checks; the other languages a check of their
// brackets, strings and comments. lint-tools.js adds the compilers found on this machine.
//
// Each problem is { line, col, endCol?, severity: 'error'|'warning', code, message, source }
// with 0-based positions. The code 'syntax' means "would not compile"; such a problem is
// dropped when a real compiler has checked the same file (see main.js).
const path = require('path');
const nodeModule = require('module');
const acorn = require('acorn');
const jsx = require('acorn-jsx');
const luaparse = require('luaparse');

const problem = (line, col, message, code = 'syntax', severity = 'error', source = 'lint') => ({ line, col, severity, code, message, source });
const lineOf = (src, index) => {
  const before = src.slice(0, index);
  const line = before.split('\n').length - 1;
  return { line, col: index - (before.lastIndexOf('\n') + 1) };
};
const at = (src, index, ...rest) => { const p = lineOf(src, index); return problem(p.line, p.col, ...rest); };

/* ---------------- brackets, strings and comments ---------------- */

const DQ = { open: '"' };
const SQ = { open: "'" };
const TRIPLE = { open: '"""', multi: true };
const C = { line: ['//'], block: [['/*', '*/']], strings: [DQ], chars: true };
const CPP = { ...C, preprocessor: true };
const SPECS = {
  c: { ...CPP, rawCpp: true },
  csharp: { ...CPP, strings: [{ open: '$@"', multi: true, esc: null, doubled: true, interp: '{' }, { open: '@$"', multi: true, esc: null, doubled: true, interp: '{' },
    { open: '$"""', multi: true, esc: null }, { open: '"""', multi: true, esc: null }, { open: '@"', multi: true, esc: null, doubled: true }, { open: '$"', interp: '{' }, DQ] },
  java: { ...C, strings: [TRIPLE, DQ] },
  kotlin: { ...C, nested: true, strings: [{ ...TRIPLE, esc: null, interp: '${' }, { open: '"', interp: '${' }] },
  scala: { ...C, nested: true, strings: [{ ...TRIPLE, esc: null }, DQ] },
  go: { ...C, strings: [DQ, { open: '`', multi: true, esc: null }] },
  rust: { ...C, nested: true, rawRust: true, strings: [{ open: '"', multi: true }] },
  swift: { ...C, chars: false, nested: true, rawSwift: true, strings: [{ ...TRIPLE, interp: '\\(' }, { open: '"', interp: '\\(' }] },
  dart: { ...C, chars: false, nested: true, strings: [
    { open: 'r"""', close: '"""', multi: true, esc: null }, { open: "r'''", close: "'''", multi: true, esc: null }, { open: 'r"', close: '"', esc: null }, { open: "r'", close: "'", esc: null },
    { ...TRIPLE, interp: '${' }, { open: "'''", multi: true, interp: '${' }, { open: '"', interp: '${' }, { open: "'", interp: '${' }] },
  php: { ...C, chars: false, line: ['//', '#'], php: true, strings: [{ open: '"', multi: true, interp: '{$' }, { open: "'", multi: true }, { open: '`', multi: true }] },
  css: { ...C, chars: false, line: [], css: true, strings: [DQ, SQ] },
  scss: { ...C, chars: false, css: true, strings: [DQ, SQ] },
  // Games: shaders, engine scripts and modding languages.
  shader: { ...CPP, chars: false },
  gdshader: { ...CPP, chars: false },
  angelscript: { ...CPP, chars: false, strings: [{ ...TRIPLE, esc: null }, DQ, SQ] },
  gml: { ...CPP, chars: false, strings: [{ open: '$"', interp: '{' }, { open: '@"', close: '"', multi: true, esc: null }, { open: "@'", close: "'", multi: true, esc: null }, DQ, SQ] },
  unrealscript: { ...CPP, chars: false, strings: [DQ, SQ] },
  haxe: { ...CPP, chars: false, haxe: true, strings: [{ open: '"', multi: true }, { open: "'", multi: true, interp: '${' }] },
  squirrel: { ...C, line: ['//', '#'], strings: [{ open: '@"', multi: true, esc: null, doubled: true }, DQ] },
  wren: { ...C, chars: false, nested: true, line: ['//', '#'], strings: [{ ...TRIPLE, esc: null }, { open: '"', multi: true, interp: '%(' }] },
  sqf: { ...CPP, chars: false, strings: [{ open: '"', multi: true, esc: null, doubled: true }, { open: "'", multi: true, esc: null, doubled: true }] },
  nwscript: { ...CPP, chars: false },
  sourcepawn: { ...CPP },
  python: { line: ['#'], block: [], pythonStrings: true, strings: [TRIPLE, { open: "'''", multi: true }, DQ, SQ] },
  gdscript: { line: ['#'], block: [], strings: [{ open: 'r"""', close: '"""', multi: true }, { open: 'r"', close: '"' }, { open: "r'", close: "'" }, TRIPLE, { open: "'''", multi: true }, { open: '"', multi: true }, { open: "'", multi: true }] },
  lua: { line: ['--'], block: [], lua: true, strings: [DQ, SQ] },
  luau: { line: ['--'], block: [], lua: true, strings: [DQ, SQ, { open: '`', interp: '{' }] },
};
const EXT = {
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hh: 'c', hpp: 'c', hxx: 'c', inl: 'c', ino: 'c', cs: 'csharp', csx: 'csharp',
  java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', go: 'go', rs: 'rust', swift: 'swift', dart: 'dart',
  php: 'php', phtml: 'php', css: 'css', scss: 'scss', less: 'scss', py: 'python', pyw: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml',
  gd: 'gdscript', gdscript: 'gdscript', gdshader: 'gdshader', gdshaderinc: 'gdshader',
  lua: 'lua', luau: 'luau', p8lua: 'lua',
  hlsl: 'shader', hlsli: 'shader', glsl: 'shader', vert: 'shader', frag: 'shader', geom: 'shader', comp: 'shader', tesc: 'shader', tese: 'shader',
  shader: 'shader', cginc: 'shader', compute: 'shader', fx: 'shader', fxh: 'shader', usf: 'shader', ush: 'shader', wgsl: 'shader', metal: 'c',
  as: 'angelscript', angelscript: 'angelscript', gml: 'gml', uc: 'unrealscript', hx: 'haxe', nut: 'squirrel', wren: 'wren', sqf: 'sqf', nss: 'nwscript', sp: 'sourcepawn',
  psc: 'papyrus',
  rb: 'ruby', sh: 'shell', bash: 'shell', ps1: 'powershell', psm1: 'powershell',
};
const languageOf = (file) => EXT[path.extname(file).slice(1).toLowerCase()] || null;

const PAIRS = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);

/** Blanks preprocessor lines (and `#if 0` parts), which need not be balanced; the branches of an #if are alternatives, noted in `marks`. */
function blankPreprocessor(src, marks) {
  let dead = 0;
  let offset = 0;
  let continued = false;
  let comment = false; // one that began on a preprocessor line goes on
  return src.split('\n').map((text) => {
    const start = offset;
    offset += text.length + 1;
    const m = !continued && /^\s*#\s*(\w+)\s*(.*)/.exec(text);
    const blank = ' '.repeat(text.length);
    if (comment) {
      const end = text.indexOf('*/');
      if (end < 0) return blank;
      comment = false;
      return ' '.repeat(end + 2) + text.slice(end + 2);
    }
    if (dead) {
      if (m && /^if/.test(m[1])) dead++;
      else if (m && (m[1] === 'endif' || (dead === 1 && /^el/.test(m[1])))) { dead--; marks.set(start, m[1] === 'endif' ? 'endif' : 'else'); }
      return blank;
    }
    if (!m && !continued) return text;
    continued = text.endsWith('\\');
    comment = text.replace(/"(?:\\.|[^"\\])*"|\/\*.*?\*\//g, '').replace(/\/\/.*/, '').includes('/*');
    if (m) {
      if (/^if/.test(m[1])) { marks.set(start, 'if'); if (/^0\s*(\/[/*].*)?$/.test(m[2].trim())) dead = 1; }
      else if (/^el/.test(m[1])) marks.set(start, 'else');
      else if (m[1] === 'endif') marks.set(start, 'endif');
    }
    return blank;
  }).join('\n');
}

/**
 * Reads `src` once: returns its code with strings and comments blanked (same length and
 * lines), and the first bracket, string or comment that is left open. Only the first,
 * because everything after it would be a guess.
 */
function structure(src, spec) {
  const marks = new Map();
  const text = spec.preprocessor ? blankPreprocessor(src, marks) : src;
  const blanks = []; // [from, to)
  const stack = [];
  const branches = []; // the open brackets where each #if began
  let error = null;
  let i = 0;
  const fail = (index, message) => { if (!error) error = at(src, index, message); };

  function string(kind, from) {
    const close = kind.close || (/["'`]+$/.exec(kind.open)[0]);
    const esc = kind.esc === undefined ? '\\' : kind.esc;
    let begin = from;
    i = from + kind.open.length;
    while (i < text.length) {
      if (kind.interp && text.startsWith(kind.interp, i)) {
        if (kind.interp === '{' && text[i + 1] === '{') { i += 2; continue; }
        blanks.push([begin, i]);
        const from2 = i;
        i += kind.interp.length;
        code(kind.interp.includes('(') ? ')' : '}', from2);
        begin = i;
        continue;
      }
      if (esc && text[i] === esc) { i += 2; continue; }
      if (text.startsWith(close, i)) {
        if (kind.doubled && text.startsWith(close, i + close.length)) { i += close.length * 2; continue; }
        i += close.length;
        while (close.length === 3 && text[i] === close[0]) i++; // """a"""" ends with a quote
        blanks.push([begin, i]);
        return;
      }
      if (text[i] === '\n' && !kind.multi) break;
      i++;
    }
    blanks.push([begin, Math.min(i, text.length)]);
    fail(from, 'This string is never closed.');
  }
  const upTo = (close, from, message) => {
    const end = text.indexOf(close, i);
    if (end < 0) { fail(from, message); i = text.length; } else i = end + close.length;
    blanks.push([from, i]);
  };

  /** Reads code; with `until`, only to the bracket closing an expression inside a string. */
  function code(until, openedAt) {
    const base = stack.length;
    outer: while (i < text.length && !error) {
      const c = text[i];
      if (marks.has(i)) {
        const mark = marks.get(i);
        marks.delete(i);
        if (mark === 'if') branches.push(stack.slice());
        else if (mark === 'else' && branches.length) stack.splice(0, stack.length, ...branches[branches.length - 1]);
        else if (mark === 'endif') branches.pop();
        continue;
      }
      if (c === ' ' || c === '\n' || c === '\t') { i++; continue; }
      const from = i;
      const here = (s) => text.startsWith(s, i);
      if (spec.php && here('?>')) { const next = text.indexOf('<?', i); i = next < 0 ? text.length : next + 2; blanks.push([from, i]); continue; }
      if (spec.lua) {
        const long = /^(--)?\[(=*)\[/.exec(text.slice(i, i + 40));
        if (long) { i += long[0].length; upTo(`]${long[2]}]`, from, `This ${long[1] ? 'comment' : 'string'} is never closed.`); continue; }
      }
      if (spec.css && /^url\(\s*[^"'\s]/.test(text.slice(i, i + 20))) { i += 4; upTo(')', from, 'This url( is never closed.'); continue; }
      for (const l of spec.line) {
        if (!here(l) || (spec.php && here('#['))) continue;
        let end = text.indexOf('\n', i);
        if (end < 0) end = text.length;
        const tag = spec.php ? text.slice(i, end).indexOf('?>') : -1; // ends a PHP comment
        i = tag < 0 ? end : from + tag;
        blanks.push([from, i]);
        continue outer;
      }
      for (const [open, close] of spec.block) {
        if (!here(open)) continue;
        i += open.length;
        if (!spec.nested) { upTo(close, from, 'This comment is never closed.'); continue outer; }
        let depth = 1;
        while (depth && i < text.length) {
          if (text.startsWith(open, i)) { depth++; i += 2; } else if (text.startsWith(close, i)) { depth--; i += 2; } else i++;
        }
        blanks.push([from, i]);
        if (depth) fail(from, 'This comment is never closed.');
        continue outer;
      }
      if (/[A-Za-z_#<~]/.test(c)) {
        const ahead = text.slice(i, i + 80);
        let m;
        if (spec.rawCpp && (m = /^(?:u8|[uUL])?R"([^\s()\\]{0,16})\(/.exec(ahead))) { i += m[0].length; upTo(`)${m[1]}"`, from, 'This string is never closed.'); continue; }
        if (spec.rawRust && (m = /^b?r(#*)"/.exec(ahead))) { i += m[0].length; upTo(`"${m[1]}`, from, 'This string is never closed.'); continue; }
        if (spec.rawSwift && (m = /^(#+)("""|"|\/)/.exec(ahead))) { i += m[0].length; upTo(m[2] + m[1], from, 'This string is never closed.'); continue; }
        if (spec.haxe && ahead.startsWith('~/')) { while (i < text.length && text[i] !== '\n') { i++; if (text[i] === '\\') i++; else if (i > from + 1 && text[i] === '/') { i++; break; } } blanks.push([from, i]); continue; }
        if (spec.php && (m = /^<<<[ \t]*(["']?)(\w+)\1\r?\n/.exec(ahead))) {
          const end = new RegExp(`^[ \\t]*${m[2]}\\b`, 'm');
          const rest = text.slice(i + m[0].length);
          const e = end.exec(rest);
          i = e ? i + m[0].length + e.index + e[0].length : text.length;
          blanks.push([from, i]);
          if (!e) fail(from, `This heredoc is never closed with ${m[2]}.`);
          continue;
        }
        const kind = spec.strings.find((s) => here(s.open)); // r"..."
        if (kind) { string(kind, from); continue; }
        if (/[A-Za-z_]/.test(c)) { while (i < text.length && /[\w$]/.test(text[i])) i++; continue; }
      }
      if (/[0-9]/.test(c)) { i++; while (i < text.length && (/\w/.test(text[i]) || (spec.chars && text[i] === "'" && /\w/.test(text[i + 1] || '')))) i++; continue; } // 1'000 is a number
      if (spec.chars && c === "'") { // a character, or a Rust lifetime / Scala symbol
        const m = /^'(?:\\[^\n]?[^'\n]*|[^\\'\n]{1,4})'/.exec(text.slice(i, i + 16));
        i += m ? m[0].length : 1;
        blanks.push([from, i]);
        continue;
      }
      const kind = spec.strings.find((s) => here(s.open));
      if (kind) { string(kind, from); continue; }
      if (PAIRS[c]) stack.push([c, i]);
      else if (CLOSERS.has(c)) {
        if (until === c && stack.length === base) { i++; return; }
        const open = stack.length > (until ? base : 0) ? stack.pop() : null;
        if (!open) { fail(i, `Unexpected "${c}": nothing is open here.`); return; }
        if (PAIRS[open[0]] !== c) { fail(i, `Unexpected "${c}": the "${open[0]}" on line ${lineOf(src, open[1]).line + 1} is still open.`); return; }
      }
      i++;
    }
    if (until && !error) fail(openedAt, 'This expression inside a string is never closed.');
  }

  if (spec.php) { const first = text.indexOf('<?'); i = first < 0 ? text.length : first + 2; blanks.push([0, i]); }
  code();
  if (!error && stack.length) { const [c, index] = stack[stack.length - 1]; fail(index, `This "${c}" is never closed.`); }
  let out = '';
  let done = 0;
  for (const [from, to] of blanks.sort((a, b) => a[0] - b[0])) {
    if (to <= done) continue;
    const start = Math.max(from, done);
    out += text.slice(done, start) + text.slice(start, to).replace(/[^\n]/g, ' ');
    done = to;
  }
  return { code: out + text.slice(done), error };
}
const lintStructure = (src, spec) => { const { error } = structure(src, spec); return error ? [error] : []; };

/* ---------------- JavaScript, TypeScript, JSON, YAML ---------------- */

const JsxParser = acorn.Parser.extend(jsx());
function lintJavaScript(src, file) {
  const parser = /\.jsx?$/i.test(file) ? JsxParser : acorn.Parser;
  const opts = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true };
  let first;
  for (const sourceType of ['module', 'script']) {
    try { parser.parse(src, { ...opts, sourceType }); return []; } catch (err) {
      if (!err.loc) throw err;
      if (!first || !/^\s*(import|export)\b/m.test(src)) first = err;
    }
  }
  if (/@flow\b/.test(src.slice(0, 500))) return [];
  return [problem(first.loc.line - 1, first.loc.column, first.message.replace(/ \(\d+:\d+\)$/, ''))];
}

function lintTypeScript(src, file) {
  if (!nodeModule.stripTypeScriptTypes) return [];
  try { nodeModule.stripTypeScriptTypes(src); return []; } catch (err) {
    if (err.code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') return []; // valid, but e.g. an enum
    if (/\.d\.[cm]?ts$/i.test(file) && /must be initialized/.test(err.message)) return []; // declarations never are
    const m = /^[^\n]*:(\d+)\n[^\n]*(?:\n[^\n]*)*?\n( *)\^/.exec(err.stack || '');
    return [problem(m ? Number(m[1]) - 1 : 0, m ? m[2].length : 0, err.message)];
  }
}

function lintJson(src, file) {
  const base = path.basename(file).toLowerCase();
  let text = src.replace(/^\uFEFF/, ' ');
  if (!text.trim()) return [];
  const comments = /\.jsonc$|^[tj]sconfig.*\.json$|^\.\w+rc\.json$|^(settings|launch|tasks|extensions|keybindings|devcontainer)\.json$/.test(base) || /[\\/]\.vscode[\\/]/.test(file);
  if (comments) text = stripJsonComments(text);
  try { JSON.parse(text); return []; } catch (err) {
    const pos = /at position (\d+)/.exec(err.message);
    const message = err.message.replace(/ in JSON at position.*$/, '').replace(/, (?:\.\.\.)?".*" is not valid JSON$/s, '');
    return [at(src, pos ? Number(pos[1]) : text.trimEnd().length, message)];
  }
}
/** Blanks comments and trailing commas, keeping every position. */
function stripJsonComments(text) {
  return text
    .replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[^]*?\*\//g, (m) => (m[0] === '"' ? m : m.replace(/[^\n]/g, ' ')))
    .replace(/"(?:\\.|[^"\\\n])*"|,(?=\s*[}\]])/g, (m) => (m === ',' ? ' ' : m));
}

function lintYaml(src) {
  const lines = src.split('\n');
  const i = lines.findIndex((l) => /^ *\t+ *[^\s#]/.test(l));
  return i < 0 || lines.slice(0, i).some((l) => /[|>][+-]?\d?\s*$/.test(l)) ? [] : [problem(i, 0, 'YAML does not allow tabs for indentation.')];
}

/* ---------------- Lua ---------------- */

/** Garry's Mod, PICO-8 and similar games extend Lua with C-like operators. Rewrites those as plain Lua of the same length, so it can be parsed. */
function plainLua(src) {
  const c = src.replace(/"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|--[^\n]*|\/\/[^\n]*|\/\*[^]*?\*\//g, (m) => (/^\/[/*]/.test(m) ? m.replace(/[^\n]/g, ' ') : m));
  const { code } = structure(c, SPECS.lua);
  const out = [...c];
  if (out.length !== c.length) return c;
  const swap = (re, to) => { for (const m of code.matchAll(re)) for (let k = 0; k < m[0].length; k++) out[m.index + k] = to(m[0])[k]; };
  swap(/!=/g, () => '~=');
  swap(/&&|\|\|/g, () => '..');
  swap(/!(?!=)/g, () => '-');
  swap(/(?:\+|-|\*|\/|%|\.\.)=(?!=)/g, (m) => '='.padStart(m.length));
  swap(/\bcontinue\b/g, () => 'break   ');
  return out.join('');
}

function lintLua(src, file) {
  const luau = /\.luau$/i.test(file) || /^--!(strict|nonstrict|nocheck)/m.test(src) || /^\s*(export\s+)?type\s+\w+[^\n=]*=/m.test(src) || /\blocal\s+\w+\s*:\s*[\w{(]/.test(src);
  if (luau) return lintStructure(src, SPECS.luau); // Roblox's typed Lua, which the parser does not know
  // Neither a #! line nor Lua 5.4's <const> means anything to the parser.
  const text = src.replace(/^#[^\n]*/, (m) => ' '.repeat(m.length)).replace(/<\s*(?:const|close)\s*>/g, (m) => ' '.repeat(m.length));
  let first;
  for (const [version, body] of [['5.3', text], ['LuaJIT', text], ['5.1', text], ['LuaJIT', null]]) {
    try { return luaWarnings(luaparse.parse(body === null ? plainLua(text) : body, { luaVersion: version, locations: true, comments: false })); } catch (err) {
      if (err.line === undefined) throw err;
      if (!first) first = err;
    }
  }
  return [problem(first.line - 1, Math.max(0, first.column), first.message.replace(/^\[\d+:\d+\] /, ''))];
}

function luaWarnings(ast) {
  const found = [];
  const warn = (node, code, message) => found.push({ ...problem(node.loc.start.line - 1, node.loc.start.column, message, code, 'warning'), endCol: node.loc.start.column + (node.name || '').length || undefined });
  const scopes = [];
  const declare = (id, check) => scopes[scopes.length - 1].set(id.name, { id, check, used: false, shadowed: scopes[scopes.length - 1].get(id.name) });
  const report = (v) => { for (; v; v = v.shadowed) if (v.check && !v.used && !v.id.name.startsWith('_')) warn(v.id, 'unused-local', `Local "${v.id.name}" is never used.`); };
  const block = (body, before, after) => {
    scopes.push(new Map());
    if (before) before();
    body.forEach(visit);
    if (after) after();
    for (const v of scopes.pop().values()) report(v);
  };
  const use = (name) => { for (let s = scopes.length - 1; s >= 0; s--) if (scopes[s].has(name)) { scopes[s].get(name).used = true; return; } };
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object' || !node.type) return;
    switch (node.type) {
      case 'Identifier': use(node.name); return;
      case 'LocalStatement': visit(node.init); node.variables.forEach((v) => declare(v, true)); return;
      case 'AssignmentStatement': visit(node.init); node.variables.forEach((v) => { if (v.type !== 'Identifier') visit(v); }); return;
      case 'MemberExpression': visit(node.base); return; // the name after the dot is not a variable
      case 'FunctionDeclaration':
        if (node.identifier && node.isLocal) declare(node.identifier, true); else if (node.identifier && node.identifier.type !== 'Identifier') visit(node.identifier);
        block(node.body, () => node.parameters.forEach((p) => { if (p.type === 'Identifier') declare(p); }));
        return;
      case 'ForNumericStatement': visit([node.start, node.end, node.step]); block(node.body, () => declare(node.variable)); return;
      case 'ForGenericStatement': visit(node.iterators); block(node.body, () => node.variables.forEach((v) => declare(v))); return;
      case 'RepeatStatement': block(node.body, null, () => visit(node.condition)); return;
      case 'WhileStatement': visit(node.condition); block(node.body); return;
      case 'IfStatement': for (const c of node.clauses) { visit(c.condition); block(c.body); } return;
      case 'DoStatement': block(node.body); return;
      case 'TableConstructorExpression': {
        const keys = new Set();
        for (const f of node.fields) {
          const key = f.type === 'TableKeyString' ? f.key.name : f.type === 'TableKey' && /^(String|Numeric)Literal$/.test(f.key.type) ? f.key.raw.replace(/^(["'])(.*)\1$/s, '$2') : null;
          const id = key === null ? null : `${f.type === 'TableKey' && f.key.type === 'NumericLiteral' ? 'n' : 's'}${key}`;
          if (id !== null && keys.has(id)) warn(f.key, 'duplicate-key', `The key ${key} is set twice in this table; the last one wins.`);
          if (id !== null) keys.add(id);
          if (f.type === 'TableKey') visit(f.key);
          visit(f.value);
        }
        return;
      }
      default: for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'type') visit(node[k]);
    }
  }
  block(ast.body);
  return found;
}

/* ---------------- GDScript ---------------- */

const GODOT4 = [ // written for Godot 3, no longer valid in 4
  [/^\s*tool\s*$/, 'Godot 4 uses "@tool".'],
  [/^\s*export\s*(\(|var\b)/, 'Godot 4 uses "@export".'],
  [/^\s*onready\s+var\b/, 'Godot 4 uses "@onready var".'],
  [/\byield\s*\(/, 'Godot 4 uses "await" instead of "yield".'],
  [/^\s*var\b.*\bsetget\b/, 'Godot 4 has no "setget"; write "set" and "get" under the variable.'],
  [/^\s*(remote|master|puppet|remotesync|mastersync|puppetsync)\s+(func|var)\b/, 'Godot 4 uses "@rpc".'],
];
const GODOT3 = [
  [/^\s*@(tool|export\w*|onready|rpc|icon)\b/, 'Annotations need Godot 4; this project uses Godot 3.'],
  [/\bawait\s+\w/, '"await" needs Godot 4; Godot 3 uses "yield".'],
];

function lintGdscript(src, file, { godot } = {}) {
  const { code, error } = structure(src, SPECS.gdscript);
  if (error) return [error]; // the rest would be guesswork
  const found = [];
  // Statements: a line plus what follows it inside brackets or after a backslash.
  const statements = [];
  let depth = 0;
  let joined = false;
  const original = src.split('\n');
  code.split('\n').forEach((raw, line) => {
    const text = raw.replace(/\r$/, '');
    const last = statements[statements.length - 1];
    const continues = depth > 0 || joined;
    if (!text.trim() && !continues) {
      // Blank here can also be a string on its own (a docstring), which is a statement.
      const own = (original[line] || '').trim();
      if (/^(&|\^)?r?["']/.test(own) && !(last && last.stringTo >= line)) {
        const indent = /^[ \t]*/.exec(original[line])[0];
        statements.push({ line, indent, text: `${indent}""`, stringTo: line });
      }
      return;
    }
    if (continues) last.text += ` ${text.trim()}`;
    else statements.push({ line, indent: /^[ \t]*/.exec(text)[0], text });
    for (const c of text) if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
    joined = /\\\s*$/.test(text);
  });

  const shallow = (text) => { // only what is outside brackets
    let d = 0;
    let out = '';
    for (const c of text) { if (')]}'.includes(c)) d--; out += d > 0 ? ' ' : c; if ('([{'.includes(c)) d++; }
    return out;
  };
  const width = (indent) => indent.length;
  const levels = [0];
  let style = null;
  let prev = null;
  let broken = false; // after an indentation error, later ones follow from it
  for (const s of statements) {
    const t = shallow(s.text).trimEnd();
    const body = t.trim();
    if (s.indent && !broken) {
      const mixed = /\t/.test(s.indent) && / /.test(s.indent);
      if (!mixed && !style) style = s.indent[0];
      if (mixed) { found.push(problem(s.line, 0, 'Tabs and spaces are mixed in this indentation.')); broken = true; }
      else if (s.indent[0] !== style) { found.push(problem(s.line, 0, `Indented with ${style === '\t' ? 'spaces, but the file uses tabs' : 'tabs, but the file uses spaces'}.`)); broken = true; }
    }
    const w = width(s.indent);
    if (!broken) {
      const top = levels[levels.length - 1];
      const opens = prev && (/:$/.test(prev.body) || prev.colonMissing);
      if (opens && w <= top && !prev.colonMissing) { found.push(problem(prev.line, prev.indent.length, 'Expected an indented block after this line.')); }
      else if (!opens && w > top) { found.push(problem(s.line, 0, 'Unexpected indentation.')); broken = true; }
      if (w > top) levels.push(w);
      else {
        while (levels[levels.length - 1] > w) levels.pop();
        if (levels[levels.length - 1] !== w) { found.push(problem(s.line, 0, 'This indentation matches no outer block.')); broken = true; }
      }
    }
    let colonMissing = false;
    const word = /^(?:static\s+)?(func|if|elif|else|for|while|match|class)\b/.exec(body);
    if (word) {
      const abstract = word[1] === 'func' && prev && /@abstract$/.test(prev.body);
      const rest = word[1] === 'for' ? body.replace(/^for\s+\w+\s*:[^:]*?\bin\b/, 'for x in') : body;
      if (word[1] === 'else' && /^else\s+if\b/.test(body)) found.push(problem(s.line, s.indent.length, 'GDScript uses "elif", not "else if".'));
      else if (!rest.includes(':') && !abstract) colonMissing = !!found.push(problem(s.line, s.text.trimEnd().length, `Expected ":" after this "${word[1]}".`));
      if (/^(if|elif|while)$/.test(word[1]) && /[^=!<>:+\-*/%&|^~]=(?!=)/.test(body.split(':')[0])) found.push(problem(s.line, s.indent.length, 'Assignment inside a condition; use "==" to compare.'));
    }
    if (/\w(\+\+|--)$/.test(body)) found.push(problem(s.line, s.indent.length, 'GDScript has no "++" or "--"; use "+= 1" or "-= 1".'));
    for (const [re, message] of godot === 4 ? GODOT4 : godot === 3 ? GODOT3 : []) {
      if (re.test(s.text)) found.push(problem(s.line, s.indent.length, message));
    }
    if (prev && !broken && prev.indent === s.indent && /^(return\b.*|break|continue)$/.test(prev.body)) found.push(problem(s.line, s.indent.length, 'This code is never reached.', 'unreachable', 'warning'));
    prev = { ...s, body, colonMissing };
  }
  if (prev && !broken && /:$/.test(prev.body)) found.push(problem(prev.line, prev.indent.length, 'Expected an indented block after this line.'));

  // Names: functions defined twice, local variables never used.
  const names = new Map();
  statements.forEach((s, i) => {
    const fn = /^([ \t]*)(?:static\s+)?func\s+(\w+)/.exec(s.text);
    if (!fn) return;
    if (!s.indent) {
      if (names.has(fn[2])) found.push(problem(s.line, 0, `The function "${fn[2]}" is already defined on line ${names.get(fn[2]) + 1}.`, 'duplicate-function'));
      else names.set(fn[2], s.line);
    }
    const inside = [];
    for (let k = i + 1; k < statements.length && width(statements[k].indent) > width(s.indent); k++) inside.push(statements[k]);
    const all = inside.map((x) => x.text).join('\n');
    for (const x of inside) {
      const v = /^([ \t]*var\s+)([A-Za-z]\w*)/.exec(x.text);
      if (v && all.match(new RegExp(`\\b${v[2]}\\b`, 'g')).length === 1) found.push({ ...problem(x.line, v[1].length, `The local variable "${v[2]}" is never used.`, 'unused-variable', 'warning'), endCol: v[0].length });
    }
  });
  return found;
}

/* ---------------- Papyrus (Skyrim, Fallout 4) ---------------- */

function lintPapyrus(src) {
  const code = src.replace(/;\/[^]*?\/;|\{[^}]*\}|;[^\n]*|"(?:\\.|[^"\\\n])*"/g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\\\r?\n/g, (m) => ' '.repeat(m.length - 1) + '\n');
  const open = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const col = lines[i].length - lines[i].trimStart().length;
    const end = /^end(if|while|function|event|state|property|struct|group)\b/i.exec(t);
    if (end) {
      const kind = end[1].toLowerCase();
      const last = open.pop();
      if (!last) return [problem(i, col, `Unexpected "${end[0]}": nothing is open here.`)];
      if (last.kind !== kind) return [problem(i, col, `Unexpected "${end[0]}": the "${last.kind}" on line ${last.line + 1} is still open.`)];
      continue;
    }
    const start = /^(?:auto\s+)?(if|while|state|struct|group)\b/i.exec(t) || /^(?:[\w:]+(?:\[\])?\s+)?(function|event)\s+[\w.:]+\s*\(/i.exec(t) || /^[\w:]+(?:\[\])?\s+(property)\s+\w+/i.exec(t);
    if (!start) continue;
    const kind = start[1].toLowerCase();
    if (/^(function|event)$/.test(kind) && /\bnative\b/i.test(t)) continue;
    if (kind === 'property' && /\bauto(readonly)?\b/i.test(t)) continue;
    open.push({ kind, line: i, col });
  }
  const last = open.pop();
  return last ? [problem(last.line, last.col, `This "${last.kind}" has no matching "End${last.kind}".`)] : [];
}

/* ---------------- entry points ---------------- */

const LINTERS = { javascript: lintJavaScript, typescript: lintTypeScript, json: lintJson, yaml: lintYaml, lua: lintLua, luau: lintLua, gdscript: lintGdscript, papyrus: lintPapyrus };

/** Problems of one file. `context.godot` is the Godot major version of the project, if known. */
function lint(src, file, context = {}) {
  const lang = languageOf(file);
  if (!lang) return [];
  const conflict = /^<{7} [^]*?^={7}\r?$[^]*?^>{7} /m.exec(src);
  if (conflict) return [at(src, conflict.index, 'Unresolved merge conflict.')];
  const text = src.replace(/^\uFEFF/, ' ').replace(/\r\n?/g, '\n');
  const lines = text.trimEnd().split('\n');
  const last = lines.length - 1;
  // "Unexpected end of file" belongs on the last line that has something on it.
  const inside = (p) => (p.line <= last ? p : { ...p, line: last, col: lines[last].trimEnd().length });
  try {
    if (LINTERS[lang]) return LINTERS[lang](text, file, context).map(inside);
    return SPECS[lang] ? lintStructure(text, SPECS[lang]).map(inside) : [];
  } catch { return []; } // a bug in a linter must not cost the scan its other results
}

/** Whether `file` is worth linting: known, and not somebody else's minified or cached code. */
const lintable = (file) => !!languageOf(file) && !/\.min\.\w+$|[\\/]Library[\\/]PackageCache[\\/]|(^|[\\/])(package-lock\.json|Makefile\.\w+)$/i.test(file);

/** The Godot major version from the text of project.godot. */
function godotVersion(text) {
  const m = /^config_version\s*=\s*(\d+)/m.exec(text || '');
  return !m ? null : Number(m[1]) >= 5 ? 4 : Number(m[1]) >= 3 ? 3 : null;
}

module.exports = { lint, lintable, languageOf, godotVersion, stripJsonComments, structure, SPECS };
