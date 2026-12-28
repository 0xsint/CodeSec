'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { start, startPage } = require('../vscode-host');

const APP = path.join(__dirname, '..');
const get = (port, url) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: url }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));

test('the extension server wants its token, the page server keeps to its folder, and both stop', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-vscode-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const pages = await startPage({ dir: APP, port: 0 });
  t.after(() => pages.close());
  const host = await start({ home: path.join(APP, 'vscode-server'), data });
  t.after(host.stop);
  const page = Number(new URL(pages.origin).port);
  const { token } = host;
  const server = Number(host.authority.split(':')[1]);
  assert.deepEqual(JSON.parse(decodeURIComponent(pages.url(host, 'C:\\work').split('#')[1])).authority, host.authority);
  assert.equal(await get(page, '/index.html'), 200);
  for (const url of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/..%2fpackage.json', '/%2e%2e%5cvscode-ui-dist-other/x', '/%00', '/nothing']) assert.notEqual(await get(page, url), 200, url);
  const file = `/vscode-remote-resource?path=${encodeURIComponent(`/${path.join(APP, 'package.json').replace(/\\/g, '/')}`)}`;
  assert.equal(await get(server, file), 403);
  assert.equal(await get(server, `${file}&tkn=${token}`), 200);
  assert.deepEqual(fs.readdirSync(data).filter((f) => f.startsWith('token-')), []);
  host.stop();
  pages.close();
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(get(server, '/version'));
  await assert.rejects(get(page, '/index.html'));
});

test('folders whose name starts with a digit can be watched on Windows', () => {
  // The change scripts/vscode.js makes.
  assert.match(fs.readFileSync(path.join(APP, 'vscode-server/node_modules/@parcel/watcher/wrapper.js'), 'utf8'), /value\.replace\(\/\\\\\/g, '\/'\)/);
});
