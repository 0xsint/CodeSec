'use strict';
// Checks that what the models are told, and what is made of their answers, is the same in C# as in JavaScript.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/ai-parity.js [seed]
process.env.CODESEC_TRAINING = require('path').join(__dirname, 'none'); // not the user's own
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ai = require('../engine/ai');
const codegen = require('../engine/codegen');
const training = require('../engine/training');
const agent = require('../engine/agent');
const knowledge = require('../engine/knowledge');
const model = require('../model');
const web = require('../web');
const ghost = require('../ghost');
const { related } = require('../ghost-context');
const { detectCommand } = require('../detect');
const { RULES } = require('../engine/rules');
const root = path.join(__dirname, '..');

let seed = Number(process.argv[2]) || 1;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const pick = (list) => list[rnd(list.length)];
const damage = (s) => { const at = rnd(s.length); return pick([() => s.slice(0, at) + s.slice(at + 1 + rnd(4)), () => s.slice(0, at) + pick(['"', '`', '```', '{', '}', '\n', ',', ' ', '\\', '(', ')', '//', '\t']) + s.slice(at), () => s.slice(0, at), () => s.slice(at)])(); };
const files = [];
(function walk(dir, depth) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) { if (depth && !/^(\.git|bin|obj|dist.*|vscode-.*|node_modules|csharp)$/.test(e.name)) walk(f, depth - 1); } else if (/\.(js|py)$/.test(e.name) && fs.statSync(f).size < 200000) files.push(f); } })(root, 3);
const samples = [];
for (const f of fs.readdirSync(path.join(root, 'test'))) for (const m of fs.readFileSync(path.join(root, 'test', f), 'utf8').matchAll(/'(?:\\.|[^'\\\n])*'|`(?:\\[^]|[^`\\$])*`/g)) { try { const s = eval(m[0]); if (s.length > 3) samples.push(s); } catch { /* not a text of its own */ } }

const cases = [];
const add = (name, want, ...args) => cases.push([[name, ...args], want]);
const prompts = ['write a function that reverses a linked list', 'Flask login with sqlite', 'parse csv in go', '', 'the a an', 'binary search tree insert delete', 'REST api express postgres', 'Größe der Datei lesen', ...samples.filter((s) => s.length < 200).slice(0, 150)];
for (const p of prompts) for (const lang of ['', 'python', 'javascript', 'Go', 'cobol']) {
  const code = 'x```'.repeat(rnd(1500));
  add('generateMessages', codegen.buildGenerateMessages({ prompt: p, lang, fileName: 'a/b.py', currentCode: code, training: lang && 'mine', allowActions: !lang }), p, lang, 'a/b.py', code, lang && 'mine', !lang);
  add('scaffoldMessages', codegen.buildScaffoldMessages({ prompt: p, lang, training: '' }), p, lang, '');
}
for (let i = 0; i < 60; i++) {
  const about = { fileName: pick([null, 'C:/a.js']), language: 'js', findings: pick(['', '- line 1']), code: pick(['', 'a```b', 'z'.repeat(9000)]), project: pick(['', 'P']), knowledge: pick(['', 'K']), training: pick(['', 'T']), actions: !!rnd(2), maxCode: pick([0, 7000]), turns: pick([2, 16]) };
  const history = Array.from({ length: rnd(20) }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', content: `m${n}` }));
  add('chatMessages', ai.buildChatMessages({ ...about, findingsList: about.findings, maxCodeChars: about.maxCode, historyTurns: about.turns, allowActions: about.actions }, history, 'q'), about, history, 'q');
}
const answers = ['Sure.\n```js\nlet a = 1;\n```\n## Notes\n- x\n```action\n{"type": "run_command", "command": "npm test", "shell": "cmd"}\n```', '### FILE: ./src/a.py\n```python\nprint(1)\n\n```\n### FILE: /b/c.txt\n```\nhi\n```\n## Notes\n- run it', '```action\n{"type":"move_path","from":"a/b","to":"../c"}\n```', '```action\n{"type":"delete_path","path":"x"}\n```', '<tool_call>\n{"name": "web_search", "arguments": {"query": "a } b"}}\n</tool_call>', '{"name":"read_page","arguments":{"url":"https://example.com/a?b=c#d"}}'];
const strip = (t) => t.replace(/```[\s\S]*?```/, '').replace(/```action\s*\n[\s\S]*?```/, '').trim();
for (const s of [...answers, ...samples, ...Array.from({ length: 900 }, () => damage(pick(answers)))]) {
  add('extractCode', { ...codegen.extractCode(s), notes: strip(s) }, s);
  add('extractFiles', codegen.extractFiles(s), s);
  const a = agent.extractAction(s);
  add('action', a && { act: a, text: agent.describeAction(a, root).replace(/undefined/g, '') }, s, root);
  add('call', web.extractCall(s), s);
}
const urls = ['https://example.com', 'https://example.com/a b', 'http://localhost:3000', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://a.internal./', 'https://u:p@example.com/', 'https://EXAMPLE.com:443/a%20b?x=1&y=ü#z', 'ftp://example.com', 'https://example.com./', 'https://a.b.home', 'see (https://example.com/doc). And https://x.org/a_(b)!', 'https://example.com/a/../b', 'nothing', 'http://1.2.3/', 'https://example.com/?q="a"'];
for (const u of [...urls, ...samples]) { add('publicUrl', web.publicUrl(u), u); add('urls', web.urlsIn(u), u); }

const data = { 'a.jsonl': '{"prompt": "How do we query?", "response": "Use db.safe", "language": "js"}\n\n{"instruction":"i","input":"in","output":"o"}\n{"messages":[{"role":"user","content":" u "},{"role":"assistant","content":"a"}]}\n{"text":"plain"}\n"note"\n5\n', 'b.csv': 'Prompt,response,language\n"a ""q"" b","x,\ny",py\n,,\nshort\n', 'c.md': 'one\n\n two\r\n \r\nthree\n', 'd.json': '{"rows":[{"row":{"question":"q","answer":"a"}},{"question":"r","answer":"b","lang":"C++"}]}', 'e.json': '[{"problem":"p","code":"c"},null,3,"s"]' };
const entries = (name, text) => { try { return training.parse(name, text).map(training.toEntry).filter(Boolean); } catch { return 'unreadable'; } };
for (const [name, text] of Object.entries(data)) for (let i = 0; i < 150; i++) { const t = i ? damage(text) : text; add('entries', entries(name, t), name, t); }
const notes = samples.join('\n\n').slice(0, 60000);
training.setStoredText(notes);
for (const p of prompts) add('relevant', training.relevant(p, 'js'), notes, p, 'js');

for (const f of ['engine/Modelfile', 'vix.Modelfile']) { const t = fs.readFileSync(path.join(root, f), 'utf8'); add('recipe', model.parseModelfile(t), t); }
add('knowledge', knowledge.knowledgeFor([...RULES.map((r) => r.id), 'X', RULES[0].id]) + knowledge.techniques(), [...RULES.map((r) => r.id), 'X', RULES[0].id]);

for (let i = 0; i < 2500; i++) {
  const f = pick(files);
  const s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
  const at = rnd(s.length);
  const [before, after] = [s.slice(0, at), pick([s.slice(at), s.slice(s.indexOf('\n', at)), '', '\n'])];
  let text = pick([s.slice(at, at + 40 + rnd(500)), damage(s.slice(at, at + 400) || 'x'), pick(samples)]);
  if (rnd(3) === 0) text = `\n${text}`;
  const place = { before, after, space: ghost.around(before, after).space };
  add('ghostClean', { at: ghost.around(before, after), text: ghost.clean(text, place), finished: ghost.finished(text, place) }, text, before, after);
  if (i % 10 === 0) {
    const [name, provider, slow] = [pick(['vix:latest', 'codeprotection:latest', 'codellama:7b', 'llama3']), pick(['ollama', 'openai']), !!rnd(2)];
    add('ghostRequest', ghost.requestFor({ provider, endpoint: '', model: name }, { ...ghost.around(before, after, slow), file: pick(['', 'a.js']), files: [{ path: 'x.js', text: 'function a()' }] }, 160).body, provider === 'openai', name, before, after, slow, 'a.js');
    const c = cases.at(-1); if (typeof c[1].prompt === 'string' && !c[1].prompt.includes('<|file_sep|>a.js')) c[0][6] = '';
  }
  if (i % 12 === 0) { const rel = path.relative(root, f).split(path.sep).join('/'); const recent = [0, 1, 2, 3].map(() => path.relative(root, pick(files)).split(path.sep).join('/')); add('related', related(root, rel, { before, after, recent }), root, rel, before, after, recent); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-parity-'));
const kinds = [{ 'package.json': '{"scripts":{"test":"x","build":"y"}}' }, { 'package.json': '{bad', 'go.mod': '' }, { 'package.json': '{}', Makefile: '' }, { 'Cargo.toml': '' }, { 'setup.py': '' }, { 'a.slnx': '' }, { 'pom.xml': '' }, { 'gradlew.bat': '', gradlew: '' }, { 'tsconfig.json': '' }, {}];
kinds.forEach((k, i) => { const d = path.join(tmp, String(i)); fs.mkdirSync(d); for (const [n, t] of Object.entries(k)) fs.writeFileSync(path.join(d, n), t); add('detect', { build: detectCommand(d, 'build'), test: detectCommand(d, 'test') }, d); });

const input = path.join(tmp, 'in.txt');
fs.writeFileSync(input, cases.map(([c]) => JSON.stringify(c)).join('\n') + '\n');
const exe = path.join(__dirname, 'CodeSec.Tests/bin/Release/net11.0', process.platform === 'win32' ? 'codesec-tests.exe' : 'codesec-tests');
const out = cp.spawnSync(exe, ['functions'], { input: fs.readFileSync(input), maxBuffer: 1 << 30 });
fs.rmSync(tmp, { recursive: true });
const got = out.stdout.toString('utf8').split('\n');
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => [k, sorted(v[k])])) : v);
const count = {};
let shown = 0;
cases.forEach(([c, want], i) => {
  const n = count[c[0]] || (count[c[0]] = [0, 0]);
  n[1]++;
  let g; try { g = JSON.parse(got[i]); } catch { g = `? ${got[i]}`; }
  const [a, b] = [JSON.stringify(sorted(want)), JSON.stringify(sorted(g))];
  if (a === b) return;
  n[0]++;
  shown++;
  if (n[0] <= (Number(process.argv[3]) || 3)) { let k = 0; while (a[k] === b[k]) k++; console.log(`${c[0]}: ${JSON.stringify(c.slice(1)).slice(0, 160)}\n   js ${a.slice(Math.max(0, k - 60), k + 160)}\n   c# ${b.slice(Math.max(0, k - 60), k + 160)}`); }
});
for (const [k, [bad, all]] of Object.entries(count)) console.log(`${k}: ${bad ? `${bad} of ${all} different` : `${all} the same`}`);
if (out.stderr.length) console.log(out.stderr.toString().slice(0, 1500));
process.exitCode = shown ? 1 : 0;
