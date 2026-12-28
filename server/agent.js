'use strict';
// CodeSec's backend on an SSH server or in a container. The app (remote.js) starts it with
// `codesec agent` and talks to it over stdin and stdout, one JSON message per line, so it
// opens no port and ends with the connection. It can do what the user signed in as can.
const { createBackend } = require('../backend');
const shellrun = require('../shellrun');
const { merge, DEFAULTS } = require('../settings');

function serve(input, output) {
  let settings = DEFAULTS;
  let backend = null;
  let nextAsk = 1;
  const asked = new Map(); // question id -> resolve
  const tell = (message) => { output.write(`${JSON.stringify(message)}\n`); };
  const ask = (what) => (...args) => new Promise((resolve) => {
    const id = nextAsk++;
    asked.set(id, resolve);
    tell({ ask: id, what, args });
  });
  const send = (event, data) => tell({ event, data });

  function start(m) {
    settings = merge(DEFAULTS, m.settings);
    backend = createBackend({
      server: true, send, features: m.features, getSettings: () => settings,
      ui: { ask: ask('ask'), saveShared: ask('saveShared'), githubCode: (code) => send('github-code', code) },
    });
    if (m.root) backend.openTarget(m.root);
  }

  async function handle(m) {
    if (m.start) return start(m.start);
    if (m.settings) { settings = merge(DEFAULTS, m.settings); return undefined; }
    if (m.answer) { const resolve = asked.get(m.answer); asked.delete(m.answer); if (resolve) resolve(m.value); return undefined; }
    try { tell({ id: m.id, value: await backend.invoke(m.call, ...m.args) }); } catch (err) { tell({ id: m.id, error: String((err && err.message) || err) }); }
    return undefined;
  }

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    if (backend) backend.close();
    shellrun.stopAll();
    setTimeout(() => process.exit(0), 200); // lets what was stopped go first
  }

  let rest = '';
  input.setEncoding('utf8');
  input.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    for (const line of lines) if (line) handle(JSON.parse(line)).catch((err) => send('problem', err.message));
  });
  input.on('end', stop);
  input.on('close', stop);
  output.on('error', stop);
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, stop);
  process.on('uncaughtException', (err) => { if (!stopping) send('problem', `CodeSec on the server: ${err.message}`); });
  tell({ ready: 'codesec-agent' });
}

module.exports = { serve };
