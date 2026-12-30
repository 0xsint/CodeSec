'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { which, createChecker, parseOutput, groupByFile } = require('../lint-tools');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-lint-'));
  for (const [name, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), body); }
  return root;
}
const names = ['src/a.c', 'src/main.rs', 'Program.cs', 'src/a.ts', 'main.go', 'A.java', 'a.py', 'a.php', 'main.lua', 'player.gd', 'a.kt', 'a.js', 'a.rb', 'run.sh', 'lib/main.dart'];
const root = project(Object.fromEntries(names.map((n) => [n, ''])));
const parse = (text, opts) => parseOutput(text, { root, ...opts }).map((p) => `${p.file}:${p.line + 1}:${p.col + 1} ${p.severity} ${p.code ? `${p.code} ` : ''}${p.message}`);

test('reads the messages of many compilers', () => {
  const full = (n) => path.join(root, n);
  const cases = [
    ['src/a.c:3:5: error: expected \';\' before \'}\' token\nsrc/a.c:9:1: note: x\nsrc/a.c:4:2: warning: unused [-Wunused]', ["src/a.c:3:5 error expected ';' before '}' token", 'src/a.c:4:2 warning unused [-Wunused]']],
    [`${full('src/a.c')}(12): fatal error C1083: Cannot open include file`, ['src/a.c:12:1 error C1083 Cannot open include file']],
    [`\x1b[31merror[E0308]\x1b[0m: mismatched types\n --> ${path.join('src', 'main.rs')}:4:9\n  |`, ['src/main.rs:4:9 error E0308 mismatched types']],
    [`${full('Program.cs')}(5,10): error CS1002: ; expected [${full('x.csproj')}]\n  ${full('Program.cs')}(5,10): error CS1002: ; expected [${full('x.csproj')}]`, ['Program.cs:5:10 error CS1002 ; expected']],
    ['src/a.ts(1,7): error TS2322: Type A', ['src/a.ts:1:7 error TS2322 Type A']],
    ['src/a.ts:1:7 - error TS2322: Type A', ['src/a.ts:1:7 error TS2322 Type A']],
    ['# x\n./main.go:7:2: undefined: foo', ['main.go:7:2 error undefined: foo']],
    ['A.java:3: error: \';\' expected\n    int a\n         ^\n1 error', ["A.java:3:1 error ';' expected"]],
    [`Traceback (most recent call last):\n  File "${full('a.py')}", line 2, in <module>\n    json.loads("")\n  File "C:\\Python\\json.py", line 9, in loads\nValueError: bad`, ['a.py:2:1 error ValueError: bad']],
    ['PHP Parse error:  syntax error, unexpected "}" in a.php on line 4\nParse error: syntax error, unexpected "}" in a.php on line 4', ['a.php:4:1 error syntax error, unexpected "}"']],
    ["luac: main.lua:3: '=' expected near 'x'", ["main.lua:3:1 error '=' expected near 'x'"]],
    ['Error: main.lua:8: attempt to index nil', ['main.lua:8:1 error attempt to index nil']],
    ['SCRIPT ERROR: Parse Error: Expected ":" after "if"\n          at: GDScript::reload (res://player.gd:12)', ['player.gd:12:1 error Parse Error: Expected ":" after "if"']],
    [`e: file:///${full('a.kt').replace(/\\/g, '/')}:2:3 Unresolved reference`, ['a.kt:2:3 error Unresolved reference']],
    [`${full('a.js')}:3\nfoo(\n    ^\n\nSyntaxError: missing )\n    at x (node:internal:1:2)`, ['a.js:3:1 error SyntaxError: missing )']],
    ['a.rb:3: syntax error, unexpected end', ['a.rb:3:1 error syntax error, unexpected end']],
    ["run.sh: line 3: syntax error near `fi'\nrun.sh: line 3: `fi'", ["run.sh:3:1 error syntax error near `fi'"]],
    ["lib/main.dart:3:5: Error: Expected ';' after this.", ["lib/main.dart:3:5 error Expected ';' after this."]],
    ['Compiling...\nDone in 3.2s at 10:20:30\nhttp://localhost:3000: ready', []],
  ];
  for (const [text, expected] of cases) assert.deepStrictEqual(parse(text), expected);
});

test('paths are resolved from the folder the program ran in; those outside the project are marked', () => {
  assert.deepStrictEqual(parse('a.c:1:1: error: x', { cwd: path.join(root, 'src') }), ['src/a.c:1:1 error x']);
  const [group] = groupByFile(parseOutput('/usr/include/x.h:1:1: error: x\n', { root }));
  assert.ok(group.outside);
});

test('real compilers on this machine check files without running them', async (t) => {
  const dir = project({
    'bad.py': 'import os\nx = (1\n', 'good.py': 'open("ran.txt", "w").write("x")\n', 'bad.sh': 'if true; then\n  echo\n', 'good.sh': 'echo hi > ran.txt\n',
    'bad.ps1': 'if ($true) {\n', 'good.ps1': 'Set-Content ran.txt x\n', 'b \u00e9.py': 'def f(:\n',
  });
  const check = createChecker();
  const files = fs.readdirSync(dir);
  const results = new Map((await check(dir, files)).map((r) => [r.file, r.problems]));
  for (const [bin, ext] of [['python', 'py'], ['bash', 'sh'], ['powershell', 'ps1']]) {
    if (!which(bin) || !results.has(`good.${ext}`)) { t.diagnostic(`${bin} is not usable here`); continue; }
    assert.deepStrictEqual(results.get(`good.${ext}`), []);
    assert.ok(results.get(`bad.${ext}`).some((p) => p.severity === 'error'), `${bin}: ${JSON.stringify(results.get(`bad.${ext}`))}`);
  }
  if (results.has('good.py')) assert.strictEqual(results.get('b \u00e9.py')[0].line, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'ran.txt')), 'nothing was executed');
  const start = Date.now();
  assert.strictEqual((await check(dir, files)).length, results.size); // from memory this time
  assert.ok(Date.now() - start < 200);
});

test('a program planted in the project is never used', () => {
  const dir = project({ 'python.exe': '' });
  const back = process.cwd();
  process.chdir(dir);
  try { assert.strictEqual(which('python', { PATH: `.${path.delimiter}` }), null); } finally { process.chdir(back); }
});
