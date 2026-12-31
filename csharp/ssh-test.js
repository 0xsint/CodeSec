'use strict';
// The C# version against a real SSH server, in a container, and that container itself through docker. Needs Docker and
// dist/server-kit/linux-x64 (see publish.js). Every test has a container of its own, so they run side by side.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { backend } = require('./backend-help');
const codexTest = require('./codex-test');
const claudeTest = require('./claude-guests-test');
const acpTest = require('./acp-test');

const run = (...args) => new Promise((yes, no) => cp.execFile('docker', args, { maxBuffer: 1e8 }, (e, out, err) => (e ? no(new Error(err || e.message)) : yes(out.trim()))));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const image = run('build', '-q', '-t', 'codesec-test-sshd', '-f', path.join(__dirname, 'ssh-test.Dockerfile'), path.join(__dirname, 'convert-test'));

async function server(t, files = { 'here.js': '1;\n' }, env = {}, settings = {}) {
  await image;
  const id = await run('run', '-d', '--rm', '-p', '127.0.0.1:0:22', 'codesec-test-sshd');
  t.after(() => run('kill', id));
  const port = Number((await run('port', id, '22')).split(':').pop());
  const there = (...cmd) => run('exec', '-u', 'me', id, ...cmd);
  const b = await backend(t, files, settings, { CODESEC_KIT: path.join(__dirname, 'dist/server-kit'), ...(env.home ? { CODESEC_COPIES: env.home } : {}), ...env });
  for (let i = 0; i < 50; i++) { try { await run('exec', id, 'pgrep', 'sshd'); break; } catch { await wait(100); } }
  await b.ask('ssh-window');
  const r = (name, ...a) => b.ask(`remote:${name}`, ...a);
  const connect = (more = {}) => r('ssh-connect', { host: '127.0.0.1', port, user: 'me', auth: 'password', password: 'right', ...more });
  return { ...b, r, connect, id, port, there, said: () => b.events.filter((e) => e[0] === 'said').map((e) => e[1]) };
}
const opt = { concurrency: true };

test('ssh', opt, async (all) => {
  await Promise.all([
    all.test('signs in, remembers the server, lists, renames and deletes', async (t) => {
      const s = await server(t);
      await assert.rejects(s.connect({ password: 'wrong' }), /password|denied|sign/i);
      const home = await s.connect();
      assert.equal(home.dir, '/home/me');
      assert.ok(s.said().some((x) => /First connection to 127\.0\.0\.1/.test(x)));
      const { entries } = await s.r('ssh-list', home.id, '/srv/app');
      assert.deepEqual(entries.map((e) => [e.name, e.type]), [['src', 'dir'], ['bad.js', 'file'], ['package.json', 'file']]);
      await s.r('ssh-mkdir', home.id, '/srv/app', 'new');
      await s.r('ssh-rename', home.id, '/srv/app', 'new', 'newer');
      await assert.rejects(s.r('ssh-rename', home.id, '/srv/app', 'newer', 'src'), /already exists/);
      assert.equal(await s.r('ssh-delete', home.id, '/srv/app', { name: 'newer', type: 'dir' }), true);
      await assert.rejects(s.r('ssh-delete', home.id, '/srv/app', { name: 'src', type: 'dir' }), /empty/);
      await assert.rejects(s.r('ssh-mkdir', home.id, '/srv/app', '../x'), /without slashes/);
      assert.deepEqual((await s.r('ssh-profiles')).map((p) => [p.id, p.connected]), [[home.id, true]]);
      assert.ok(!fs.readFileSync(path.join(s.data, 'ssh-connections.json'), 'utf8').includes('right'));
      await s.r('ssh-shell', home.id, { cols: 80, rows: 24 });
      await wait(500);
      await s.r('ssh-shell-write', 'echo $((40+2))-shell\r');
      for (let i = 0; i < 80 && !s.events.some((e) => e[0] === 'remote-ssh-shell-data' && /42-shell/.test(e[1])); i++) await wait(50);
      assert.ok(s.events.some((e) => e[0] === 'remote-ssh-shell-data' && /42-shell/.test(e[1])));
      await s.r('ssh-disconnect', home.id);
      await assert.rejects(s.r('ssh-list', home.id, '/'), /Not connected/);
    }),
    all.test('does not go on with a server whose key changed', async (t) => {
      const s = await server(t, undefined, { CODESEC_NO: 'has changed' });
      const file = path.join(s.data, 'ssh-hosts.json');
      await s.connect();
      const known = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const k of Object.keys(known)) known[k].fingerprint = 'SHA256:another';
      fs.writeFileSync(file, JSON.stringify(known));
      await assert.rejects(s.connect());
      assert.ok(s.said().some((x) => /identity of .* has changed/.test(x)));
    }),
    all.test('edits one file where it is', async (t) => {
      const s = await server(t);
      const { id } = await s.connect();
      await s.r('ssh-open-file', id, '/srv/app/src/hi.js');
      const { rel, outside } = await s.until('file-opened', 1);
      assert.deepEqual([rel, outside], [`${id}:/srv/app/src/hi.js`, { server: true }]);
      assert.match(await s.ask('read', rel), /ran in/);
      await s.ask('write-file', rel, 'console.log("é");\n');
      assert.equal(await s.there('cat', '/srv/app/src/hi.js'), 'console.log("é");');
      await s.there('sh', '-c', 'echo other > /srv/app/src/hi.js');
      await s.ask('write-file', rel, 'mine\n');
      assert.ok(s.said().some((x) => /was changed there since you opened it/.test(x)));
      await assert.rejects(s.r('ssh-open-file', id, '/usr/bin/node'), /too large|not a text/);
    }),
    all.test('works on a folder there: scan, edit, run, terminal, git, sharing', async (t) => {
      const s = await server(t);
      const { id } = await s.connect();
      const scans = () => s.events.filter((e) => e[0] === 'scanned').length;
      const opened = await s.r('ssh-open-folder', id, '/srv/app');
      assert.deepEqual(opened, { inPlace: true, root: '/srv/app' });
      const at = await s.until('scanned', 2);
      assert.equal(at.root, `${id}:/srv/app`);
      assert.ok(at.results.some((x) => x.file === 'bad.js'));
      assert.match((await s.ask('project-map')).html, /lodash/);
      assert.match(await s.ask('read', 'src/hi.js'), /ran in/);
      const n = scans();
      await s.ask('write-file', 'src/hi.js', 'console.log("changed é", process.cwd());\n');
      await s.until('scanned', n + 1);
      await s.ask('run-start', 'src/hi.js');
      assert.equal((await s.until('run-exit')).code, 0);
      assert.ok(s.events.some((e) => e[0] === 'run-line' && /changed é \/srv\/app/.test(e[1].line)));
      await assert.rejects(s.ask('read', '../../etc/passwd'));
      const [term] = await s.ask('terminal-start');
      await s.ask('terminal-input', { id: term.id, line: 'echo in-$(uname)' });
      for (let i = 0; i < 80 && !s.events.some((e) => e[0] === 'terminal-data' && /in-Linux/.test(e[1].text)); i++) await wait(50);
      assert.ok(s.events.some((e) => e[0] === 'terminal-data' && /in-Linux/.test(e[1].text)));
      await s.ask('git-init');
      assert.equal(await s.there('sh', '-c', 'test -d /srv/app/.git && echo yes'), 'yes');
      const finding = at.results.find((x) => x.file === 'bad.js').findings[0];
      await s.ask('suppress', 'bad.js', finding);
      assert.match(await s.there('cat', '/srv/app/bad.js'), /ignore/i);

      const share = await s.ask('collab-start', { readOnly: true });
      assert.ok(share.port && share.token);
      const get = (what, init) => fetch(`http://127.0.0.1:${share.port}/api/${what}token=${share.token}`, init);
      const { guest } = await (await get('join?name=Sam&', { method: 'POST' })).json();
      for (let i = 0; i < 80 && !s.events.some((e) => e[0] === 'collab-guests' && e[1].list.length); i++) await wait(50);
      const [sam] = s.events.filter((e) => e[0] === 'collab-guests' && e[1].list.length).pop()[1].list;
      assert.equal(sam.state, 'waiting');
      await s.ask('collab-guest', sam.id, true);
      assert.match(await (await get(`tree?guest=${guest}&`)).text(), /bad\.js/);
      await s.ask('collab-stop');
      await wait(300);
      await assert.rejects(get('tree?'));

      // Back to a folder here: nothing of it stays behind over there.
      const m = scans();
      await s.ask('open-path', s.root);
      await s.until('scanned', m + 1);
      assert.match(await s.ask('read', 'here.js'), /1;/);
      await wait(1500);
      await assert.rejects(s.there('pgrep', '-f', 'codesec agent'));
      // The second time it is there already.
      await s.r('ssh-open-folder', id, '/srv/app');
      assert.equal(s.said().filter((x) => /Set up CodeSec/.test(x)).length, 1);
    }),
    all.test('Claude Code and Codex there, where only nvm put them', async (t) => {
      const s = await server(t, undefined, { CODEX_HOME: path.join(require('os').tmpdir(), 'codesec-no-codex') }, { claude: { enable: true, model: '' }, codex: { enable: true, model: '' } });
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      await assert.rejects(s.ask('claude-term-start', { cols: 90, rows: 30 }), /not installed on me@.*install\.sh/);
      assert.deepEqual(await s.ask('codex-state'), { missing: true, server: id });

      const put = (name, text) => s.there('sh', '-c', `mkdir -p ~/.nvm/versions/node/v20/bin && cd ~/.nvm/versions/node/v20/bin && echo '${Buffer.from(`#!/usr/bin/env node\n${text}`).toString('base64')}' | base64 -d > ${name} && chmod 755 ${name}`);
      await put('claude', "if (process.argv[2] === '--version') console.log('2'); else { console.log('claude in ' + process.cwd() + ' ' + process.argv[2]); setInterval(() => {}, 1000); }");
      await put('codex', `const say = (x) => console.log(JSON.stringify(x));
        const answers = { 'account/read': { account: null, requiresOpenaiAuth: true }, 'account/login/start': { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' }, 'thread/start': { thread: { id: 't' } }, 'turn/start': { turn: { id: 'u' } } };
        require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (!m.id) return; say({ id: m.id, result: answers[m.method] || {} });
          if (m.method === 'turn/start') { say({ method: 'item/completed', params: { threadId: 't', item: { type: 'agentMessage', id: 'a', text: 'I got ' + m.params.input.map((i) => i.type + ' ' + (i.url || '').slice(0, 14)).join() + ' in ' + process.argv[2] } } }); say({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } }); } });`);
      await s.ask('claude-term-start', { cols: 90, rows: 30 });
      const screen = () => s.events.filter((e) => e[0] === 'claude-term-data').map((e) => e[1]).join('');
      for (let i = 0; i < 160 && !/claude in \/srv\/app --session-id/.test(screen()); i++) await wait(50);
      assert.match(screen(), /claude in \/srv\/app --session-id/);

      const state = await s.ask('codex-state');
      assert.deepEqual([state.ready, state.server], [false, id]);
      assert.deepEqual(await s.ask('codex-sign-in'), { code: 'ABCD-1234', page: 'https://auth.openai.com/codex/device' });
      await s.ask('codex-send', { text: 'hi', mode: 'ask', files: [{ name: 'dot.png', type: 'image/png', data: require('./codex-test').PNG }] });
      assert.match(JSON.stringify(s.events.filter((e) => e[0] === 'codex-gui' && e[1].type === 'text')), /I got image data:image\/png,text  in app-server/);
      await s.ask('open-path', s.root);
      for (let i = 0; i < 60; i++) { try { await s.there('pgrep', '-f', 'app-server'); await wait(100); } catch { break; } }
      await assert.rejects(s.there('pgrep', '-f', 'app-server'), 'nothing of it stays behind');
    }),
    all.test('opencode and Copilot there: where they start, how Copilot is signed in, and that nothing stays', async (t) => {
      const s = await server(t, undefined, { CODESEC_OPENCODE: 'not-here', CODESEC_COPILOT: 'not-here' }, { opencode: { enable: true, model: '' }, copilot: { enable: true, model: '' } });
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      for (const name of ['opencode', 'copilot']) {
        assert.deepEqual(await s.ask(`${name}-state`), { missing: true, server: id });
        const text = `#!/usr/bin/env node
          const say = (x) => console.log(JSON.stringify({ jsonrpc: '2.0', ...x })), fs = require('fs'), mark = process.env.HOME + '/signed-${name}';
          if (process.argv[2] === 'login') { console.error('To authenticate, visit https://github.com/login/device and enter code ABCD-1234.'); setTimeout(() => fs.writeFileSync(mark, ''), 700); }
          else require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
            if (m.method === 'initialize') return say({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: '9.0.0' } } });
            if (m.method === 'session/new') { if ('${name}' === 'copilot' && !fs.existsSync(mark)) return say({ id: m.id, error: { code: -32000, message: 'Authentication required' } }); return say({ id: m.id, result: { sessionId: 's' } }); }
            if (m.method === 'session/prompt') { say({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify([process.cwd(), process.argv.slice(2), !!process.env.OPENCODE_CONFIG_CONTENT, fs.readdirSync('.').length, m.params.prompt.map((i) => i.type)]) } } } }); return say({ id: m.id, result: { stopReason: 'end_turn' } }); }
            say({ id: m.id, result: {} }); });`;
        await s.there('sh', '-c', `mkdir -p ~/.nvm/versions/node/v20/bin && cd ~/.nvm/versions/node/v20/bin && echo '${Buffer.from(text).toString('base64')}' | base64 -d > ${name} && chmod 755 ${name}`);
        if (name === 'copilot') {
          await s.there('sh', '-c', 'mkdir -p ~/.codesec/empty && touch ~/.codesec/empty/left'); // by a command
          assert.equal((await s.ask('copilot-state')).ready, false);
          assert.deepEqual(await s.ask('copilot-sign-in'), { code: 'ABCD-1234', page: 'https://github.com/login/device' });
          for (let i = 0; i < 100 && !s.events.some((e) => e[0] === 'copilot-gui' && e[1].type === 'account'); i++) await wait(50);
          assert.equal(s.events.find((e) => e[0] === 'copilot-gui' && e[1].type === 'account')[1].error, '');
        }
        assert.deepEqual([(await s.ask(`${name}-state`)).ready, (await s.ask(`${name}-state`)).server], [true, id]);
        await s.ask(`${name}-send`, { text: 'hi', mode: 'ask', files: [{ name: 'dot.png', type: 'image/png', data: require('./codex-test').PNG }] });
        const said = JSON.parse(s.events.filter((e) => e[0] === `${name}-gui` && e[1].type === 'text').at(-1)[1].html.replace(/<[^>]+>/g, '').replaceAll('&quot;', '"'));
        if (name === 'opencode') assert.deepEqual(said, ['/srv/app', ['acp'], true, 3, ['image', 'text']]);
        else assert.deepEqual(said, ['/home/me/.codesec/empty', ['--acp', '--add-dir', '/srv/app', '--disallow-temp-dir'], false, 0, ['text', 'image', 'text']]);
        await assert.rejects(s.ask(`${name}-send`, { text: 'hi', mode: 'ask', files: [{ name: 'x.bin', data: Buffer.from('a\0b').toString('base64') }] }), /cannot go along to the server/);
      }
      await s.ask('open-path', s.root);
      const running = async () => (await s.there('sh', '-c', 'ps -eo args= | grep -E "bin/(opencode|copilot)" | grep -v grep || true')).trim();
      for (let i = 0; i < 60 && await running(); i++) await wait(100);
      assert.equal(await running(), '', 'nothing of them stays behind');
    }),
    ...Object.keys(acpTest.program).map((who) => all.test(`guests of a project there talk to ${who}, which runs here, and its commands there`, { skip: !acpTest.program[who] && `${who} is not installed` }, async (t) => {
      const direct = (command) => [/run_command/, { command }];
      const m = await acpTest.model(['Hi there.', direct('uname > made.txt; echo printed'), 'Made it.', direct('echo bad > bad.txt'), 'Then not.', 'Only talk.']);
      t.after(m.close);
      const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codesec-acp-'));
      const s = await server(t, undefined, acpTest.around(who, home, 'http://127.0.0.1:9/v1'), { collab: { approve: false } });
      t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }));
      const until = async (what, why) => { for (let i = 0; i < 400; i++) { const v = what(); if (v) return v; await wait(50); } throw new Error(why); };
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      const share = await s.ask('collab-start', { readOnly: false });
      const ws = new WebSocket(`ws://127.0.0.1:${share.port}/ws?token=${share.token}`), got = [];
      ws.onmessage = (e) => got.push(JSON.parse(e.data)); t.after(() => ws.close());
      assert.equal((await until(() => got.find((x) => x.type === 'hello'), 'no page'))[who], false, 'off until the host turns it on');
      const send = (k, text) => ws.send(JSON.stringify({ type: `${who}-ask`, id: k, text }));
      const done = (k) => until(() => got.find((x) => x.type === who && x.id === k && x.done), `no answer ${k}`);
      const asked = (nth) => until(() => s.events.filter((e) => e[0] === `${who}-guests-ask` && !e[1].gone)[nth - 1], `not asked ${nth}`).then((e) => e[1]);
      const there = (f) => s.there('sh', '-c', `cat /srv/app/${f} 2>/dev/null || echo none`);
      await s.ask(`${who}-guests-model`, m.at, 'm', 'k');
      assert.equal((await s.ask(`${who}-guests`, true)).ready, true);
      await until(() => got.some((x) => x.type === `${who}-on` && x.on), 'the guests were not told');
      send(1, 'hello'); assert.equal((await done(1)).text, 'Hi there.');
      await s.ask(`${who}-guests-commands`, true);
      send(2, 'make it'); const first = await asked(1);
      assert.deepEqual([first.command, first.folder, first.server], ['uname > made.txt; echo printed', '/srv/app', id]);
      assert.equal(await there('made.txt'), 'none', 'not before the host has agreed');
      await s.ask(`${who}-guests-answer`, first.id, true);
      assert.equal((await done(2)).text, 'Made it.');
      assert.equal(await there('made.txt'), 'Linux');
      send(3, 'and this'); await s.ask(`${who}-guests-answer`, (await asked(2)).id, false);
      assert.equal((await done(3)).text, 'Then not.');
      assert.equal(await there('bad.txt'), 'none');
      await s.ask('collab-set-readonly', true); await wait(200);
      const before = m.seen.length;
      send(5, 'hello'); assert.equal((await done(5)).text, 'Only talk.');
      assert.deepEqual(m.seen[before].names, [], 'who may only read has no commands');
      await s.ask('collab-stop');
    })),
    all.test('guests of a project there talk to Codex, which runs here, and its commands there', { skip: !codexTest.installed && 'Codex is not installed' }, async (t) => {
      let n = 0;
      const direct = (command) => [{ type: 'function_call', id: `s${++n}`, call_id: `k${n}`, name: 'run_command', arguments: JSON.stringify({ command }) }];
      const m = await codexTest.model([[codexTest.say('Hi there.')], direct('uname > made.txt; echo printed'), [codexTest.say('Made it.')], direct('echo bad > bad.txt'), [codexTest.say('Then not.')], direct('sleep 60; echo bad > bad.txt'), [codexTest.say('Only talk.')], [codexTest.say('Again.')]]);
      t.after(m.close);
      const s = await server(t, undefined, { CODESEC_TEST_CODEX: `model = "gpt-6.3-astra"\nmodel_provider = "here"\nmodel_providers.here.name = "here"\nmodel_providers.here.base_url = "http://127.0.0.1:${m.port}/v1"\nmodel_providers.here.wire_api = "responses"\n` }, { collab: { approve: false } });
      const until = async (what, why) => { for (let i = 0; i < 400; i++) { const v = what(); if (v) return v; await wait(50); } throw new Error(why); };
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      const share = await s.ask('collab-start', { readOnly: false });
      const ws = new WebSocket(`ws://127.0.0.1:${share.port}/ws?token=${share.token}`), got = [];
      ws.onmessage = (e) => got.push(JSON.parse(e.data)); t.after(() => ws.close());
      assert.equal((await until(() => got.find((x) => x.type === 'hello'), 'no page')).codex, false, 'off until the host turns it on');
      const send = (k, text) => ws.send(JSON.stringify({ type: 'codex-ask', id: k, text }));
      const done = (k) => until(() => got.find((x) => x.type === 'codex' && x.id === k && x.done), `no answer ${k}`);
      const asked = (nth) => until(() => s.events.filter((e) => e[0] === 'codex-guests-ask' && !e[1].gone)[nth - 1], `not asked ${nth}`).then((e) => e[1]);
      const there = (f) => s.there('sh', '-c', `cat /srv/app/${f} 2>/dev/null || echo none`);
      assert.equal((await s.ask('codex-guests', true)).ready, true);
      await until(() => got.some((x) => x.type === 'codex-on' && x.on), 'the guests were not told');
      send(1, 'hello'); assert.equal((await done(1)).text, 'Hi there.');
      await s.ask('codex-guests-commands', true);
      send(2, 'make it'); const first = await asked(1);
      assert.deepEqual([first.command, first.folder, first.server], ['uname > made.txt; echo printed', '/srv/app', id]);
      assert.equal(await there('made.txt'), 'none', 'not before the host has agreed');
      await s.ask('codex-guests-answer', first.id, true);
      assert.equal((await done(2)).text, 'Made it.');
      assert.equal(await there('made.txt'), 'Linux');
      assert.match(JSON.stringify(m.seen[2].input), /exit code: 0[^]*printed/);
      assert.ok(got.some((x) => /^Codex runs: uname/.test(x.note || '')));
      send(3, 'and this'); await s.ask('codex-guests-answer', (await asked(2)).id, false);
      assert.equal((await done(3)).text, 'Then not.');
      // A guest who stops ends the command over there too.
      send(4, 'slow'); await s.ask('codex-guests-answer', (await asked(3)).id, true);
      await until(() => got.some((x) => x.id === 4 && x.state === 'running'), 'it did not run'); await wait(300);
      assert.match(await s.there('pgrep', '-f', 'sleep 60'), /\d/);
      ws.send(JSON.stringify({ type: 'codex-stop' })); await done(4);
      let left = true; for (let i = 0; i < 60 && left; i++) { await wait(100); left = (await s.there('sh', '-c', 'ps -C sleep -o stat=,args= || true')).split('\n').some((l) => /sleep 6[01]/.test(l) && !l.startsWith('Z')); } // Z: it ended, but nothing in this container collects it
      assert.ok(!left, `the command was not ended: ${await s.there('ps', '-ef')}`);
      // Who may only read is offered no commands.
      await s.ask('collab-set-readonly', true); await wait(200);
      const before = m.seen.length;
      send(5, 'hello'); assert.equal((await done(5)).text, 'Only talk.');
      assert.ok(!JSON.stringify(m.seen[before].input.filter((i) => i.type === 'additional_tools')).includes('run_command'));
      assert.equal(await there('bad.txt'), 'none');
      assert.equal(await s.there('sh', '-c', 'find / -name auth.json -path "*codex*" 2>/dev/null | wc -l'), '0', 'nothing of the sign-in is over there');
      await s.ask('codex-guests', false);
      await until(() => got.filter((x) => x.type === 'codex-on').at(-1).on === false, 'it stayed on');
      await s.ask('collab-stop');
    }),
    all.test('guests of a project there talk to Claude Code, which runs here, and its commands there', { skip: !claudeTest.installed && 'Claude Code is not installed' }, async (t) => {
      const { command } = claudeTest;
      const m = await claudeTest.model(['Hi there.', command('uname > made.txt; echo printed'), 'Made it.', command('echo bad > bad.txt'), 'Then not.', command('sleep 61; echo bad > bad.txt'), 'Only talk.']);
      t.after(m.close);
      const s = await server(t, undefined, { CODESEC_CLAUDE: claudeTest.program, CODESEC_TEST_CLAUDE: m.url }, { collab: { approve: false } });
      claudeTest.signIn(s.data);
      const until = async (what, why) => { for (let i = 0; i < 400; i++) { const v = what(); if (v) return v; await wait(50); } throw new Error(why); };
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      const share = await s.ask('collab-start', { readOnly: false });
      const ws = new WebSocket(`ws://127.0.0.1:${share.port}/ws?token=${share.token}`), got = [];
      ws.onmessage = (e) => got.push(JSON.parse(e.data)); t.after(() => ws.close());
      const hello = await until(() => got.find((x) => x.type === 'hello'), 'no page');
      assert.deepEqual([hello.claude, hello.codex], [false, false], 'off until the host turns it on');
      const send = (k, text) => ws.send(JSON.stringify({ type: 'claude-ask', id: k, text }));
      const done = (k) => until(() => got.find((x) => x.type === 'claude' && x.id === k && x.done), `no answer ${k}`);
      const asked = (nth) => until(() => s.events.filter((e) => e[0] === 'claude-guests-ask' && !e[1].gone)[nth - 1], `not asked ${nth}`).then((e) => e[1]);
      const there = (f) => s.there('sh', '-c', `cat /srv/app/${f} 2>/dev/null || echo none`);
      assert.equal((await s.ask('claude-guests', true)).ready, true);
      await until(() => got.some((x) => x.type === 'claude-on' && x.on), 'the guests were not told');
      assert.ok(!got.some((x) => x.type === 'codex-on' && x.on), 'only the one that was turned on');
      send(1, 'hello'); assert.equal((await done(1)).text, 'Hi there.');
      await s.ask('claude-guests-commands', true);
      send(2, 'make it'); const first = await asked(1);
      assert.deepEqual([first.command, first.folder, first.server], ['uname > made.txt; echo printed', '/srv/app', id]);
      assert.equal(await there('made.txt'), 'none', 'not before the host has agreed');
      await s.ask('claude-guests-answer', first.id, true);
      assert.equal((await done(2)).text, 'Made it.');
      assert.equal(await there('made.txt'), 'Linux');
      assert.match(JSON.stringify(m.seen[2].messages), /exit code: 0[^]*printed/);
      send(3, 'and this'); await s.ask('claude-guests-answer', (await asked(2)).id, false);
      assert.equal((await done(3)).text, 'Then not.');
      send(4, 'slow'); await s.ask('claude-guests-answer', (await asked(3)).id, true);
      await until(() => got.some((x) => x.id === 4 && x.state === 'running'), 'it did not run'); await wait(300);
      assert.match(await s.there('pgrep', '-f', 'sleep 61'), /\d/);
      ws.send(JSON.stringify({ type: 'claude-stop' })); await done(4);
      let left = true; for (let i = 0; i < 60 && left; i++) { await wait(100); left = (await s.there('sh', '-c', 'ps -C sleep -o stat=,args= || true')).split('\n').some((l) => /sleep 6[01]/.test(l) && !l.startsWith('Z')); }
      assert.ok(!left, 'the command was not ended');
      await s.ask('collab-set-readonly', true); await wait(200);
      const before = m.seen.length;
      send(5, 'hello'); assert.equal((await done(5)).text, 'Only talk.');
      assert.deepEqual(m.seen[before].tools || [], [], 'who may only read has no commands');
      assert.equal(await there('bad.txt'), 'none');
      assert.equal(await s.there('sh', '-c', 'grep -rls sk-ant-api03 /srv/app /home/me /tmp 2>/dev/null | wc -l'), '0', 'nothing of the sign-in is over there');
      await s.ask('claude-guests', false);
      await until(() => got.filter((x) => x.type === 'claude-on').at(-1).on === false, 'it stayed on');
      await s.ask('collab-stop');
    }),
    all.test('ports: a web server that is slow at first is opened here all the same', async (t) => {
      const s = await server(t);
      const { id } = await s.connect();
      await run('exec', '-d', '-u', 'me', s.id, 'node', '-e', "const t = Date.now(); require('http').createServer((q, r) => { if (Date.now() - t > 16000) r.end('built'); }).listen(7300, '127.0.0.1')");
      await s.r('ssh-open-folder', id, '/srv/app');
      let p;
      for (let i = 0; i < 1200 && !(p && p.url); i++) { await wait(50); p = ((await s.ask('ports-state')) || { list: [] }).list.find((x) => x.port === 7300); }
      assert.ok(p && p.url, JSON.stringify(p));
      assert.equal(await (await fetch(p.url)).text(), 'built');
    }),
    all.test('ports: web servers there can be opened here', async (t) => {
      const s = await server(t);
      const { id } = await s.connect();
      assert.equal(await s.ask('ports-state'), null);
      await s.r('ssh-open-folder', id, '/srv/app');
      const now = async (what, why) => { for (let i = 0; i < 200; i++) { const p = await s.ask('ports-state'); if (p && what(p.list, p)) return p.list; await wait(50); } throw new Error(`${why}: ${JSON.stringify(await s.ask('ports-state'))}`); };
      // The first port is taken here, so it gets another. The second only listens for "localhost" of IPv6. The third is no web server.
      const taken = require('http').createServer((_q, r) => r.end('here')).listen(0, '0.0.0.0');
      await new Promise((r) => taken.once('listening', r)); t.after(() => { taken.closeAllConnections(); taken.close(); });
      const web = taken.address().port;
      const six = 5000 + Math.floor(Math.random() * 2000) * 2, raw = six + 1; // not where the system gives out free ones
      const start = (code) => run('exec', '-d', '-u', 'me', s.id, 'node', '-e', code);
      await start(`require('http').createServer((q, r) => r.end('web ' + q.url)).listen(${web}, '127.0.0.1')`);
      await start(`require('http').createServer((q, r) => r.end('six')).listen(${six}, '::1')`);
      await start(`require('net').createServer((c) => c.on('data', (d) => c.end('echo ' + d))).listen(${raw})`);
      const list = await now((l) => l.length === 3 && l.filter((p) => p.url).length === 2, 'the ports');
      const at = (port) => list.find((p) => p.port === port);
      assert.notEqual(at(web).here, web);
      assert.equal(await (await fetch(`http://127.0.0.1:${web}/`)).text(), 'here', 'what had the port keeps it');
      assert.match(at(web).command, /^node -e /);
      assert.equal(await (await fetch(`http://127.0.0.1:${at(web).here}/x`)).text(), 'web /x');
      assert.equal(await (await fetch(`http://127.0.0.1:${at(six).here}/`)).text(), 'six');
      await wait(3500);
      assert.deepEqual([at(raw).web, at(raw).here], [false, null]);
      const { here } = (await s.ask('ports-forward', raw)).list.find((p) => p.port === raw);
      assert.equal(await new Promise((r) => { const c = require('net').connect(here, '127.0.0.1', () => c.write('hi')); c.on('data', (d) => r(String(d))); }), 'echo hi');
      const refused = (port) => assert.rejects(fetch(`http://127.0.0.1:${port}/`));
      await s.ask('ports-close', six); await refused(at(six).here);
      // One that ends is gone here too; and turned off, all of them are.
      await run('exec', s.id, 'pkill', '-f', `listen.${six}`);
      await now((l) => l.length === 2, 'the end of one');
      assert.deepEqual((await s.ask('ports-auto', false)), { on: false, known: true, server: id, list: [] });
      await refused(at(web).here); await wait(2500);
      await assert.rejects(s.there('pgrep', '-f', 'proc/net/tcp'), 'it stopped looking');
      await s.ask('ports-auto', true);
      await now((l) => l.some((p) => p.port === web && p.url), 'on again');
      await s.ask('open-path', s.root);
      for (let i = 0; i < 100 && await s.ask('ports-state'); i++) await wait(50);
      assert.equal(await s.ask('ports-state'), null);
      await assert.rejects(s.there('pgrep', '-f', 'proc/net/tcp'), 'nothing of it stays behind');
    }),
    all.test('a connection that breaks is made again', async (t) => {
      const s = await server(t);
      const { id } = await s.connect();
      await s.r('ssh-open-folder', id, '/srv/app');
      await s.until('scanned', 2);
      await s.there('pkill', '-f', 'codesec agent');
      for (let i = 0; i < 80 && !s.events.some((e) => e[0] === 'problem' && /lost/.test(e[1])); i++) await wait(50);
      assert.ok(s.events.some((e) => e[0] === 'problem' && /lost/.test(e[1])));
      assert.match(await s.ask('read', 'src/hi.js'), /ran in/);
      assert.equal(s.said().filter((x) => /password/i.test(x)).length, 0);
    }),
    all.test('a linked copy goes both ways and tells conflicts', async (t) => {
      const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codesec-home-'));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const s = await server(t, undefined, { home });
      const { id } = await s.connect();
      const got = await s.r('ssh-open-folder', id, '/srv/app', true);
      assert.deepEqual([got.downloaded, got.conflicts.length], [3, 0]);
      assert.ok(got.root.startsWith(home), got.root);
      await s.until('scanned', 2);
      assert.equal((await s.ask('ssh-link')).label, `${id}:/srv/app`);
      fs.writeFileSync(path.join(got.root, 'src/hi.js'), 'mine\n');
      assert.deepEqual(await s.ask('ssh-push', got.root, 'src/hi.js'), { uploaded: true });
      assert.equal(await s.there('cat', '/srv/app/src/hi.js'), 'mine');
      await s.there('sh', '-c', 'echo theirs-and-longer > /srv/app/src/hi.js');
      fs.writeFileSync(path.join(got.root, 'src/hi.js'), 'mine again\n');
      const again = await s.r('ssh-open-folder', id, '/srv/app', true);
      assert.deepEqual(again.conflicts, ['src/hi.js']);
      assert.equal(fs.readFileSync(path.join(got.root, 'src/hi.js'), 'utf8'), 'mine again\n');
      await s.ask('ssh-push', got.root, 'src/hi.js');
      assert.ok(s.said().some((x) => /is different on the server/.test(x)));
      fs.writeFileSync(path.join(got.root, 'more.txt'), 'x');
      assert.deepEqual(await s.ask('ssh-push-all'), { uploaded: 1, left: 0 });
    }),
    all.test('sends the open project, and uploads and downloads', async (t) => {
      const pick = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codesec-pick-'));
      t.after(() => fs.rmSync(pick, { recursive: true, force: true }));
      fs.writeFileSync(path.join(pick, 'up.bin'), Buffer.alloc(300000, 7));
      const s = await server(t, { 'a.js': '1;\n', 'b/c.js': '2;\n', 'node_modules/x/i.js': '3;' }, { CODESEC_PICK: pick });
      const { id } = await s.connect();
      const sent = await s.r('ssh-send-project', id, '/srv/app');
      assert.deepEqual([sent.uploaded, sent.target], [2, '/srv/app/project']);
      assert.equal(await s.there('sh', '-c', 'cd /srv/app/project && find . -type f | sort | tr "\\n" " "'), './a.js ./b/c.js');
      await s.r('ssh-upload', id, '/srv/app', 'files');
      assert.equal(await s.there('stat', '-c', '%s', '/srv/app/up.bin'), '300000');
      const down = await s.r('ssh-download', id, '/srv/app', 'project');
      assert.equal(fs.readFileSync(path.join(down.target, 'b/c.js'), 'utf8'), '2;\n');
    }),
    all.test('the container itself, through docker', async (t) => {
      const s = await server(t);
      const { items } = await s.r('ct-list');
      const mine = items.find((i) => s.id.startsWith(i.id));
      assert.ok(mine && mine.running, JSON.stringify(items));
      const at = await s.r('ct-connect', mine);
      assert.equal(at.container, true);
      const { entries } = await s.r('ssh-list', at.id, '/srv/app');
      assert.deepEqual(entries.map((e) => e.name), ['src', 'bad.js', 'package.json']);
      await s.r('ssh-open-folder', at.id, '/srv/app');
      const scanned = await s.until('scanned', 2);
      assert.ok(scanned.results.some((x) => x.file === 'bad.js'));
      await s.ask('create-file', "it's new.txt");
      assert.equal(await s.there('ls', '/srv/app'), "bad.js\nit's new.txt\npackage.json\nsrc");
      // Its ports, also those that only listen for "localhost" of IPv6.
      for (const [port, host] of [[7101, '127.0.0.1'], [7102, '::1']]) await run('exec', '-d', '-u', 'me', s.id, 'node', '-e', `require('http').createServer((q, r) => r.end('from ${port}')).listen(${port}, '${host}')`);
      let list = [];
      for (let i = 0; i < 300 && list.filter((p) => p.url).length < 2; i++) { await wait(50); ({ list } = await s.ask('ports-state')); }
      for (const p of list) assert.equal(await (await fetch(`http://127.0.0.1:${p.here}/`)).text(), `from ${p.port}`);
      assert.equal(list.length, 2, JSON.stringify(list));
    }),
  ]);
});
