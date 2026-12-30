'use strict';

/**
 * Builds fuzzing material for a finding. Pure and dependency-free: it produces
 * test inputs, a runnable harness, and classifies run results. It never spawns
 * anything itself - the extension owns execution, so this stays testable and safe.
 *
 * An input is { name, data } where data is a string (it may hold control bytes
 * such as "\x00"). The deterministic corpus always works; the on-device model
 * only augments it, so fuzzing is useful even with no model running.
 */

const CTRL = { nul: '\x00', nl: '\n', crlf: '\r\n' };
const LENGTHS = [0, 1, 7, 8, 15, 16, 17, 31, 32, 63, 64, 127, 128, 255, 256, 1024, 4096, 65535];

function category(finding) {
  const byCwe = {
    78: 'cmd', 89: 'sql', 79: 'xss', 22: 'path', 98: 'path', 918: 'ssrf', 601: 'redirect',
    502: 'deserialize', 95: 'code', 1336: 'template', 134: 'format', 190: 'numeric',
    120: 'overflow', 121: 'overflow', 122: 'overflow', 787: 'overflow', 806: 'overflow', 242: 'overflow', 416: 'overflow',
  };
  return byCwe[finding.cwe] || 'generic';
}

const GENERIC = [
  { name: 'empty', data: '' },
  { name: 'single', data: 'A' },
  { name: 'long-4k', data: 'A'.repeat(4096) },
  { name: 'nul-byte', data: `abc${CTRL.nul}def` },
  { name: 'newlines', data: `a${CTRL.nl}b${CTRL.crlf}c` },
  { name: 'quotes', data: `"'\`` },
  { name: 'unicode', data: 'Ω≈ç√∫˜µ\u202e\uffff' },
  { name: 'fmt-specifiers', data: '%s%n%x%p' },
  { name: 'big-number', data: '99999999999999999999999999' },
  { name: 'neg-number', data: '-2147483648' },
];

const LISTS = {
  overflow: () => LENGTHS.map((n) => ({ name: `len-${n}`, data: 'A'.repeat(n) }))
    .concat([{ name: 'len-16-nl', data: `${'A'.repeat(16)}\n` }, { name: 'no-terminator', data: 'A'.repeat(31) }]),
  numeric: () => [
    { name: 'int-max', data: '2147483647' }, { name: 'int-overflow', data: '2147483648' },
    { name: 'uint-max', data: '4294967295' }, { name: 'size-wrap', data: '4294967296' },
    { name: 'neg', data: '-1' }, { name: 'huge', data: '18446744073709551616' }, { name: 'zero', data: '0' },
  ],
  format: () => [
    { name: 'read-stack', data: '%x.%x.%x.%x.%x.%x.%x.%x' },
    { name: 'read-str', data: '%s%s%s%s' }, { name: 'write-n', data: '%n' },
    { name: 'wide', data: '%999999999d' }, { name: 'positional', data: '%7$n' }, { name: 'mixed', data: 'AAAA%x%x%n' },
  ],
  cmd: () => ['; id', '| id', '|| id', '&& id', '`id`', '$(id)', '\nid', '; sleep 3', "' ; id ; '", '& whoami', '%0aid']
    .map((p, i) => ({ name: `inject-${i}`, data: `127.0.0.1${p}` })),
  sql: () => ["'", '"', "' OR '1'='1", "' OR 1=1-- -", "'; DROP TABLE users;-- -", "' UNION SELECT NULL-- -",
    '1) OR (1=1', "\\'", "' AND SLEEP(3)-- -", '%27 OR 1=1'].map((p, i) => ({ name: `sqli-${i}`, data: p })),
  path: () => ['../etc/passwd', '../../../../etc/passwd', '..\\..\\..\\windows\\win.ini', '....//....//etc/passwd',
    '%2e%2e%2fetc%2fpasswd', '/etc/passwd', 'file:///etc/passwd', '../'.repeat(16) + 'etc/passwd', 'a/../../b']
    .map((p, i) => ({ name: `path-${i}`, data: p })),
  xss: () => ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "'-alert(1)-'", 'javascript:alert(1)',
    '<svg/onload=alert(1)>', '</title><script>alert(1)</script>', '{{7*7}}'].map((p, i) => ({ name: `xss-${i}`, data: p })),
  ssrf: () => ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:22', 'http://localhost:11434/',
    'file:///etc/passwd', 'http://[::1]/', 'http://0.0.0.0:80', 'gopher://127.0.0.1:6379/_INFO']
    .map((p, i) => ({ name: `ssrf-${i}`, data: p })),
  redirect: () => ['//evil.example', 'https://evil.example', '/\\evil.example', 'http://good.example@evil.example',
    'javascript:alert(1)', '/%2f%2fevil.example'].map((p, i) => ({ name: `redir-${i}`, data: p })),
  deserialize: () => ['O:8:"stdClass":0:{}', 'a:1:{i:0;i:1;}', '{"__proto__":{"admin":true}}',
    '!!python/object/apply:os.system ["id"]'].map((p, i) => ({ name: `deser-${i}`, data: p })),
  code: () => ['1;phpinfo()', "__import__('os').system('id')", 'process.exit(1)', '1)()//', '${7*7}']
    .map((p, i) => ({ name: `code-${i}`, data: p })),
  template: () => ['{{7*7}}', '${7*7}', '#{7*7}', '{{config}}', "{{ ''.__class__ }}", '{%print(7*7)%}']
    .map((p, i) => ({ name: `ssti-${i}`, data: p })),
  generic: () => [],
};

/** Deterministic inputs for a finding, most specific first, deduplicated. */
function corpus(finding) {
  const cat = category(finding);
  const all = (LISTS[cat] || LISTS.generic)().concat(GENERIC);
  const seen = new Set();
  const out = [];
  for (const c of all) if (!seen.has(c.data)) { seen.add(c.data); out.push(c); }
  return out;
}

function buildFuzzMessages(finding, ctx, cat = category(finding)) {
  const window = require('./ai').codeWindow(ctx.lines, finding.line, ctx.radius == null ? 25 : ctx.radius);
  const system = 'You generate fuzzing inputs for a security test of software the user is authorized to test. You run locally, on-device.';
  const user = [
    `Target: ${finding.ruleId} ${finding.title} (CWE-${finding.cwe}), category "${cat}", language ${ctx.language}.`,
    `Flagged line ${finding.line + 1}: ${(ctx.lines[finding.line] || '').trim()}`,
    '',
    'Code around it:',
    '```' + ctx.language,
    window.replace(/```/g, "'''"),
    '```',
    '',
    'Output ONLY a JSON array of 15 raw string inputs (no keys, no commentary, no code fences) that are most likely to trigger or probe this specific weakness in this code. Each item is one input string.',
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function unescapeLiteral(s) {
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\0/g, '\x00')
    .replace(/\\(['"\\/])/g, '$1');
}

/**
 * Leniently pulls input strings out of a model reply. Handles a clean JSON
 * array, a JS-ish array with `"x".repeat(n)` (which small models love to emit),
 * and a plain bullet/line list, skipping prose and code fences.
 */
function parseAiInputs(text, cap = 40) {
  if (!text) return [];
  const out = [];
  const push = (s) => {
    if (typeof s !== 'string') return;
    const v = s.slice(0, 65535);
    if (v.length && !out.includes(v)) out.push(v);
  };
  const block = (text.match(/\[[\s\S]*\]/) || [])[0];
  if (block) {
    try {
      const arr = JSON.parse(block);
      if (Array.isArray(arr) && arr.every((x) => x === null || typeof x !== 'object')) {
        arr.forEach((x) => push(String(x)));
        return out.slice(0, cap);
      }
    } catch { /* salvage below */ }
    // Salvage quoted literals, each optionally followed by .repeat(n).
    const re = /(["'])((?:\\.|(?!\1)[\s\S])*)\1\s*(?:\.repeat\(\s*(\d+)\s*\))?/g;
    let m;
    while ((m = re.exec(block))) {
      const s = unescapeLiteral(m[2]);
      push(m[3] ? s.repeat(Math.min(Number(m[3]), 200000)) : s);
    }
    if (out.length) return out.slice(0, cap);
  }
  let inFence = false;
  for (let line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    line = line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim();
    if (!line || /^(here|these|the following)/i.test(line)) continue;
    const m = /^(["'])([\s\S]*)\1,?$/.exec(line);
    push(m ? unescapeLiteral(m[2]) : line.replace(/,$/, ''));
  }
  return out.slice(0, cap);
}

function mergeCorpus(base, extra, cap = 80) {
  const out = [];
  const seen = new Set();
  const add = (c) => { if (!seen.has(c.data)) { seen.add(c.data); out.push(c); } };
  base.forEach(add);
  extra.forEach((data, i) => add({ name: `ai-${i}`, data }));
  return out.slice(0, cap);
}

const pyBytes = (s) => 'b"' + Array.from(s, (ch) => {
  const c = ch.codePointAt(0);
  if (ch === '"') return '\\"';
  if (ch === '\\') return '\\\\';
  if (c === 9) return '\\t';
  if (c === 10) return '\\n';
  if (c === 13) return '\\r';
  if (c < 32 || c > 126) return c <= 0xff ? `\\x${c.toString(16).padStart(2, '0')}` : encodeURIComponent(ch).replace(/%/g, '\\x').toLowerCase();
  return ch;
}).join('') + '"';

/** A self-contained Python fuzz harness embedding the corpus. */
function harnessScript(finding, ctx, cases, opts = {}) {
  const delivery = opts.delivery || 'stdin';
  const command = opts.command || './target';
  const url = opts.url || 'http://localhost:8000/?input={}';
  const timeout = (opts.timeoutMs || 5000) / 1000;
  const cmdList = command.trim().split(/\s+/);
  const lines = [];
  lines.push('#!/usr/bin/env python3');
  lines.push('# CodeProtection fuzz harness (generated on-device).');
  lines.push(`# Target: ${finding.ruleId} ${finding.title} (CWE-${finding.cwe}) at ${ctx.fileName}:${finding.line + 1}`);
  lines.push('# Run only against software you are authorized to test.');
  lines.push('import subprocess, sys');
  if (delivery === 'http') lines.push('import urllib.request, urllib.parse');
  lines.push('');
  lines.push('CASES = [');
  for (const c of cases) lines.push(`    (${JSON.stringify(c.name)}, ${pyBytes(c.data)}),`);
  lines.push(']');
  lines.push('');
  lines.push('SANITIZER = (b"AddressSanitizer", b"Segmentation fault", b"SIGSEGV", b"stack smashing",');
  lines.push('             b"runtime error:", b"heap-buffer-overflow", b"use-after-free", b"panicked at")');
  lines.push('');
  lines.push('def interesting(code, out, err):');
  lines.push('    blob = (out or b"") + (err or b"")');
  lines.push('    if any(m in blob for m in SANITIZER): return "crash (sanitizer)"');
  lines.push('    if code is not None and code < 0: return f"crash (signal {-code})"');
  lines.push('    if code not in (0, None): return f"exit {code}"');
  lines.push('    return None');
  lines.push('');
  lines.push('def run(data):');
  if (delivery === 'http') {
    lines.push(`    target = ${JSON.stringify(url)}.replace("{}", urllib.parse.quote(data))`);
    lines.push('    try:');
    lines.push(`        r = urllib.request.urlopen(target, timeout=${timeout})`);
    lines.push('        return (0, r.read(), b"")');
    lines.push('    except urllib.error.HTTPError as e:');
    lines.push('        return (e.code if e.code >= 500 else 0, e.read(), b"")');
    lines.push('    except Exception as e:');
    lines.push('        return (None, b"", str(e).encode())');
  } else if (delivery === 'arg') {
    lines.push(`    argv = [a.replace("{}", data.decode("latin1")) for a in ${JSON.stringify(cmdList)}]`);
    lines.push('    if "{}" not in ' + JSON.stringify(command) + ': argv.append(data.decode("latin1"))');
    lines.push(`    p = subprocess.run(argv, capture_output=True, timeout=${timeout})`);
    lines.push('    return (p.returncode, p.stdout, p.stderr)');
  } else {
    lines.push(`    p = subprocess.run(${JSON.stringify(cmdList)}, input=data, capture_output=True, timeout=${timeout})`);
    lines.push('    return (p.returncode, p.stdout, p.stderr)');
  }
  lines.push('');
  lines.push('findings = 0');
  lines.push('for name, data in CASES:');
  lines.push('    try:');
  lines.push('        code, out, err = run(data)');
  lines.push('    except subprocess.TimeoutExpired:');
  lines.push('        print(f"[HANG]  {name}: no response within the timeout"); findings += 1; continue');
  lines.push('    verdict = interesting(code, out, err)');
  lines.push('    if verdict:');
  lines.push('        findings += 1');
  lines.push('        print(f"[!]     {name}: {verdict}  input={data[:60]!r}")');
  lines.push('    else:');
  lines.push('        print(f"[ ok ]  {name}")');
  lines.push('print(f"\\n{findings} interesting case(s) out of {len(CASES)}.")');
  lines.push('sys.exit(1 if findings else 0)');
  return lines.join('\n') + '\n';
}

const SANITIZER = /AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:|Segmentation fault|SIGSEGV|SIGABRT|stack smashing|heap-buffer-overflow|double free|use-after-free|panicked at/i;

/** Verdict for one executed case. result: { timedOut, code, signal, stdout, stderr } */
function classify(result, okCodes = [0]) {
  if (result.timedOut) return { verdict: 'hang', reason: 'no response within the timeout' };
  const blob = `${result.stdout || ''}${result.stderr || ''}`;
  if (SANITIZER.test(blob)) return { verdict: 'crash', reason: `sanitizer/crash message: ${(SANITIZER.exec(blob) || [''])[0]}` };
  if (result.signal) return { verdict: 'crash', reason: `killed by signal ${result.signal}` };
  if (result.code != null && result.code < 0) return { verdict: 'crash', reason: `signal exit (${result.code})` };
  if (/Traceback \(most recent call last\)|Unhandled exception|Fatal error:/i.test(blob)) return { verdict: 'error', reason: 'uncaught exception' };
  if (result.code != null && !okCodes.includes(result.code)) return { verdict: 'error', reason: `exit code ${result.code}` };
  return { verdict: 'ok', reason: '' };
}

/** Builds argv/stdin/url for one case from a command template with a {} placeholder. */
function substitute(delivery, template, data) {
  if (delivery === 'http' || delivery === 'arg') {
    const encoded = delivery === 'http' ? encodeURIComponent(data) : data;
    if (template.includes('{}')) return template.split('{}').join(encoded);
    return delivery === 'arg' ? `${template} ${data}` : template;
  }
  return template; // stdin: data goes to the process input, command is unchanged
}

module.exports = { category, corpus, buildFuzzMessages, parseAiInputs, mergeCorpus, harnessScript, classify, substitute, pyBytes };
