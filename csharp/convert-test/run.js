'use strict';
// Converts ./extension to C#, and checks that it does the same as the JavaScript it was made from.
//   dotnet build csharp/CodeSec.Cli -c Release && node csharp/convert-test/run.js [folder that is converted already]
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

/* As much of VS Code as the test extension uses. */
const commands = new Map();
const trees = new Map();
class EventEmitter { #l = new Set(); event = (f) => { this.#l.add(f); return { dispose: () => this.#l.delete(f) }; }; fire(v) { for (const f of this.#l) f(v); } }
class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
const vscode = {
  EventEmitter, TreeItem,
  window: { registerTreeDataProvider: (id, p) => { trees.set(id, p); return { dispose() {} }; }, showQuickPick: async (items, o) => (o.placeHolder === 'which?' ? items[1] : undefined) },
  commands: { registerCommand: (id, f) => { commands.set(id, f); return { dispose: () => commands.delete(id) }; } },
};
const load = Module._load;
Module._load = function (name, ...rest) { return name === 'vscode' ? vscode : load.call(this, name, ...rest); };

// A group that never ends is a mistake as well, and must not keep the others from being tried.
const within = (p, what) => { let t; return Promise.race([p, new Promise((_ok, no) => { t = setTimeout(() => no(new Error(`${what} did not end`)), 8000); })]).finally(() => clearTimeout(t)); };

async function all(folder) {
  const ext = require(path.join(folder, require(path.join(folder, 'package.json')).main));
  const out = {};
  await Promise.all(['basics', 'functions', 'classes', 'builtins', 'later', 'node', 'kept', 'old'].map(async (t) => { out[t] = await within(ext.run(t), t).then((l) => [...l], (err) => [err.message]); }));
  const context = { subscriptions: [] };
  const api = await ext.activate(context);
  const tree = trees.get('items');
  let changes = 0;
  tree.onDidChangeTreeData(() => changes++);
  const show = async (e) => Promise.all([...await tree.getChildren(e)].map(async (x) => { const i = await tree.getTreeItem(x); return [i.label, i.collapsibleState, i.contextValue, i.size, i instanceof TreeItem, i === x, await show(x)]; }));
  out.vscode = [JSON.stringify(await within((async () => [api.version, api.provider === tree, context.subscriptions.length, await show(), await commands.get('test.add')('new'), changes, (await show()).length, await commands.get('test.pick')(), await commands.get('test.fail')().catch((e) => [e.name, e.message, e instanceof Error])])(), 'vscode').catch((err) => err.message))];
  ext.deactivate();
  return out;
}

(async () => {
  const from = path.join(__dirname, 'extension');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-'));
  let failed = 0;
  try {
    const to = process.argv[2] || path.join(temp, 'out');
    if (!process.argv[2]) console.log(cp.execFileSync('dotnet', [path.join(__dirname, '..', 'CodeSec.Cli', 'bin', 'Release', 'net11.0', 'codesec.dll'), 'convert', from, to], { encoding: 'utf8' }));
    const [want, got] = [await all(from), await all(to)];
    for (const [name, lines] of Object.entries(want)) {
      let wrong = 0;
      for (let i = 0; i < Math.max(lines.length, got[name].length); i++) if (lines[i] !== got[name][i]) { if (wrong++ < 4) console.log(`${name} ${i + 1}\n  js: ${lines[i]}\n  c#: ${got[name][i]}`); }
      failed += wrong;
      console.log(`${wrong ? 'WRONG' : 'ok   '} ${name}: ${lines.length} lines`);
    }
  } finally {
    process.on('exit', () => { for (let i = 0; i < 20; i++) try { fs.rmSync(temp, { recursive: true, force: true }); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } });
    process.exit(failed ? 1 : 0);
  }
})().catch((err) => { console.error(err.stdout || '', err.stderr || err); process.exitCode = 1; });
