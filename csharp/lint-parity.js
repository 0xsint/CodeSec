'use strict';
// Checks that lint, compiler output, project map and dependency check do the same in C# as in JavaScript.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/lint-parity.js [seed]
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { lint, languageOf } = require('../lint');
const { parseOutput, groupByFile } = require('../lint-tools');
const project = require('../engine/project');
const osv = require('../engine/osv');
const root = path.join(__dirname, '..');

let seed = Number(process.argv[2]) || 1;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const pick = (list) => list[rnd(list.length)];
const cases = [];
const samples = [];

// Every text that the JavaScript version's own tests use.
for (const f of ['lint.test.js', 'lint-tools.test.js', 'engine.test.js']) {
  const src = fs.readFileSync(path.join(root, 'test', f), 'utf8');
  for (const m of src.matchAll(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[^]|[^`\\$])*`/g)) { try { const s = eval(m[0]); if (s.length > 3) samples.push(s); } catch { /* not a text of its own */ } }
}
const exts = ['c', 'cs', 'java', 'kt', 'scala', 'go', 'rs', 'swift', 'dart', 'php', 'css', 'scss', 'py', 'js', 'jsx', 'json', 'jsonc', 'yml', 'gd', 'gdshader', 'lua', 'luau', 'hlsl', 'as', 'gml', 'uc', 'hx', 'nut', 'wren', 'sqf', 'sp', 'psc', 'rb'];
for (const s of samples) for (const e of exts) cases.push(['lint', s, `a.${e}`, e === 'gd' ? pick([3, 4]) : 4]);

const files = [];
const walk = (dir, depth) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isDirectory()) { if (depth && !/^(\.git|bin|obj|dist|vscode-ui-dist)$/.test(e.name)) walk(full, depth - 1); } else if (languageOf(e.name) && languageOf(e.name) !== 'typescript' && fs.statSync(full).size < 40000) files.push(full); } };
walk(root, 3);
const lua = 'local M = {}\nlocal x, y = 1, "a\\nb"\n--[[ long\n]]\nfunction M.go(a, ...)\n  for i = 1, #a do\n    if a[i] == 0x1F then goto done elseif not a then return nil end\n    ::done::\n  end\n  for k, v in pairs(a) do print(k .. v) end\n  repeat local z = M:go { 1, 2; b = 3, ["b"] = 4 } until z or x ^ 2 >= 3\n  while true do break end\n  local f = function() return ... end\n  return -y, [==[ x ]==], 3.5e2\nend\nreturn M\n';
const gd = '@tool\nextends Node\n\nvar a = [1,\n  2]\nfunc _ready():\n\tvar b = 1\n\tif b == 1:\n\t\tprint("x")\n\telif a:\n\t\tpass\n\tfor i in range(3):\n\t\treturn\n\t\tb += 1\n\nfunc go(x: int) -> void:\n\tmatch x:\n\t\t1:\n\t\t\tpass\n';
const psc = 'Scriptname A extends B\nint Property X = 1 Auto\nFunction Go(int a)\n  If a == 1\n    While a\n      a -= 1\n    EndWhile\n  EndIf\nEndFunction\nEvent OnInit()\nEndEvent\n';
const json = '{\n  "a": [1, -2.5e3, true, null, "x\\u00e9\\n"],\n  "b": { "c": {} }\n}\n';
const damage = (s) => { const at = rnd(s.length); return pick([() => s.slice(0, at) + s.slice(at + 1 + rnd(3)), () => s.slice(0, at) + pick(['"', "'", '(', ')', '{', '}', '[', ']', '`', '/*', '*/', '\\', '\n', '=', 'end', ' ', ',', '0', '#', '::x::', 'goto x', '\t']) + s.slice(at), () => s.slice(0, at)])(); };
for (const [s, f] of [[lua, 'a.lua'], [gd, 'a.gd'], [psc, 'a.psc'], [json, 'a.json'], [json, 'tsconfig.json']]) for (let i = 0; i < 700; i++) cases.push(['lint', i ? (i % 3 ? damage(s) : damage(damage(s))) : s, f, pick([3, 4])]);
for (let i = 0; i < 700; i++) { const f = pick(files); const s = fs.readFileSync(f, 'utf8'); if (s) cases.push(['lint', i % 3 ? damage(s) : s, path.basename(f), 4]); }

const outputs = samples.concat(['engine/ai.js:3:4: error: bad', 'engine\\ai.js(3,4): error CS1002: ; expected [C:\\x\\a.csproj]', 'error[E0308]: mismatched\n  --> engine/ai.js:7:9', 'Traceback:\n  File "engine/ai.js", line 3, in <module>\nValueError: no', 'e: engine/a.kt:3:4: no', 'PHP Parse error:  x in engine/ai.js on line 4', 'lua: engine/a.lua:3: x', './engine/a.go:3:4: y', 'a.sh: line 3: `x\'', 'SCRIPT ERROR: a\n   at: f (res://engine/ai.js:4)', 'file:///C:/x/a%20b.js:3\nTypeError: z', '\x1b[31mengine/ai.js:3:1 - error TS1005: x\x1b[0m']);
for (const s of outputs) cases.push(['output', s, root]);

const php = '<?php\n/* Plugin Name: Foo Bar\n * Version: 1.2 */\nregister_rest_route("foo/v1", "/item/(?P<id>\\d+)", array("methods" => WP_REST_Server::READABLE, "callback" => "x", "args" => array("page" => array("type" => "int"))));\nadd_action("wp_ajax_save", array($this, "save"));\nadd_action("wp_ajax_nopriv_save", "save");\nfunction save() { $a = $_POST["title"]; filter_input(INPUT_GET, "q"); }\nadd_menu_page("a", "b", "c", "my-slug", "f");\nadd_submenu_page("p", "a", "b", "c", "sub");\nadd_shortcode("gal", "g");\n$methods["foo.get"] = "getit";\nfunction getit($args) { list($blog, $user) = $args; }\n$m["foo.two"] = array($this, "two"); function two($a) { $a[1]; $a[0]; } // xmlrpc\n';
const web = [
  { path: 'package.json', content: '{"dependencies":{"a":"^1.2.3","b":"*","c":1},"devDependencies":{"a":"~1.2.3"},"scripts":{"start":"PORT=4000 node ."}}' }, { path: 'x/requirements.txt', content: 'flask==2.0\n# no\nrequests>=1\r\nnumpy\n' }, { path: 'Cargo.toml', content: '[dependencies]\nserde = "1.0"\ntokio = { features = ["x"], version = "1.2" }\n[dev]\nz="1"' },
  { path: 'go.mod', content: 'module x\nrequire github.com/a/b v1.2.3\n\tgolang.org/x/net v0.1.0-pre' }, { path: 'Gemfile', content: "gem 'rails', '~> 7.0'\ngem \"pg\"" }, { path: 'composer.json', content: '{"require":{"php":">=8","a/b":"1.*"}}' }, { path: 'bad/package.json', content: '{' },
  { path: 'app.js', content: 'const e = require("express"); app.get("/a/:id", f); router.post(`/b`, g); app.listen(PORT); req.query.name; req.body["x"]' }, { path: 'main.py', content: 'from flask import Flask\n@app.route("/p")\n@app.get("/q")\nrequest.args.get("u")\napp.run(port=5001)' }, { path: 'wp-content/plugins/foo/foo.php', content: php }, { path: 'wp-content/themes/t/style.css', content: '/*\nTheme Name: T\nVersion: 3 */' },
];
const maps = [web, web.slice(0, 7), [web[7]], [web[8], web[0]], [], files.slice(0, 300).map((f) => ({ path: path.relative(root, f).split(path.sep).join('/'), content: fs.readFileSync(f, 'utf8') }))];
for (let i = 0; i < 60; i++) maps.push(web.map((f) => ({ ...f, content: damage(f.content) })));
for (const m of maps) cases.push(['map', m]);
const map = (list) => {
  const { deps, manifests } = project.parseManifests(list);
  const wordpress = project.isWordpress(list);
  const { plugins, themes } = wordpress ? project.wordpressComponents(list, ['wp-content/plugins/other/a.php', 'wp-content/themes/t2/x.css']) : { plugins: [], themes: [] };
  const info = { root: '/x', deps, manifests, server: project.detectServer(list), routes: project.extractRoutes(list), params: project.extractParams(list), wordpress, plugins, themes };
  return { info, map: project.buildProjectMap({ ...info, portLive: true }), summary: project.projectSummary(info) };
};

(async () => {
  const records = { 'GHSA-1': { id: 'GHSA-1', summary: 'bad', aliases: ['X', 'CVE-1-2'], severity: [{ score: 'CVSS:3' }], affected: [{ ranges: [{ events: [{ introduced: '0' }, { fixed: '1.1' }] }] }] }, 'CVE-9': { id: 'CVE-9', details: 'd'.repeat(300), database_specific: { severity: 'HIGH' } } };
  const server = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }).on('end', () => { if (q.method === 'POST') { const n = JSON.parse(b).queries; r.end(JSON.stringify({ results: n.map((x) => (x.package.name === 'a' ? { vulns: [{ id: 'GHSA-1' }, { id: 'CVE-9' }, { id: 'GONE' }] } : {})) })); } else { const v = records[path.basename(q.url)]; r.statusCode = v ? 200 : 404; r.end(JSON.stringify(v || {})); } }); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  cases.push(['osv', endpoint]);
  const deps = [{ name: 'a', version: '1.0.0', ecosystem: 'npm' }, { name: 'b', version: '2.0', ecosystem: 'PyPI' }, { name: 'c', version: null, ecosystem: 'npm' }];
  const js = { lint: (s, f, godot) => lint(s, f, { godot }), output: (s, r) => groupByFile(parseOutput(s, { root: r })), map, osv: async () => osv.toMarkdown(await osv.queryOsv(deps, { endpoint }), 2) };

  const exe = path.join(__dirname, 'CodeSec.Tests', 'bin', 'Release', 'net11.0', process.platform === 'win32' ? 'codesec-tests.exe' : 'codesec-tests');
  const child = cp.spawn(exe, []);
  let text = ''; let errors = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { errors += d; });
  child.stdin.end(cases.map((c) => JSON.stringify(c)).join('\n'));
  await new Promise((ok) => child.on('close', ok));
  const out = text.split('\n').filter(Boolean);
  if (out.length !== cases.length) { console.log(`${out.length} answers for ${cases.length} cases, after ${JSON.stringify(cases[out.length]).slice(0, 300)}\n${errors.slice(0, 1500)}`); process.exit(1); }
  const clean = (v) => (Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined && v[k] !== null && v[k] !== false && !(k === 'endCol' && v.endCol === v.col)).map((k) => [k, clean(v[k])])) : v);
  const count = {};
  let shown = 0;
  for (const [i, [name, ...args]] of cases.entries()) {
    let [want, got] = [clean(await js[name](...args)), clean(JSON.parse(out[i]))];
    let kind = name;
    if (name === 'lint') {
      const lang = languageOf(args[1]);
      kind = `lint ${lang}`;
      // Another parser, with words of its own: whether there is a mistake is what has to be the same.
      if (lang === 'javascript') [want, got] = [want.length, got.length];
      // JavaScript does not say where an unexpected token is; C# does.
      if (lang === 'json' && want[0]) want[0].message = want[0].message.replace(/ at position .*/, '');
      if (lang === 'json' && want[0] && /^Unexpected (token|end)|is not valid JSON/.test(want[0].message)) [want, got] = [want[0].message.replace(/, (?:\.\.\.)?"[^]*is not valid JSON$/, ''), got[0] && got[0].message];
    }
    const c = count[kind] || (count[kind] = [0, 0]);
    c[0]++;
    if (JSON.stringify(want) === JSON.stringify(got)) continue;
    c[1]++;
    if (shown++ < (Number(process.argv[3]) || 12)) console.log(`${kind}: ${JSON.stringify(args).slice(0, 500)}\n   js ${JSON.stringify(want).slice(0, 400)}\n   c# ${JSON.stringify(got).slice(0, 400)}`);
  }
  for (const [k, [all, wrong]] of Object.entries(count)) if (wrong) console.log(`${k}: ${wrong} of ${all} different`);
  console.log(`${cases.length} cases, ${Object.values(count).reduce((n, c) => n + c[1], 0)} different`);
  server.close();
})();
