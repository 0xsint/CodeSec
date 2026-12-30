'use strict';

const path = require('path');
const { lex } = require('./lexer');
const { RULES } = require('./rules');

const SEVERITIES = ['low', 'medium', 'high', 'critical'];

const EXTENSIONS = {
  php: 'php', phtml: 'php', inc: 'php',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'javascript', mts: 'javascript', cts: 'javascript', tsx: 'javascript',
  py: 'python', pyw: 'python',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hh: 'c', hpp: 'c', hxx: 'c', 'c++': 'c', inl: 'c', ipp: 'c', tpp: 'c', ixx: 'c', cppm: 'c', ino: 'c',
  json: 'config', yml: 'config', yaml: 'config', ini: 'config', toml: 'config', properties: 'config',
};
const LANGUAGE_IDS = {
  php: 'php', javascript: 'javascript', javascriptreact: 'javascript',
  typescript: 'javascript', typescriptreact: 'javascript',
  python: 'python', c: 'c', cpp: 'c',
};

/** Expressions that carry data an attacker controls. */
const SOURCES = {
  php: /\$_(?:GET|POST|REQUEST|COOKIE|FILES)\b|\$_SERVER\s*\[\s*['"](?:HTTP_\w+|REQUEST_URI|QUERY_STRING|PHP_SELF|PATH_INFO)|php:\/\/input/,
  javascript: /\b(?:req|request)\s*\.\s*(?:query|body|params|headers|cookies)\b|\blocation\s*\.\s*(?:search|hash|href)\b/,
  python: /\brequest\s*\.\s*(?:args|form|values|json|data|GET|POST|cookies|headers|files|get_json|query_params)\b/,
  c: /\bargv\b|\bgetenv\s*\(/,
};

/** Calls whose result is no longer dangerous, whatever the sink. */
const SAFE_CALLS = {
  php: 'intval|floatval|boolval|count|strlen|isset|empty|in_array|array_key_exists|is_\\w+|md5|sha1|hash|bin2hex|preg_match',
  javascript: 'parseInt|parseFloat|Number|Boolean',
  python: 'int|float|bool|len|isinstance',
  c: 'atoi|strlen|sizeof',
};

const CONTROL = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'with', 'elseif', 'match', 'declare']);
const NOT_A_TYPE = new Set(['return', 'else', 'do', 'case', 'and', 'or', 'not', 'xor', 'in', 'is', 'if', 'elif', 'echo',
  'print', 'await', 'yield', 'typeof', 'void', 'throw', 'delete', 'lambda', 'assert', 'php', 'from', 'of', 'new', 'co_return']);

function languageFor(fileName, languageId) {
  const base = path.basename(fileName || '').toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) return 'config';
  return LANGUAGE_IDS[languageId] || EXTENSIONS[path.extname(base).slice(1)] || null;
}

/** Everything the rules need to know about one file. */
class SourceFile {
  constructor(src, lang) {
    this.src = src;
    this.lang = lang;
    Object.assign(this, lex(src, lang));
    this.lineStarts = [0];
    for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) this.lineStarts.push(i + 1);
  }

  position(offset) {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo, col: offset - this.lineStarts[lo] };
  }

  line(index) {
    const end = this.lineStarts[index + 1];
    return this.src.slice(this.lineStarts[index], end === undefined ? undefined : end - 1).replace(/\r$/, '');
  }

  /** Code of the line containing `offset`, strings blanked. */
  lineCode(offset) {
    const { line } = this.position(offset);
    return this.code.slice(this.lineStarts[line], this.lineStarts[line + 1]);
  }

  codeOf(span) { return this.code.slice(span.start, span.end); }
  textOf(span) { return this.text.slice(span.start, span.end); }

  /** Splits a call's arguments; `open` is the offset of "(". */
  parseArgs(open) {
    const args = [];
    let depth = 0;
    let start = open + 1;
    const limit = Math.min(this.code.length, open + 8000);
    const push = (end) => {
      let s = start;
      let e = end;
      while (s < e && /\s/.test(this.text[s])) s++;
      while (e > s && /\s/.test(this.text[e - 1])) e--;
      if (e > s) args.push({ start: s, end: e });
    };
    for (let i = open; i < limit; i++) {
      const c = this.code[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        if (--depth === 0) { push(i); return { args, end: i + 1 }; }
      } else if (c === ',' && depth === 1) { push(i); start = i + 1; }
    }
    return null;
  }

  statementEnd(start) {
    let depth = 0;
    const limit = Math.min(this.code.length, start + 4000);
    for (let i = start; i < limit; i++) {
      const c = this.code[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return i; }
      else if (c === ';' && depth === 0) return i;
      else if (this.lang === 'php' && c === '?' && this.code[i + 1] === '>') return i;
      else if (c === '\n' && depth === 0 && this.code.slice(start, i).trim()) {
        if (this.lang === 'python' && this.code[i - 1] !== '\\') return i;
        if (this.lang === 'javascript') {
          const before = this.code.slice(start, i).trimEnd().slice(-1);
          const after = this.code.slice(i, i + 200).trimStart()[0] || '';
          if (!'+-*/?:&|=,('.includes(before) && !'+-*/?:&|.,'.includes(after || ' ')) return i;
        }
      }
    }
    return limit;
  }

  /** Function bodies, as [start, end] offsets. */
  get functions() {
    if (this._functions) return this._functions;
    const out = [];
    const { code } = this;
    if (this.lang === 'python') {
      const re = /^([ \t]*)(?:async\s+)?def\s/gm;
      let m;
      while ((m = re.exec(code))) {
        const indent = m[1].length;
        let end = code.length;
        for (let l = this.position(m.index).line + 1; l < this.lineStarts.length; l++) {
          const s = code.slice(this.lineStarts[l], this.lineStarts[l + 1]);
          if (s.trim() && /^[ \t]*/.exec(s)[0].length <= indent && !/^\s*\)/.test(s)) { end = this.lineStarts[l]; break; }
        }
        out.push([m.index, end]);
      }
    } else {
      const parens = [];
      const braces = [];
      let pending = -1;
      for (let i = 0; i < code.length; i++) {
        const c = code[i];
        if (c === '(') {
          const w = /(\w+)\s*$/.exec(code.slice(Math.max(0, i - 24), i));
          parens.push([i, !!w && CONTROL.has(w[1])]);
        } else if (c === ')') {
          const p = parens.pop();
          pending = p && !p[1] ? p[0] : -1;
        } else if (c === '=' && code[i + 1] === '>') {
          pending = pending >= 0 ? pending : i;
          i++;
        } else if (c === ';' || c === ',' || c === '=') pending = -1;
        else if (c === '{') {
          const block = /\b(?:try|else|do|finally)\s*$/.test(code.slice(Math.max(0, i - 12), i));
          braces.push(block ? -1 : pending);
          pending = -1;
        } else if (c === '}') {
          const start = braces.pop();
          if (start >= 0) out.push([start, i + 1]);
          pending = -1;
        }
      }
    }
    return (this._functions = out);
  }

  scopeOf(offset) {
    let best = null;
    for (const f of this.functions) {
      if (f[0] <= offset && offset < f[1] && (!best || f[0] > best[0])) best = f;
    }
    return best;
  }

  /** variable name -> assignments, in file order */
  get assignments() {
    if (this._assignments) return this._assignments;
    const map = new Map();
    const add = (name, at, start, append) => {
      const list = map.get(name) || [];
      list.push({ at, start, end: this.statementEnd(start), append, scope: this.scopeOf(at) });
      map.set(name, list);
    };
    const php = this.lang === 'php';
    const re = php
      ? /(\$\w+)\s*(\.?)=(?![=>])/g
      : /(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*:\s*[\w<>[\]|., ]{1,60}?)?\s*(\+?)=(?![=>])/g;
    let m;
    while ((m = re.exec(this.code))) add(m[1], m.index, re.lastIndex, !!m[2]);
    if (this.lang === 'javascript') {
      const de = /\{([^{}=]{1,400})\}\s*=(?![=>])/g;
      while ((m = de.exec(this.code))) {
        for (const part of m[1].split(',')) {
          const name = part.split(':').pop().trim();
          if (/^[\w$]+$/.test(name)) add(name, m.index, de.lastIndex, false);
        }
      }
    }
    if (php) {
      const fe = /\bforeach\s*\(\s*(\$[^()]{1,200}?)\s+as\s+([^()]{1,200})\)/g;
      while ((m = fe.exec(this.code))) {
        const start = this.code.indexOf(m[1], m.index);
        for (const name of m[2].match(/\$\w+/g) || []) {
          const list = map.get(name) || [];
          list.push({ at: m.index, start, end: start + m[1].length, append: false, scope: this.scopeOf(m.index) });
          map.set(name, list);
        }
      }
    }
    for (const list of map.values()) list.sort((a, b) => a.at - b.at);
    return (this._assignments = map);
  }

  /** The assignments that decide a variable's value at `offset`: the last one plus any appends. */
  reaching(name, offset) {
    const list = this.assignments.get(name);
    if (!list) return [];
    const scope = this.scopeOf(offset);
    const out = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const a = list[i];
      if (a.end > offset) continue;
      const visible = this.lang === 'javascript'
        ? !a.scope || (a.scope[0] <= offset && offset < a.scope[1])
        : a.scope === scope;
      if (!visible) continue;
      out.push(a);
      if (!a.append) break;
    }
    return out;
  }

  /** Code of a span with safe sub-expressions blanked (same length). */
  unsanitized(span, sanitizers) {
    let code = this.codeOf(span);
    const names = [SAFE_CALLS[this.lang], sanitizers].filter(Boolean).join('|');
    const re = new RegExp(`(?<![\\w$])(?:${names})\\s*\\(`, 'gi');
    let m;
    while ((m = re.exec(code))) {
      const call = this.parseArgs(span.start + re.lastIndex - 1);
      const end = call ? Math.min(call.end - span.start, code.length) : code.length;
      code = code.slice(0, m.index) + ' '.repeat(end - m.index) + code.slice(end);
      re.lastIndex = end;
    }
    if (this.lang === 'php') {
      code = code.replace(/\((?:int|integer|float|bool|boolean)\)\s*\$\w+(?:\s*\[[^\]]*\])*/gi, (s) => ' '.repeat(s.length));
    }
    return code;
  }

  /** Follows variables back to user input. Returns the offset of the source, or -1. */
  taintedAt(span, sanitizers, depth = 0, seen = new Set()) {
    const source = SOURCES[this.lang];
    if (!source || !span) return -1;
    const code = this.unsanitized(span, sanitizers);
    // Source patterns may look at string contents ($_SERVER['HTTP_X']), so put
    // strings back wherever the code was not removed as sanitized.
    const original = this.codeOf(span);
    const text = this.textOf(span);
    let mixed = text;
    if (code !== original) {
      mixed = '';
      for (let i = 0; i < text.length; i++) mixed += code[i] === ' ' && original[i] !== ' ' ? ' ' : text[i];
    }
    const re = new RegExp(source.source, 'g');
    let m;
    while ((m = re.exec(mixed))) {
      // Ignore a source name that is only mentioned inside a string literal.
      if (/^php:/.test(m[0]) || code[m.index] === mixed[m.index]) return span.start + m.index;
    }
    if (depth >= 5) return -1;
    const vars = new Set(code.match(this.lang === 'php' ? /\$\w+/g : /(?<![\w$.])[A-Za-z_$][\w$]*/g) || []);
    for (const name of [...vars].slice(0, 12)) {
      for (const a of this.reaching(name, span.start)) {
        if (seen.has(a)) continue;
        seen.add(a);
        const hit = this.taintedAt(a, sanitizers, depth + 1, seen);
        if (hit >= 0) return hit;
      }
    }
    return -1;
  }

  /** True when the expression contains a variable or call, not only literals and CONSTANTS. */
  isDynamic(span, sanitizers) {
    if (!span) return false;
    const code = this.unsanitized(span, sanitizers)
      .replace(/\b[a-zA-Z]{1,3}(?=["'])/g, '')
      .replace(/(?<![\w$>.])(?:sprintf|implode|trim|dirname)(?=\s*\()/g, '') // only as dynamic as their arguments
      .replace(/(?<![\w$])[A-Z][A-Z0-9_]*(?![\w(])/g, '')
      .replace(/\b(?:true|false|null|None|True|False|undefined|sizeof)\b/gi, '')
      .replace(/\b0x[\da-f]+\w*|\b\d[\w.]*/gi, '');
    return /[A-Za-z_$]/.test(code);
  }

  /** If the span is just a variable, the expression last assigned to it; else the span. */
  resolve(span) {
    if (!span || !/^\$?[\w]+$/.test(this.codeOf(span).trim())) return span;
    const list = this.reaching(this.codeOf(span).trim(), span.start);
    return list.length ? list.find((a) => this.isDynamic(a)) || list[0] : span;
  }

  /** C only: is `name` a local char array here, so that sizeof(name) is its real size? */
  isLocalCharArray(name, offset) {
    if (!/^\w+$/.test(name)) return false;
    const scope = this.scopeOf(offset);
    if (!scope) return false;
    return new RegExp(`\\bchar\\s+${name}\\s*\\[[^\\]]*\\]\\s*[;=]`).test(this.code.slice(scope[0], offset));
  }

  canInsertLineAbove(line) {
    const at = this.lineStarts[line];
    if (this.regions.some(([s, e]) => s < at && at <= e && this.src.slice(s, e).includes('\n'))) return false;
    if (this.lang === 'php' && this.regions.some(([s, e]) => s === at && at < e && this.src[s] !== '/' && this.src[s] !== '#')) return false;
    return line === 0 ? this.lang !== 'php' : !/\\$/.test(this.line(line - 1));
  }
}

function* matches(rule, file) {
  const flags = file.lang === 'php' ? 'gi' : 'g';
  if (rule.calls || rule.methods) {
    const parts = [];
    if (rule.calls) parts.push(`(?<![\\w$.]|->|::)(?:${rule.calls})`);
    if (rule.methods) parts.push(`(?<=->|\\?\\.|\\.|::)(?:${rule.methods})`);
    const re = new RegExp(`(?:${parts.join('|')})\\s*\\(`, flags);
    let m;
    while ((m = re.exec(file.code))) {
      // "int strcpy(" / "function exec(" / "def eval(" are declarations, not calls.
      const before = /([A-Za-z_]\w*)[ \t]+[&*]?$/.exec(file.code.slice(Math.max(0, m.index - 60), m.index));
      if (before && !NOT_A_TYPE.has(before[1])) continue;
      const call = file.parseArgs(re.lastIndex - 1);
      if (!call) continue;
      yield { start: m.index, end: call.end, name: m[0].replace(/\s*\($/, ''), nameEnd: m.index + m[0].replace(/\s*\($/, '').length, args: call.args };
    }
  }
  if (rule.statement) {
    const re = new RegExp(rule.statement.source, flags);
    let m;
    while ((m = re.exec(file.code))) {
      const end = file.statementEnd(re.lastIndex);
      yield { start: m.index, end, name: m[0].trim(), args: [{ start: re.lastIndex, end }] };
    }
  }
  if (rule.pattern) {
    const re = new RegExp(rule.pattern.source, [...new Set(`g${rule.pattern.flags}`)].join(''));
    let m;
    while ((m = re.exec(rule.view === 'text' ? file.text : file.code))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      yield { start: m.index, end: m.index + m[0].length, name: m[0], args: [], match: m };
    }
  }
}

function suppressions(src) {
  const perLine = new Map();
  if (!src.includes('codeprotection-ignore')) return { perLine, file: false };
  let file = false;
  src.split('\n').forEach((text, i) => {
    const m = /codeprotection-ignore-(next-line|line|file)\b([ \t,A-Z0-9]*)/.exec(text);
    if (!m) return;
    if (m[1] === 'file') { file = true; return; }
    const ids = m[2].match(/[A-Z]+\d+/g);
    const line = m[1] === 'line' ? i : i + 1;
    if (!perLine.has(line)) perLine.set(line, []);
    perLine.get(line).push(ids);
  });
  return { perLine, file };
}

/**
 * Scans one file. Pure function: no I/O and no VS Code dependency.
 * options: { fileName, languageId, disabledRules, minSeverity }
 */
function scan(src, options = {}) {
  const lang = languageFor(options.fileName, options.languageId);
  if (!lang) return [];
  const ignored = suppressions(src);
  if (ignored.file) return [];
  const file = new SourceFile(src, lang);
  const disabled = new Set(options.disabledRules || []);
  const min = Math.max(0, SEVERITIES.indexOf(options.minSeverity));
  const findings = [];

  for (const rule of RULES) {
    if (disabled.has(rule.id) || !rule.langs.includes(lang)) continue;
    for (const m of matches(rule, file)) {
      const result = rule.test ? rule.test(m, file) : {};
      if (!result) continue;
      const severity = result.severity || rule.severity;
      if (SEVERITIES.indexOf(severity) < min) continue;
      const start = result.start === undefined ? m.start : result.start;
      const end = result.end === undefined ? m.end : result.end;
      const from = file.position(start);
      const to = file.position(end);
      const ids = ignored.perLine.get(from.line);
      if (ids && ids.some((list) => !list || list.includes(rule.id))) continue;
      const source = result.source >= 0 ? file.position(result.source).line : undefined;
      findings.push({
        ruleId: rule.id, title: rule.title, severity, cwe: rule.cwe,
        why: result.why || rule.why, advice: rule.fix,
        line: from.line, col: from.col, endLine: to.line, endCol: to.col,
        sourceLine: source,
        snippet: rule.redact ? '(redacted)' : file.line(from.line).trim().slice(0, 200),
        edits: result.edits, editTitle: result.editTitle,
        canSuppress: file.canInsertLineAbove(from.line),
      });
    }
  }
  findings.sort((a, b) => a.line - b.line || a.col - b.col);
  return findings;
}

/** One-line text for the Problems panel. */
function describe(f) {
  const flow = f.sourceLine === undefined ? '' : ` User input enters at line ${f.sourceLine + 1}.`;
  return `${f.title}: ${f.why}${flow}\nFix: ${f.advice}`;
}

module.exports = { scan, describe, languageFor, SEVERITIES, EXTENSIONS };
