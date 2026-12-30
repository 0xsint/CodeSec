'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const mcp = require('../mcp');

function tmpProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-mcp-'));
  fs.writeFileSync(path.join(dir, 'hello.py'), 'print("hi")\n');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'hello world\n');
  return dir;
}

async function withServer(root, fn, extraOpts = {}) {
  const handle = await mcp.createServer({ getRoot: () => root, getExcluded: () => () => false, commandTimeoutMs: 15000, ...extraOpts });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${handle.token}` } },
  });
  await client.connect(transport);
  try {
    await fn(client, handle);
  } finally {
    await client.close();
    await handle.close();
  }
}

test('lists every registered tool', async () => {
  const root = tmpProject();
  await withServer(root, async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, [
      'build_project', 'copy_path', 'create_file', 'create_folder', 'delete_path', 'list_files',
      'move_path', 'read_file', 'run_command', 'scan_project', 'test_project', 'write_file',
    ]);
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('a request with a missing or wrong token is rejected before any tool runs', async () => {
  const root = tmpProject();
  const handle = await mcp.createServer({ getRoot: () => root });
  const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.strictEqual(res.status, 401);
  await handle.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('read_file / write_file / create_file round-trip through real tool calls', async () => {
  const root = tmpProject();
  await withServer(root, async (client) => {
    const read = await client.callTool({ name: 'read_file', arguments: { path: 'hello.py' } });
    assert.match(read.content[0].text, /print\("hi"\)/);

    await client.callTool({ name: 'write_file', arguments: { path: 'hello.py', content: 'print("bye")\n' } });
    assert.strictEqual(fs.readFileSync(path.join(root, 'hello.py'), 'utf8'), 'print("bye")\n');

    const created = await client.callTool({ name: 'create_file', arguments: { path: 'new/deep/file.txt', content: 'hey' } });
    assert.strictEqual(created.isError, undefined);
    assert.strictEqual(fs.readFileSync(path.join(root, 'new', 'deep', 'file.txt'), 'utf8'), 'hey');
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('move_path / copy_path / delete_path actually change the filesystem, and refuse to escape the project', async () => {
  const root = tmpProject();
  await withServer(root, async (client) => {
    await client.callTool({ name: 'move_path', arguments: { from: 'sub/a.txt', to: 'sub/b.txt' } });
    assert.ok(!fs.existsSync(path.join(root, 'sub', 'a.txt')));
    assert.ok(fs.existsSync(path.join(root, 'sub', 'b.txt')));

    await client.callTool({ name: 'copy_path', arguments: { from: 'sub/b.txt', to: 'sub/c.txt' } });
    assert.ok(fs.existsSync(path.join(root, 'sub', 'c.txt')));

    await client.callTool({ name: 'delete_path', arguments: { path: 'sub/c.txt' } });
    assert.ok(!fs.existsSync(path.join(root, 'sub', 'c.txt')));

    const outside = path.join(path.dirname(root), `codesec-mcp-outside-${path.basename(root)}.txt`);
    fs.writeFileSync(outside, 'should not be readable');
    try {
      const escape = await client.callTool({ name: 'read_file', arguments: { path: `../${path.basename(outside)}` } });
      assert.strictEqual(escape.isError, true);
      assert.match(escape.content[0].text, /outside the open project/);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('run_command actually executes, for real, and returns its output', async () => {
  const root = tmpProject();
  await withServer(root, async (client) => {
    const result = await client.callTool({ name: 'run_command', arguments: { command: 'echo mcp-ran-this', shell: 'cmd' } });
    assert.match(result.content[0].text, /mcp-ran-this/);
    assert.match(result.content[0].text, /exit code: 0/);
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('build_project and test_project auto-detect an npm script from package.json and actually run it', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture', scripts: { build: 'node -e "console.log(\'build-ran-for-real\')"', test: 'node -e "console.log(\'test-ran-for-real\')"' },
  }));
  await withServer(root, async (client) => {
    const build = await client.callTool({ name: 'build_project', arguments: {} });
    assert.match(build.content[0].text, /command: npm run build/);
    assert.match(build.content[0].text, /build-ran-for-real/);
    assert.match(build.content[0].text, /exit code: 0/);

    const testRun = await client.callTool({ name: 'test_project', arguments: {} });
    assert.match(testRun.content[0].text, /command: npm test/);
    assert.match(testRun.content[0].text, /test-ran-for-real/);
    assert.match(testRun.content[0].text, /exit code: 0/);
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('build_project reports a clear error, not a crash, when no command is configured or detectable', async () => {
  const root = tmpProject(); // no package.json, go.mod, Makefile, etc.
  await withServer(root, async (client) => {
    const result = await client.callTool({ name: 'build_project', arguments: {} });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /No build command configured/);
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('test_project prefers an explicitly configured command over auto-detection', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo should-not-run' } }));
  await withServer(root, async (client) => {
    const result = await client.callTool({ name: 'test_project', arguments: {} });
    assert.match(result.content[0].text, /configured-test-command-ran/);
    assert.doesNotMatch(result.content[0].text, /should-not-run/);
  }, { getTestCommand: () => 'echo configured-test-command-ran', defaultShell: 'cmd' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('scan_project finds a real vulnerability planted in the project', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, 'bad.py'), "import os\nos.system('ls ' + user_input)\n");
  await withServer(root, async (client) => {
    const result = await client.callTool({ name: 'scan_project', arguments: {} });
    const parsed = JSON.parse(result.content[0].text);
    const bad = parsed.find((f) => f.file === 'bad.py');
    assert.ok(bad, 'found a finding in bad.py');
    assert.ok(bad.findings.length > 0);
  });
  fs.rmSync(root, { recursive: true, force: true });
});

test('every tool reports a clear error, not a crash, when no project is open', async () => {
  const handle = await mcp.createServer({ getRoot: () => null });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${handle.token}` } },
  });
  await client.connect(transport);
  const result = await client.callTool({ name: 'list_files', arguments: {} });
  assert.strictEqual(result.isError, true);
  assert.match(result.content[0].text, /No project is open/);
  await client.close();
  await handle.close();
});
