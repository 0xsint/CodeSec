'use strict';
// Checks that merging edits, secret files, links, domains and what Discord shows are the same in C# as in JavaScript.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/share-parity.js [seed]
const cp = require('child_process');
const os = require('os');
const ot = require('../ui/live-ot');
const { createSecrets } = require('../secrets');
const { safeRel } = require('../joined');
const link = require('../app-link');
const { normalizeDomain, routedHost } = require('../cloudflared');
const { tunnelFor } = require('../instances');
const { activityFor } = require('../discord');
const { exe } = require('./backend-help');

let seed = Number(process.argv[2]) || 1;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const pick = (list) => list[rnd(list.length)];
const some = (n, f) => Array.from({ length: n }, f);
const cases = [];
const add = (call, expected) => cases.push([call, expected === undefined ? null : expected]);

const LINES = ['', 'a', 'b', 'let x = 1;', 'é', '😀😁', '}', '  return', 'a'];
const text = () => some(rnd(12), () => pick(LINES)).join('\n') + pick(['', '\n']);
const edited = (t) => { const l = t.split('\n'); for (let i = rnd(4); i >= 0; i--) l.splice(rnd(l.length + 1), rnd(3), ...some(rnd(3), () => pick(LINES))); return l.join('\n'); };
for (let i = 0; i < 1500; i++) {
  const t = text(); const [u, v] = [edited(t), edited(t)];
  const [a, b] = [ot.diffLines(t, u), pick([ot.diff, ot.diffLines])(t, v)];
  add(['diffLines', t, u], a);
  if (a) { add(['apply', t, a], u); add(['move', a, t.length], some(t.length + 1, (_, n) => ot.moveIndex(a, n))); }
  if (a && b) add(['transform', a, b], ot.transform(a, b));
  const at = rnd(t.length + 1); add(['line', t, at], ot.placeOf(t, at).line);
}

const NAMES = ['.env', '.env.local', 'prod.env', '.env.example', 'env.js', 'id_rsa', 'id_rsa.pub', 'a.pem', 'key', 'my.key', 'secrets', 'Secrets.yml', 'secret-tool.js', 'credentials', '.credentials.json', 'client_secret_1.json', 'x-service-account.json', 'wp-config.php', 'wp-config.php.bak', 'wp-config-sample.php', '..env.swp', '.env~', '.env (1)', '.env copy', '.git', '.gitignore', '.aws', 'config', 'src', 'terraform.tfstate', 'terraform.tfstate.backup', 'x.tfvars', 'notes.txt', '.npmrc', 'default.key', 'schema.env.json', 'a b.ovpn'];
const RULES = ['*.txt', '!.env', 'src/config', 'docs/**', '/src/', '!src/*.key', './a/b', '**/x*', '!', ' ', 'NOTES.*', 'src\\config', '?ey'];
for (let i = 0; i < 1500; i++) { const rules = some(rnd(3), () => pick(RULES)); const rel = some(1 + rnd(3), () => pick(NAMES)).join('/'); add(['secret', rules, rel], createSecrets(os.tmpdir(), () => rules).named(rel)); }
for (const s of ['a.js', 'src/a b.js', '.gitignore', 'ü/é.md', '', '/a', '../a', 'a/../../b', 'a//b', 'C:/x', 'a\\b', 'a:b', '.git/config', 'x/.GIT/hooks/a', 'git~1/config', '.g\u200cit/config', 'nul', 'con.txt', 'console.txt', 'a.', 'a ', 'a\0', 'x\u202e.js', 'com1', 'LPT9.x', '😀/a', 'a'.repeat(401)]) add(['safe', s], safeRel(s));

const good = 'https://abc.ngrok.app/?token=abcDEF_-12';
for (const s of [good, ` ${good} `, 'http://1.2.3.4:80/?token=abcdef', 'http://1.2.3.4:81/?token=abcdef&x=1#a', 'http://1.2.3.4/x?token=abcdef', 'http://a:b@c.d/?token=abcdef', 'ftp://a/?token=abcdef', 'http://a/?token=ab', 'http://a/?token=abc%20def', 'nothing', '', link.joinWith(good), 'codesec://open', 'codesec:', 'CODESEC://JOIN?link=x', 'codesec://join', 'http://[::1]:5/?token=abcdef', 'http://A.example/?token=abcdef']) {
  add(['share', s], link.shareFrom(s));
  const l = link.readLink(s); add(['link', s], l && { open: !!l.open, join: l.join || '' });
}
for (const s of ['code.example.com', 'https://Code.Example.com/x', 'example.com.', 'localhost', 'a b.com', '', '1.2.3.4', 'http://x', '-a.com', 'a_b.example.org', 'ftp://a.b', 'a..b', 'münchen.de', 'a.b:80', 'x'.repeat(70) + '.com', '"a.com']) { let d = null; try { d = normalizeDomain(s); } catch { /* refused */ } add(['domain', s], d); }
for (const s of ['INF Added CNAME code.example.com which will route to this tunnel', 'INF A.b.c is already configured to route to your tunnel', 'x.y updated to route', 'nothing']) add(['routed', s], routedHost(s));
const answers = [null, { tunnels: [{ public_url: 'http://a', config: { addr: 'http://localhost:80' } }, { public_url: 'https://b', config: { addr: 'http://localhost:8080' } }, { public_url: 'https://c', config: { addr: '80' } }] }, {}];
for (const p of [80, 8080, 1]) add(['ngrok', answers, p], tunnelFor(answers, p));
for (const [f, p, s] of [['', '', null], ['a.js', 'proj', null], ['', 'proj', null], ['x', 'y', { id: 'i', guests: 2, link: good, by: 'both' }], ['x', '', { id: 'i', guests: 20, link: good, by: 'button' }], ['x', '', { id: 'i', guests: 0, link: `https://${'a'.repeat(120)}.b/?token=abcdef`, by: 'invite' }], ['x', '', { id: 'i', guests: 0, link: null, by: 'both' }]]) {
  for (const own of ['', 'With {people} in {file} {project}', '😀'.repeat(200), 'x', '  {file}  {nope} ']) add(['activity', f, p, s, own], activityFor({ since: 5, file: f, project: p, share: s, texts: own ? { editing: own, noFile: own, project: own, sharing: own, button: own } : {} }));
}

const r = cp.spawnSync(exe, [], { input: `${cases.map((c) => JSON.stringify(c[0])).join('\n')}\n`, encoding: 'utf8', maxBuffer: 1 << 30 });
const out = r.stdout.split('\n').filter(Boolean);
const same = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([, y]) => y !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
let bad = 0;
cases.forEach(([call, expected], i) => { const got = out[i] === undefined ? undefined : JSON.parse(out[i]); if (same(got) !== same(expected) && bad++ < 12) console.log(`${JSON.stringify(call).slice(0, 300)}\n  js ${same(expected).slice(0, 300)}\n  c# ${String(same(got)).slice(0, 300)}`); });
if (r.stderr) console.log(r.stderr.slice(0, 1500));
console.log(`${cases.length} cases, ${bad} different`);
process.exitCode = bad ? 1 : 0;
