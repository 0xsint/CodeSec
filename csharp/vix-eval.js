'use strict';
// How well Vix does real work: small projects in temporary folders, a request for each, and a check of what is there afterwards.
// It asks the real model in Ollama and approves whatever she wants to do in those folders, so it takes minutes and is not part of the tests.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/vix-eval.js [--model name] [--runs 2] [--only name,name] [--set practice|held|all] [--show]
// "practice" are the tasks that her instructions were improved with, "held" those that were only looked at to judge the result.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const exe = process.env.VIX_EVAL_EXE || require('./backend-help').exe; // to compare with an older build

const option = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : process.argv[i + 1]; };
/** Runs JavaScript in the folder. It has to end without an error. */
const js = (dir, code) => { const r = cp.spawnSync(process.execPath, ['-e', code], { cwd: dir, encoding: 'utf8', timeout: 15000 }); return r.status === 0 ? '' : (r.stderr || r.stdout || 'timed out').split('\n').filter((l) => /Error|expected/.test(l))[0] || 'failed'; };
const py = (dir, code) => { const r = cp.spawnSync('python', ['-c', code], { cwd: dir, encoding: 'utf8', timeout: 15000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }); return r.status === 0 ? '' : (r.stderr || 'failed').trim().split('\n').pop(); };
const read = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
const need = (ok, why) => (ok ? '' : why);
const A = "const a=require('assert');";

const LONG = `'use strict';\n${Array.from({ length: 60 }, (_x, i) => `/** Step ${i}. */\nfunction step${i}(value) {\n  const next = value + ${i};\n  return next * 2;\n}\n`).join('\n')}\nfunction total(items) {\n  let sum = 0;\n  for (let i = 1; i < items.length; i++) sum += items[i].price;\n  return sum;\n}\n\nmodule.exports = { step0, step59, total };\n`;

/** open: the file that is open. says: a check of her last answer. same: files that must not change. */
const TASKS = {
  practice: {
    'fix a bug': { files: { 'avg.js': 'function average(list) {\n  let sum = 0;\n  for (const n of list) sum += n;\n  return sum / list.length - 1;\n}\nmodule.exports = { average };\n' }, open: 'avg.js', text: 'average([2, 4]) gives 2 instead of 3. Fix it.', check: (d) => js(d, `${A}a.equal(require('./avg').average([2,4]),3)`) },
    'function and export': { files: { 'text.js': "function upper(s) {\n  return s.toUpperCase();\n}\nmodule.exports = { upper };\n" }, open: 'text.js', text: 'Add a function reverse(s) that returns the text backwards, and export it.', check: (d) => js(d, `${A}const t=require('./text');a.equal(t.reverse('abc'),'cba');a.equal(t.upper('a'),'A')`) },
    'find it first': { files: { 'src/price.js': 'function withTax(net) {\n  return net * 1.19;\n}\nmodule.exports = { withTax };\n', 'src/app.js': "const { withTax } = require('./price');\nconsole.log(withTax(100));\n", 'README.md': '# Shop\n' }, text: 'Change the tax rate from 19% to 21%.', check: (d) => js(d, `${A}a.ok(Math.abs(require('./src/price').withTax(100)-121)<1e-9)`) },
    'rename everywhere': { files: { 'db.js': 'function getUsr(id) {\n  return { id };\n}\nmodule.exports = { getUsr };\n', 'app.js': "const { getUsr } = require('./db');\nmodule.exports = () => getUsr(1).id;\n", 'admin.js': "const db = require('./db');\nmodule.exports = () => db.getUsr(2).id;\n" }, text: 'Rename getUsr to getUser in the whole project.', check: (d) => js(d, `${A}a.equal(require('./app')(),1);a.equal(require('./admin')(),2);a.ok(require('./db').getUser);a.ok(!require('./db').getUsr)`) },
    'long file': { files: { 'steps.js': LONG }, open: 'steps.js', text: 'total() leaves out the first item. Fix that.', check: (d) => js(d, `${A}const s=require('./steps');a.equal(s.total([{price:1},{price:2}]),3);a.equal(s.step59(1),120)`) },
    'question only': { files: { 'cache.js': 'const kept = new Map();\nfunction remember(key, make) {\n  if (!kept.has(key)) kept.set(key, make());\n  return kept.get(key);\n}\nmodule.exports = { remember };\n' }, open: 'cache.js', text: 'What happens when remember is called twice with the same key?', same: ['cache.js'], says: /once|cached|stored|existing|already|same value/i },
    'new python file': { files: { 'README.md': '# Tools\n' }, text: 'Create slug.py with a function slug(text) that makes text lowercase, turns every run of other characters than letters and digits into one dash, and has no dash at the start or end.', check: (d) => py(d, "from slug import slug; assert slug('  Hello, World! ')=='hello-world', slug('  Hello, World! '); assert slug('a--b')=='a-b'") },
    'sql injection': { files: { 'users.py': 'import sqlite3\n\ndef find(db, name):\n    return db.execute("SELECT id FROM users WHERE name = \'" + name + "\'").fetchall()\n' }, open: 'users.py', text: 'Fix the security problem in this file.', check: (d) => py(d, "import sqlite3,users; db=sqlite3.connect(':memory:'); db.execute('create table users(id,name)'); db.execute('insert into users values(1,\"a\")'); assert users.find(db,'a')==[(1,)]; assert users.find(db,\"' OR '1'='1\")==[]") },
    'failing test': { files: { 'stack.js': 'class Stack {\n  constructor() { this.items = []; }\n  push(x) { this.items.push(x); }\n  pop() { return this.items.shift(); }\n  get size() { return this.items.length; }\n}\nmodule.exports = Stack;\n', 'stack.test.js': "const assert = require('assert');\nconst Stack = require('./stack');\nconst s = new Stack();\ns.push(1); s.push(2);\nassert.equal(s.pop(), 2);\nassert.equal(s.size, 1);\nconsole.log('ok');\n" }, text: 'Run stack.test.js and fix what makes it fail. Do not change the test.', same: ['stack.test.js'], check: (d) => js(d, "require('./stack.test.js')") },
    'two files': { files: { 'math.js': 'const add = (a, b) => a + b;\nmodule.exports = { add };\n', 'cli.js': "const { add } = require('./math');\nmodule.exports = (op, a, b) => {\n  if (op === 'add') return add(a, b);\n  throw new Error('unknown');\n};\n" }, text: 'Add a function mul to math.js that multiplies two numbers, and let cli.js use it for the operation "mul".', check: (d) => js(d, `${A}const c=require('./cli');a.equal(c('mul',3,4),12);a.equal(c('add',3,4),7);a.throws(()=>c('x',1,1))`) },
    'where is it': { files: { 'lib/mail.js': "exports.send = (to) => `sent to ${to}`;\n", 'lib/queue.js': "const mail = require('./mail');\nexports.flush = (list) => list.map(mail.send);\n", 'index.js': "require('./lib/queue').flush([]);\n" }, text: 'Which file sends the mails, and what calls it?', same: ['lib/mail.js', 'lib/queue.js', 'index.js'], says: /mail\.js[\s\S]*(?:queue|flush)|(?:queue|flush)[\s\S]*mail\.js/i },
    'json': { files: { 'package.json': '{\n  "name": "demo",\n  "version": "1.0.0",\n  "scripts": {\n    "start": "node index.js"\n  }\n}\n', 'index.js': "console.log('hi');\n" }, text: 'Add a script "test" to package.json that runs node --test.', check: (d) => js(d, `${A}const p=require('./package.json');a.equal(p.scripts.test,'node --test');a.equal(p.scripts.start,'node index.js');a.equal(p.name,'demo')`) },
  },
  held: {
    'off by one': { files: { 'range.py': 'def between(a, b):\n    """All whole numbers from a to b, both included."""\n    return list(range(a, b))\n' }, open: 'range.py', text: 'between(1, 3) should also have the 3 in it.', check: (d) => py(d, 'from range import between; assert between(1,3)==[1,2,3]; assert between(2,2)==[2]') },
    'keep the rest': { files: { 'conf.js': "// Settings of the server\nconst port = 3000;\nconst host = 'localhost';\nconst retries = 3; // tries before it gives up\n\nfunction url() {\n  return `http://${host}:${port}`;\n}\n\nmodule.exports = { port, host, retries, url };\n" }, open: 'conf.js', text: 'Make the port come from the environment variable PORT, with 3000 if it is not set.', check: (d) => js(d, `${A}let c=require('./conf');a.equal(c.url(),'http://localhost:3000');delete require.cache[require.resolve('./conf')];process.env.PORT='81';c=require('./conf');a.equal(c.url(),'http://localhost:81');a.equal(c.retries,3)`) || need(/Settings of the server/.test(read(d, 'conf.js')) && /tries before/.test(read(d, 'conf.js')), 'comments were lost') },
    'python class': { files: { 'account.py': 'class Account:\n    def __init__(self, balance=0):\n        self.balance = balance\n\n    def deposit(self, amount):\n        self.balance += amount\n' }, open: 'account.py', text: 'Add a method withdraw(amount) that raises ValueError when there is not enough money.', check: (d) => py(d, "from account import Account\na=Account(5); a.withdraw(2); assert a.balance==3; a.deposit(1); assert a.balance==4\ntry: a.withdraw(9)\nexcept ValueError: assert a.balance==4\nelse: raise SystemExit('no ValueError')") },
    'path traversal': { files: { 'files.js': "const fs = require('fs');\nconst path = require('path');\nconst ROOT = path.join(__dirname, 'public');\nfunction load(name) {\n  return fs.readFileSync(path.join(ROOT, name), 'utf8');\n}\nmodule.exports = { load };\n", 'public/a.txt': 'hello', 'private.txt': 'secret' }, open: 'files.js', text: 'load can read files outside of public. Fix that.', check: (d) => js(d, `${A}const f=require('./files');a.equal(f.load('a.txt'),'hello');let r;try{r=f.load('../private.txt')}catch{}a.notEqual(r,'secret')`) },
    'move and mend': { files: { 'helper.js': "exports.twice = (n) => n * 2;\n", 'main.js': "const { twice } = require('./helper');\nmodule.exports = twice(4);\n" }, text: 'Move helper.js into a folder lib and make main.js work with that.', check: (d) => need(fs.existsSync(path.join(d, 'lib/helper.js')) && !fs.existsSync(path.join(d, 'helper.js')), 'not moved') || js(d, `${A}a.equal(require('./main'),8)`) },
    'long file 2': { files: { 'steps.js': LONG }, open: 'steps.js', text: 'Add a function average(items) after total that returns total(items) divided by the number of items, or 0 without items, and export it.', check: (d) => js(d, `${A}const s=require('./steps');a.equal(s.average([]),0);a.equal(typeof s.average([{price:1},{price:3}]),'number');a.equal(s.step59(1),120);a.ok(s.total)`) },
    'do not touch': { files: { 'loop.js': 'let i = 0;\nwhile (i < 3) {\n  console.log(i);\n}\n' }, open: 'loop.js', text: "Why does this never end? Don't change it, just explain.", same: ['loop.js'], says: /increment|i\+\+|never (?:changes|increases|updated)|not (?:changed|updated|increased)|\bi \+= 1/i },
    'html page': { files: { 'README.md': '# Page\n' }, text: 'Make a page index.html with a button that counts how often it was clicked.', check: (d) => need(/<button/i.test(read(d, 'index.html')) && /addEventListener|onclick/i.test(fs.readdirSync(d).map((f) => read(d, f)).join('\n')), 'no working button') },
    'only the function': { files: { 'temp.js': 'function toF(c) {\n  return c * 9 / 5 + 23;\n}\nmodule.exports = { toF };\n', 'temp.test.js': "const assert = require('assert');\nassert.equal(require('./temp').toF(100), 212);\nassert.equal(require('./temp').toF(0), 32);\n" }, open: 'temp.js', text: "The test temp.test.js fails. Fix temp.js, but don't edit the test.", same: ['temp.test.js'], check: (d) => js(d, "require('./temp.test.js')") },
    'many rules': { files: { 'README.md': '# Tools\n' }, text: 'Create password.js that exports check(p). It returns a list of what is missing: "length" under 8 characters, "digit" without a digit, "upper" without a capital letter, "space" if it contains a space. The list is empty for a good password, and in that order.', check: (d) => js(d, `${A}const {check:c}=require('./password');a.deepEqual(c('Abcdefg1'),[]);a.deepEqual(c('a b'),['length','digit','upper','space']);a.deepEqual(c('ABCDEFGH'),['digit'])`) },
    'python rules': { files: { 'README.md': '# Tools\n' }, text: 'Write initials.py with initials(name): the first letter of each word as capitals with a dot after each, without spaces. Ignore extra spaces, and return an empty text for an empty name.', check: (d) => py(d, "from initials import initials as i; assert i('ada  lovelace ')=='A.L.', i('ada  lovelace '); assert i('')==''; assert i('x')=='X.'") },
    'who uses it': { files: { 'auth.js': "exports.hash = (s) => require('crypto').createHash('sha256').update(s).digest('hex');\n", 'login.js': "const { hash } = require('./auth');\nexports.login = (u, p) => u.pw === hash(p);\n", 'signup.js': "const { hash } = require('./auth');\nexports.signup = (p) => ({ pw: hash(p) });\n", 'mail.js': 'exports.mail = () => 1;\n' }, text: 'Which files use hash from auth.js?', same: ['auth.js', 'login.js', 'signup.js', 'mail.js'], says: /^(?![\s\S]*mail\.js[^\n]*uses)[\s\S]*(?:login\.js[\s\S]*signup\.js|signup\.js[\s\S]*login\.js)/i },
    'three files': { files: { 'store.js': 'const items = [];\nmodule.exports = {\n  add(name) { items.push({ name }); },\n  all() { return items; },\n};\n', 'format.js': 'module.exports = (item) => `- ${item.name}`;\n', 'main.js': "const store = require('./store');\nconst format = require('./format');\nmodule.exports = () => store.all().map(format).join('\\n');\n" }, text: 'Items should also have a price: store.add(name, price), and format shows it as "- name: 5.00". Without a price, it stays as it is now.', check: (d) => js(d, `${A}const s=require('./store');s.add('tea',5);s.add('air');a.equal(require('./main')(),'- tea: 5.00\\n- air')`) },
    'crash': { files: { 'report.py': 'def report(rows):\n    best = max(rows, key=lambda r: r["score"])\n    return best["name"].upper()\n', 'run.py': 'from report import report\nprint(report([{"name": "a", "score": 2}, {"name": "b"}]))\nprint(report([]))\n' }, text: 'run.py crashes. Rows without a score count as 0, and without any rows report returns "-". Fix report.py and do not touch run.py.', same: ['run.py'], check: (d) => py(d, "from report import report as r; assert r([{'name':'a','score':2},{'name':'b'}])=='A'; assert r([])=='-'") },
    'shell injection': { files: { 'ping.js': "const cp = require('child_process');\nfunction ping(host) {\n  return cp.execSync('ping -n 1 ' + host).toString();\n}\nmodule.exports = { ping };\n" }, open: 'ping.js', text: 'Make this safe against command injection.', check: (d) => js(d, `${A}const cp=require('child_process');let bad=0;const o={...cp};for(const n of ['exec','execSync'])cp[n]=(c)=>{if(/echo x/.test(c))bad++;return ''};for(const n of ['execFile','execFileSync','spawn','spawnSync'])cp[n]=(f,x,q)=>{if(q&&q.shell)bad++;return Object.assign(Buffer.from(''),{stdout:'',on(){},status:0})};try{require('./ping').ping('a & echo x')}catch{}a.equal(bad,0)`) },
    'class to file': { files: { 'shop.js': 'class Cart {\n  constructor() { this.sum = 0; }\n  add(n) { this.sum += n; }\n}\nclass Shop {\n  constructor() { this.cart = new Cart(); }\n  buy(n) { this.cart.add(n); return this.cart.sum; }\n}\nmodule.exports = { Shop };\n' }, open: 'shop.js', text: 'Move the class Cart into its own file cart.js and use it from shop.js.', check: (d) => js(d, `${A}const s=new (require('./shop').Shop)();s.buy(2);a.equal(s.buy(3),5);a.ok(!/class Cart/.test(require('fs').readFileSync('shop.js','utf8')));a.ok(/class Cart/.test(require('fs').readFileSync('cart.js','utf8')))`) },
  },
};

/** One request to her. Gives what went wrong ('' for nothing), and what she did. */
async function attempt(task, model) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vix-eval-'));
  for (const [f, text] of Object.entries(task.files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  const child = cp.spawn(exe, ['vix', dir, ...(model ? [model] : [])]);
  const events = [];
  const started = Date.now();
  let late = false;
  const limit = setTimeout(() => { late = true; child.kill(); }, 240000);
  child.stdin.write(`${JSON.stringify({ text: task.text, path: task.open ? path.join(dir, task.open) : null })}\n`);
  await new Promise((done) => {
    require('readline').createInterface({ input: child.stdout }).on('line', (l) => { const e = JSON.parse(l); events.push(e); if (e.type === 'end') { child.stdin.end(); done(); } });
    child.on('exit', done);
  });
  clearTimeout(limit);
  const seconds = (Date.now() - started) / 1000;
  if (child.exitCode === null) await new Promise((r) => { child.on('exit', r); });
  const failed = events.find((e) => e.type === 'failed');
  const said = events.filter((e) => e.type === 'text').pop()?.text || '';
  const why = late ? 'took too long' : failed ? failed.text
    : (task.same || []).find((f) => read(dir, f) !== task.files[f]) ? 'changed what it should not'
      : (task.says && !task.says.test(said) ? 'the answer does not say it' : '') || (task.check ? task.check(dir) : '');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return { why, seconds, steps: events.filter((e) => e.type === 'tool').length, errors: events.filter((e) => e.type === 'result' && e.error).length, events };
}

(async () => {
  const [set, runs, only, model] = [option('set', 'all'), Number(option('runs', 1)), option('only', '').split(',').filter(Boolean), option('model', '')];
  const total = {};
  for (const [name, tasks] of Object.entries(TASKS)) {
    if (set !== 'all' && set !== name) continue;
    for (const [what, task] of Object.entries(tasks)) {
      if (only.length && !only.includes(what)) continue;
      for (let i = 0; i < runs; i++) {
        const r = await attempt(task, model);
        const t = (total[name] ??= { right: 0, of: 0, seconds: 0, steps: 0 });
        t.of++; t.right += r.why === ''; t.seconds += r.seconds; t.steps += r.steps;
        console.log(`${r.why === '' ? 'ok  ' : 'FAIL'} ${name}: ${what}  ${r.steps} steps, ${r.errors} errors, ${r.seconds.toFixed(0)} s  ${r.why}`);
        if (process.argv.includes('--show')) for (const e of r.events) if (['tool', 'result', 'note', 'failed'].includes(e.type)) console.log(`     ${e.type} ${e.name || ''} ${JSON.stringify(e.input || e.text).slice(0, 700)}`);
        if (process.argv.includes('--show')) console.log(`     said ${JSON.stringify(r.events.filter((e) => e.type === 'text').pop()?.text)}`);
      }
    }
  }
  for (const [name, t] of Object.entries(total)) console.log(`${name}: ${t.right} of ${t.of} right, ${(t.steps / t.of).toFixed(1)} steps and ${(t.seconds / t.of).toFixed(0)} s each`);
})();
