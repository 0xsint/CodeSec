'use strict';
// Checks that the C# version does the same as the JavaScript one, on this project's own files and changes to them.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/parity.js [seed]
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const tools = require('../vix-tools');
const { parse, messagesFor } = require('../vix');
const context = require('../vix-context');
const { undefinedInJs } = require('../vix-check');
const { renderMarkdown } = require('../engine/chat-view');

let seed = Number(process.argv[2]) || 1;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const pick = (list) => list[rnd(list.length)];
const js = {
  replaceOnce: tools.replaceOnce, nearest: tools.nearest, functionAt: tools.functionAt, partOf: tools.partOf, changed: tools.changed, realLines: tools.realLines, nameFits: tools.nameFits,
  parse, describe: context.describe, project: context.project, undefinedInJs, html: renderMarkdown, messagesFor: (system, talk) => messagesFor(system, talk),
};
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const files = fs.readdirSync(root).filter((f) => /\.(js|md)$/.test(f)).concat(fs.readdirSync(path.join(root, 'engine')).filter((f) => /\.js$/.test(f)).map((f) => `engine/${f}`), 'csharp/CodeSec.Core/Project/Git.cs');
const texts = files.map(read).filter((t) => t.length < 60000);
const python = 'import os\n\nclass Store:\n    def __init__(self, path):\n        self.path = path\n\n    def load(self):\n        with open(self.path) as f:\n            return f.read()\n\n    async def get(self, key, more=None):\n        x = self.data[key]\n        return x\n';
texts.push(python, python, python);
const cases = [];
for (let i = 0; i < 700; i++) {
  const text = pick(texts);
  const lines = text.split('\n');
  const at = rnd(lines.length);
  const some = lines.slice(at, at + 1 + rnd(4));
  const old = pick([some.join('\n'), some.map((l) => l.trim()).join('\n'), some[0].slice(rnd(6)), `${some.join('\n')}\n`]);
  const f = tools.functionAt(text, at + 1);
  const next = pick([old.replace(/\w+/, 'changed'), `${old}\n  added();`, lines.slice(at, at + 9).join('\n').replace(/(\w+)$/m, '$1 // new'), f ? f.replace(/return/, 'return 1 +') : 'x', f ? f.split('\n').map((l) => l.trim()).join('\n') : '', '']);
  cases.push(['replaceOnce', text, old, next], ['functionAt', text, at + 1], ['nearest', text, old.replace(/[aeiou]/, 'e')], ['changed', text, text.replace(old, () => next)], ['partOf', text, f ? `// part\n${f.replace(/return/, 'return 1 +')}\n` : next]);
  if (i % 7 === 0) cases.push(['describe', 'a.js', text, pick(['how does the scan read a file', 'fix line 40', 'Where is replaceFile defined?', 'zzz']), 1500 + rnd(8000)], ['html', text]);
}
for (const f of files.filter((x) => /\.js$/.test(x))) cases.push(['undefinedInJs', read(f)], ['undefinedInJs', read(f).replace(/^const .*require.*$/m, '')], ['undefinedInJs', read(f).slice(0, 3000)]);
for (const s of ['class A { #x = 1; y() { return this.#x + z; } }', 'const { a, b: [c = d] } = e; a(c);', 'import x, { y as w } from "q"; export { x }; label: for (;;) break label;', 'const C = () => <Foo a={b}>{c}<d.e /></Foo>;', 'typeof q; ({ m, n: 1 }); a => arguments;', 'await 1; import.meta.url']) cases.push(['undefinedInJs', s]);
for (const s of ['a\\nb', '"a\\nb"\\nc', "x = 'it\\'s'\\ny", 'plain', '`a\\n`']) cases.push(['realLines', s]);
for (const n of ['src/a.test.js', 'README.md', 'src/deep/x.py']) for (const p of ['*.js', '*.test.js', 'src/*', 'src/**/*.py', 'read', './src/*.js', '*']) cases.push(['nameFits', n, p]);
const call = '<tool name="write_file">\n<arg name="path"> a.py </arg>\n<arg name="content">x = "</arg>"\ny\n</arg>\n</tool>';
for (const s of [call, call.replace('</arg>\n</tool>', ''), `Sure.\n\`\`\`xml\n${call}\n\`\`\``, call.replace('x =', '```python\nx =').replace('y\n', 'y\n```\n'), '<tool nme="x">', 'no call', '<tool name="list_files">\n', '<tool name="edit_file">\n<arg name="path">a</arg>\n<arg name="old_text">\nb\n<arg name="new_text">c</arg>']) cases.push(['parse', s]);
for (const q of ['where are secrets kept', 'terminals.js', 'what does this do']) cases.push(['project', path.join(root, 'engine'), q, 4000]);
const talk = Array.from({ length: 30 }, (_x, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `${i} ${'x'.repeat(rnd(1500))}`, shown: i % 6 ? undefined : `code ${i}`, result: i % 4 === 2 }));
for (let n = 1; n <= 30; n++) cases.push(['messagesFor', 'be nice', talk.slice(0, n)]);

(async () => {
  const exe = path.join(__dirname, 'CodeSec.Tests', 'bin', 'Release', 'net11.0', process.platform === 'win32' ? 'codesec-tests.exe' : 'codesec-tests');
  const run = cp.spawnSync(exe, [], { input: cases.map((c) => JSON.stringify(c)).join('\n'), encoding: 'utf8', maxBuffer: 1e9 });
  const out = run.stdout.split('\n').filter(Boolean);
  if (out.length !== cases.length) { console.log(`${out.length} answers for ${cases.length} cases\n${run.stderr.slice(0, 1500)}`); process.exit(1); }
  // Properties may come in another order, and what is not there may be null.
  const same = (v) => (Array.isArray(v) ? v.map(same) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined && v[k] !== null).map((k) => [k, same(v[k])])) : v === undefined ? null : v);
  const count = {};
  let shown = 0;
  for (const [i, [name, ...args]] of cases.entries()) {
    let want;
    try { want = await js[name](...args); } catch (err) { want = { error: err.message }; }
    const [a, b] = [JSON.stringify(same(want)), JSON.stringify(same(JSON.parse(out[i])))];
    const c = count[name] ||= { cases: 0, different: 0 };
    c.cases++;
    if (a === b) continue;
    c.different++;
    if (shown++ > 6) continue;
    let at = 0;
    while (a[at] === b[at]) at++;
    console.log(`${name}(${JSON.stringify(args.slice(name === 'replaceOnce' ? 1 : 0)).slice(0, 300)})\n  js: ${a.slice(Math.max(0, at - 40), at + 160)}\n  c#: ${b.slice(Math.max(0, at - 40), at + 160)}`);
  }
  console.table(count);
  process.exit(Object.values(count).some((c) => c.different) ? 1 : 0);
})();
