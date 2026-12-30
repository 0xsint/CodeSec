'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTasks, parse, messagesFor, safePath } = require('../tasks');

const F = '```';
const paths = (r) => r.files.map((f) => f.path);

test('files are found however a model names them', () => {
  const want = [{ path: 'src/app.py', code: 'print(1)\n' }];
  for (const head of ['### FILE: src/app.py', '### FILE: `src/app.py`', '**src/app.py**', '`src/app.py`:', '#### src/app.py', '1. src/app.py', 'File: ./src/app.py', '### FILE: src\\app.py']) {
    const r = parse(`Sure!\n\n${head}\n\n${F}python\nprint(1)\n${F}\n\nRun it with python.`);
    assert.deepEqual(r.files, want, head);
    assert.equal(r.text, 'Sure!\n\nRun it with python.', head);
  }
  assert.deepEqual(paths(parse(`### FILE: Dockerfile\n${F}\nFROM x\n${F}\n### FILE: .env.example\n${F}\nA=\n${F}`)), ['Dockerfile', '.env.example']);
  const readme = parse(`### FILE: README.md\n${F}markdown\n# Hi\n${F}bash\nnpm i\n${F}\nend\n${F}\n### FILE: a.js\n${F}js\n1\n${F}`);
  assert.deepEqual(readme.files, [{ path: 'README.md', code: `# Hi\n${F}bash\nnpm i\n${F}\nend\n` }, { path: 'a.js', code: '1\n' }]);
});

test('without a name the code gets one, and commands are not files', () => {
  const say = (lang, code) => `${F}${lang}\n${code}\n${F}`;
  const r = parse(`Here it is:\n${say('python', 'print("hello")')}\nRun:\n${say('bash', 'python main.py --with --many --options --more')}`);
  assert.deepEqual(r.files, [{ path: 'main.py', code: 'print("hello")\n' }]);
  assert.match(r.text, /^Here it is:[^]*Run:\n```bash\npython main/);
  assert.deepEqual(paths(parse(say('python', 'x = 2'), { contents: [{ path: 'game.py', code: 'x = 1' }] })), ['game.py']);
  assert.deepEqual(paths(parse(say('', 'x'), { language: 'Go' })), ['main.go']);
  assert.deepEqual(paths(parse('Only words.')), []);
});

test('unfinished files and paths outside the project are left out', () => {
  const r = parse(`### FILE: a.js\n${F}\n1\n${F}\n### FILE: b.js\n${F}\nhalf of`);
  assert.deepEqual([paths(r), r.cut], [['a.js'], 'b.js']);
  const bad = ['../x.js', '/../x.js', 'C:/x.js', 'a/../../x.js', '.git/config', 'a/.GIT/hooks/x', 'x.js.', 'a:b.js'];
  for (const p of bad) assert.equal(safePath(p), '', p);
  assert.deepEqual(parse(`### FILE: ../x.js\n${F}\n1\n${F}`).refused, ['../x.js']);
  assert.equal(safePath('/src/./a.js'), 'src/a.js');
});

test('what does not fit is not shown, and the question always is', () => {
  const task = { contents: [{ path: 'long.js', code: 'x'.repeat(9000) }, { path: 'a.js', code: 'one' }, { path: 'b.md', code: `${F}\nx\n${F}` }], turns: [{ prompt: 'old', text: 'made' }, { prompt: 'change a.js', mode: 'code' }] };
  const { messages, shown } = messagesFor(task, 6000);
  assert.deepEqual([...shown].sort(), ['a.js', 'b.md']);
  assert.match(messages[1].content, /too long to show[^]*long\.js[^]*Request: change a\.js$/);
  assert.match(messages[1].content, /User: old\nYou: made/);
  assert.ok(messages[1].content.includes(`\`${F}\n${F}\nx`)); // a longer fence around one with a fence
});

const scan = (files) => { const findings = files.filter((f) => /eval/.test(f.code)).map((f) => ({ path: f.path, line: 0, title: 'Eval', advice: 'Do not.' })); return { verdict: findings.length ? 'review' : 'passed', findings, unchecked: [] }; };
function setup(t, ask, more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const make = () => createTasks({ dir, ask, scan, onEvent: (e) => events.push(e.type === 'task' ? e.task.status : e.type === 'text' ? e.text : e.step), ...more });
  return { dir, events, make, tasks: make() };
}
const file = (p, code) => `### FILE: ${p}\n${F}\n${code}\n${F}`;

test('a task makes files, is changed and fixed, and is still there later', async (t) => {
  const asked = [];
  const answers = [`${file('a.js', 'eval(x)')}\nMade it.`, 'It evaluates x.', file('a.js', 'parse(x)')];
  const { tasks, make, events } = setup(t, async (m, { onText, model }) => { asked.push([model, m[1].content]); onText('…'); return { text: answers.shift() }; });
  const { id } = tasks.start({ prompt: 'make a.js\nplease', model: 'm1', mode: 'code', language: 'JavaScript' });
  assert.equal(tasks.get(id).status, 'queued');
  assert.throws(() => tasks.message(id, { prompt: 'x' }), /still working/);
  await tasks.settled();
  let now = make().get(id); // as another window or the next start reads it
  assert.deepEqual([now.status, now.title, now.contents, now.turns[0].text, now.turns[0].gate.verdict], ['done', 'make a.js', [{ path: 'a.js', code: 'eval(x)\n' }], 'Made it.', 'review']);
  assert.deepEqual(events, ['running', 'the model is starting…', 'writing…', '…', 'done']);
  tasks.message(id, { prompt: 'what does it do?', mode: 'ask', model: 'm2' });
  await tasks.settled();
  assert.deepEqual([tasks.get(id).contents.length, tasks.get(id).turns[1].text], [1, 'It evaluates x.']);
  tasks.fix(id);
  await tasks.settled();
  now = tasks.get(id);
  assert.deepEqual([now.contents[0].code, now.turns[2].gate.verdict], ['parse(x)\n', 'passed']);
  assert.match(asked[2][1], /a\.js, line 1: Eval\. Do not\./);
  assert.deepEqual(asked.map((a) => a[0]), ['m1', 'm2', 'm2']);
  assert.throws(() => tasks.fix(id), /Nothing was found/);
  assert.deepEqual(tasks.list().map((x) => [x.id, x.status, x.contents]), [[id, 'done', undefined]]);
  tasks.remove(id);
  assert.deepEqual(make().list(), []);
  assert.throws(() => tasks.get(id), /not exist/);
});

test('one works at a time; waiting and working ones can be stopped and deleted', async (t) => {
  let at = 0; let most = 0;
  const { tasks, dir } = setup(t, (m, { signal }) => new Promise((resolve, reject) => { most = Math.max(most, ++at); const end = (f) => () => { at--; f(); }; const timer = setTimeout(end(() => resolve({ text: file('x.js', '1') })), 60); signal.addEventListener('abort', () => { clearTimeout(timer); end(() => reject(new Error('aborted')))(); }); }));
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((prompt) => tasks.start({ prompt, model: 'm' }).id);
  tasks.stop(b);
  await new Promise((r) => setTimeout(r, 20));
  tasks.stop(a);
  tasks.remove(c);
  await tasks.settled();
  assert.deepEqual([a, b, d].map((k) => tasks.get(k).status), ['stopped', 'stopped', 'done']);
  assert.equal(most, 1);
  assert.equal(fs.existsSync(path.join(dir, `${c}.json`)), false);
});

test('problems are told in the task, and a file the model did not see is kept', async (t) => {
  let answer = () => { throw new Error('Ollama is not running'); };
  const { tasks, dir } = setup(t, async () => answer(), { room: () => 3000 });
  const { id } = tasks.start({ prompt: 'x', model: 'm' });
  await tasks.settled();
  assert.equal(tasks.get(id).status, 'failed');
  assert.match(tasks.get(id).turns[0].text, /Ollama is not running/);
  const go = async (f) => { answer = f; tasks.message(id, { prompt: 'again' }); await tasks.settled(); return tasks.get(id); };
  await go(() => ({ text: file('big.js', 'y'.repeat(5000)) }));
  const now = await go(() => ({ text: file('big.js', 'short') }));
  assert.equal(now.contents[0].code.length, 5001);
  assert.match(now.turns.at(-1).text, /big\.js stayed as it was/);
  const cut = await go(() => ({ text: `### FILE: c.js\n${F}\nhalf`, cut: true }));
  assert.deepEqual([cut.status, cut.contents.length], ['failed', 1]);
  assert.throws(() => tasks.start({ prompt: ' ', model: 'm' }), /Say what/);
  assert.throws(() => tasks.start({ prompt: 'x', model: '' }), /Choose a model/);
  for (const key of ['../x', '', undefined, 'zz']) assert.throws(() => tasks.get(key), /valid/);
  // CodeSec was closed at work, and a file is damaged.
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...cut, status: 'running', pid: 2 ** 30 }));
  fs.writeFileSync(path.join(dir, '0123456789abcdef.json'), '{"cut');
  assert.deepEqual(tasks.list().map((x) => x.status), ['stopped']);
});

test('the installed app has it', () => { assert.ok(require('../package.json').build.files.includes('tasks.js')); });
