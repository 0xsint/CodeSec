'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { lex } = require('../engine/lexer');
const { RULES } = require('../engine/rules');
const { scan, describe, languageFor, SEVERITIES } = require('../engine/scanner');
const { toMarkdown, toSarif, explainRule } = require('../engine/report');

const FILE = { php: 'x.php', javascript: 'x.js', python: 'x.py', c: 'x.cpp' };
const ids = (src, fileName, options) => scan(src, { fileName, ...options }).map((f) => f.ruleId);

/** The file an example belongs in: rules for several languages have PHP or JavaScript examples. */
function exampleFile(rule, src) {
  if (!rule.langs.includes('php')) return FILE[rule.langs[0]];
  if (/^<\?/.test(src) || !rule.langs.includes('javascript')) return FILE.php;
  return /;\s*$/.test(src) ? FILE.javascript : FILE.python;
}

function applyEdits(src, edits) {
  return [...edits].sort((a, b) => b.start - a.start)
    .reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), src);
}

// ------------------------------------------------------------------ rules

test('rule ids are unique and every rule is complete', () => {
  assert.strictEqual(new Set(RULES.map((r) => r.id)).size, RULES.length);
  for (const r of RULES) {
    assert.ok(SEVERITIES.includes(r.severity), `${r.id} severity`);
    assert.ok(Number.isInteger(r.cwe), `${r.id} cwe`);
    for (const key of ['title', 'why', 'fix', 'bad', 'good']) assert.ok(r[key], `${r.id} ${key}`);
  }
});

for (const rule of RULES) {
  test(`${rule.id} reports its bad examples and not its good ones`, () => {
    for (const { bad, good } of [rule, ...rule.more]) {
      assert.ok(ids(bad, exampleFile(rule, bad)).includes(rule.id), `bad example was missed: ${bad}`);
      assert.ok(!ids(good, exampleFile(rule, good)).includes(rule.id), `good example was reported: ${good}`);
    }
  });
}

test('every rule says how it is exploited, and the page of a rule has all its examples', () => {
  const examples = require('../engine/examples.json');
  for (const id of Object.keys(examples)) assert.ok(RULES.some((r) => r.id === id), `${id} has examples but does not exist`);
  for (const rule of RULES) {
    const text = explainRule(rule.id);
    assert.ok(!text.includes('No exploitation notes'), rule.id);
    for (const { bad, good } of rule.more) assert.ok(text.includes(bad) && text.includes(good), rule.id);
  }
  assert.ok(!explainRule('CPP001').includes('Proof of concept'));
});

test('C++: its own kinds of files are scanned, and correct modern code is left alone', () => {
  for (const name of ['a.cpp', 'a.cc', 'a.hpp', 'a.ixx', 'a.tpp', 'a.ino']) assert.strictEqual(languageFor(name), 'c', name);
  assert.deepStrictEqual(ids('void f(Item *n) {\n  while (n) { Item *next = n->next; delete n; n = next; }\n}', 'a.cpp'), []);
  assert.deepStrictEqual(ids('void f(bool a) {\n  int *p = new int(1);\n  if (a) { delete p; return; }\n  p[0] = 2;\n  delete p;\n}', 'a.cpp'), []);
  assert.deepStrictEqual(ids('void f() {\n  try { g(); } catch (...) { /* the caller has logged it */ }\n}', 'a.cpp'), []);
});

test('automatic fixes for the bad examples silence their own finding', () => {
  let checked = 0;
  for (const rule of RULES) {
    const fileName = exampleFile(rule, rule.bad);
    const found = scan(rule.bad, { fileName }).find((f) => f.ruleId === rule.id);
    if (!found || !found.edits) continue;
    checked++;
    assert.ok(found.editTitle, `${rule.id} editTitle`);
    const fixed = applyEdits(rule.bad, found.edits);
    assert.ok(!ids(fixed, fileName).includes(rule.id), `${rule.id} is still reported in: ${fixed}`);
  }
  assert.ok(checked > 0);
});

// ------------------------------------------------------------------ lexer

test('lex keeps offsets and line breaks aligned, also in unfinished code', () => {
  const samples = [
    ['php', '<b>hi</b>\r\n<?php /* a\r\nb */ echo "x $y"; ?>\n<i>'],
    ['javascript', 'const a = `x ${b + "c"} y`; // z\nconst r = /["\']/g;'],
    ['python', 's = """a\nb"""  # c\nt = f"{x} y"'],
    ['c', 'char *s = "a\\"b"; /* never closed'],
    ['javascript', 'const s = "never closed'],
    ['php', ''],
  ];
  for (const [lang, src] of samples) {
    const { code, text } = lex(src, lang);
    for (const view of [code, text]) {
      assert.strictEqual(view.length, src.length, src);
      assert.strictEqual(view.replace(/[^\r\n]/g, ''), src.replace(/[^\r\n]/g, ''), src);
    }
  }
});

test('lex blanks comments in both views and string contents only in code', () => {
  const { code, text } = lex('f("secret"); // note', 'javascript');
  assert.strictEqual(code.trimEnd(), 'f("      ");');
  assert.strictEqual(text.trimEnd(), 'f("secret");');
});

test('lex keeps interpolated expressions as code', () => {
  assert.match(lex('`a ${name} b`', 'javascript').code, /^` +name. +`$|^` +\$\{name\} +`$/);
  assert.match(lex('<?php "a $name b";', 'php').code, /" +\$name +"/);
  assert.match(lex('f"a {name} b"', 'python').code, /" +\{name\} +"/);
  assert.doesNotMatch(lex('"a {name} b"', 'python').code, /name/);
  assert.doesNotMatch(lex("<?php 'a $name b';", 'php').code, /name/);
});

test('lex does not mistake quotes in a regex, or a division, for a string or regex', () => {
  assert.match(lex('const r = /["]/; call();', 'javascript').code, /call\(\);$/);
  assert.strictEqual(lex('a / b / c', 'javascript').code, 'a / b / c');
});

// ---------------------------------------------------------------- scanner

test('languageFor uses the editor language first, then the file name', () => {
  assert.strictEqual(languageFor('a/b/INDEX.PHP'), 'php');
  assert.strictEqual(languageFor('app.tsx'), 'javascript');
  assert.strictEqual(languageFor('lib.hpp'), 'c');
  assert.strictEqual(languageFor('.env'), 'config');
  assert.strictEqual(languageFor('.env.local'), 'config');
  assert.strictEqual(languageFor('untitled', 'python'), 'python');
  assert.strictEqual(languageFor('picture.png'), null);
  assert.strictEqual(languageFor(undefined), null);
});

test('scan returns nothing for unknown file types and empty files', () => {
  assert.deepStrictEqual(scan('eval(x)', { fileName: 'x.txt' }), []);
  assert.deepStrictEqual(scan('eval(x)'), []);
  assert.deepStrictEqual(scan('', { fileName: 'x.js' }), []);
});

test('dangerous calls in comments, strings and declarations are not reported', () => {
  assert.deepStrictEqual(ids('// eval(x)\nconst s = "eval(x)";\n', 'x.js'), []);
  assert.deepStrictEqual(ids('function eval(x) { return x; }', 'x.js'), []);
  assert.deepStrictEqual(ids('<p>system($cmd)</p>', 'x.php'), []);
});

test('a finding has zero-based positions and a trimmed snippet', () => {
  const [f, ...rest] = scan('let a;\n  eval(code);\n', { fileName: 'x.js' });
  assert.strictEqual(rest.length, 0);
  assert.deepStrictEqual([f.line, f.col, f.endLine, f.endCol], [1, 2, 1, 12]);
  assert.strictEqual(f.snippet, 'eval(code);');
});

test('findings are sorted by position', () => {
  const found = scan('a.innerHTML = x;\neval(y); eval(z);\n', { fileName: 'x.js' });
  assert.deepStrictEqual(found.map((f) => [f.line, f.col]), [[0, 1], [1, 0], [1, 9]]);
});

test('user input is followed through variables and raises the severity', () => {
  const [hot] = scan("<?php\n$a = $_GET['h'];\n$b = 'ping ' . $a;\nsystem($b);\n", { fileName: 'x.php' });
  assert.deepStrictEqual([hot.ruleId, hot.severity, hot.sourceLine], ['PHP001', 'critical', 1]);
  const [warm] = scan('<?php\nsystem($cmd);\n', { fileName: 'x.php' });
  assert.deepStrictEqual([warm.ruleId, warm.severity, warm.sourceLine], ['PHP001', 'medium', undefined]);
});

test('sanitizers, casts and overwritten variables stop the flow of user input', () => {
  const echo = (code) => ids(`<?php\n${code}\n`, 'x.php');
  assert.deepStrictEqual(echo("$a = $_GET['a']; echo $a;"), ['PHP003']);
  assert.deepStrictEqual(echo("$a = htmlspecialchars($_GET['a']); echo $a;"), []);
  assert.deepStrictEqual(echo("$a = (int) $_GET['a']; echo $a;"), []);
  assert.deepStrictEqual(echo("$a = $_GET['a']; $a = 'fixed'; echo $a;"), []);
  assert.deepStrictEqual(echo("$a = $_GET['a']; $a .= '!'; echo $a;"), ['PHP003']);
});

test('user input in one function does not taint the same name in another', () => {
  const src = "<?php\nfunction a() { $x = $_GET['x']; return 1; }\nfunction b($x) { echo $x; }\n";
  assert.deepStrictEqual(ids(src, 'x.php'), []);
});

test('variables that refer to each other do not loop forever', () => {
  assert.deepStrictEqual(ids('<?php\n$a = $b;\n$b = $a;\n$a = $b;\necho $a;\n', 'x.php'), []);
});

test('disabledRules and minSeverity filter findings', () => {
  const src = 'eval(x);\ntry { a(); } catch (e) {}\n';
  assert.deepStrictEqual(ids(src, 'x.js'), ['JS001', 'GEN007']);
  assert.deepStrictEqual(ids(src, 'x.js', { disabledRules: ['JS001'] }), ['GEN007']);
  assert.deepStrictEqual(ids(src, 'x.js', { minSeverity: 'high' }), ['JS001']);
  assert.deepStrictEqual(ids(src, 'x.js', { minSeverity: 'critical' }), []);
});

test('ignore comments silence a line, the next line, one rule or the file', () => {
  assert.deepStrictEqual(ids('eval(x); // codeprotection-ignore-line\n', 'x.js'), []);
  assert.deepStrictEqual(ids('// codeprotection-ignore-next-line\neval(x);\neval(y);\n', 'x.js'), ['JS001']);
  assert.deepStrictEqual(ids('// codeprotection-ignore-next-line JS001\neval(x);\n', 'x.js'), []);
  assert.deepStrictEqual(ids('// codeprotection-ignore-next-line JS002\neval(x);\n', 'x.js'), ['JS001']);
  assert.deepStrictEqual(ids('eval(x);\n// codeprotection-ignore-file\n', 'x.js'), []);
});

test('secrets are left out of the finding, and placeholders are not reported', () => {
  const [f] = scan('password: "hunter2hunter2"\n', { fileName: 'app.yml' });
  assert.strictEqual(f.ruleId, 'GEN001');
  assert.ok(!JSON.stringify(f).includes('hunter2'));
  assert.deepStrictEqual(ids('password: "your-password-1"\n', 'app.yml'), []);
});

test('describe names the problem, the fix and the one-based line of the input', () => {
  const [f] = scan("<?php\n$a = $_GET['a'];\necho $a;\n", { fileName: 'x.php' });
  const text = describe(f);
  assert.ok(text.startsWith('Cross-site scripting (XSS): '));
  assert.match(text, /User input enters at line 2\./);
  assert.match(text, /\nFix: Escape on output/);
});

// ----------------------------------------------------------------- report

test('toMarkdown counts findings, orders them by severity and keeps code fences intact', () => {
  const findings = scan('try { a(); } catch (e) {}\neval(`${x}`);\n', { fileName: 'x.js' });
  findings.find((f) => f.ruleId === 'JS001').snippet = 'a ``` b';
  const md = toMarkdown([{ file: 'src/x.js', findings }, { file: 'ok.js', findings: [] }]);
  assert.match(md, /2 finding\(s\) in 1 file\(s\)\./);
  assert.match(md, /\| high \| 1 \|/);
  assert.ok(md.indexOf('## High') < md.indexOf('## Low'));
  assert.match(md, /### Code injection - src\/x\.js:2/);
  assert.ok(md.includes('````\na ``` b\n````'));
});

test('toMarkdown reports a clean project without a table', () => {
  const md = toMarkdown([{ file: 'ok.js', findings: [] }]);
  assert.match(md, /0 finding\(s\) in 0 file\(s\)\./);
  assert.ok(!md.includes('| Severity |'));
});

test('toSarif is valid JSON with one-based regions and encoded paths', () => {
  const findings = scan('eval(code);\n', { fileName: 'x.js' });
  const sarif = JSON.parse(toSarif([{ file: 'my src\\x.js', findings }]));
  assert.strictEqual(sarif.version, '2.1.0');
  const [run] = sarif.runs;
  assert.strictEqual(run.tool.driver.rules.length, RULES.length);
  assert.strictEqual(run.results.length, 1);
  assert.deepStrictEqual([run.results[0].ruleId, run.results[0].level], ['JS001', 'error']);
  const { artifactLocation, region } = run.results[0].locations[0].physicalLocation;
  assert.strictEqual(artifactLocation.uri, 'my%20src/x.js');
  assert.deepStrictEqual(region, { startLine: 1, startColumn: 1, endLine: 1, endColumn: 11 });
});

test('explainRule shows both examples and handles an unknown id', () => {
  const rule = RULES.find((r) => r.id === 'JS001');
  const text = explainRule('JS001');
  assert.ok(text.includes(rule.bad) && text.includes(rule.good));
  assert.strictEqual(explainRule('NOPE1'), 'Unknown rule NOPE1');
});
