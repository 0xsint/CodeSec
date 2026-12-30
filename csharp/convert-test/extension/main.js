// What the converter is tried with: ../run.js runs this as it is and as C#, and both have to say the same.
const vscode = require('vscode');
const tests = {
  basics: require('./lib/basics'),
  functions: require('./lib/functions'),
  classes: require('./lib/classes'),
  builtins: require('./lib/builtins'),
  later: require('./lib/later'),
  node: require('./lib/node'),
  kept: require('./lib/kept'),
  old: require('./lib/old'),
};

exports.run = async (name) => {
  const out = [];
  const say = (...a) => out.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? String(x))).join(' '));
  try { await tests[name](say); } catch (e) { say('threw', e.name, e.message); }
  return out;
};

class Item extends vscode.TreeItem {
  constructor(label, children = []) {
    super(label, children.length ? 1 : 0);
    this.children = children;
    this.contextValue = 'item';
  }
  get size() { return this.children.length; }
}

class Provider {
  #changed = new vscode.EventEmitter();
  onDidChangeTreeData = this.#changed.event;
  constructor() { this.items = [new Item('a', [new Item('a1'), new Item('a2')]), new Item('b')]; }
  getTreeItem(e) { return e; }
  getChildren(e) { return e ? e.children : this.items; }
  add(label) { this.items.push(new Item(label)); this.#changed.fire(undefined); }
}

let provider;
exports.activate = function activate(context) {
  provider = new Provider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('items', provider),
    vscode.commands.registerCommand('test.add', (label) => { provider.add(label); return provider.items.length; }),
    vscode.commands.registerCommand('test.pick', async () => {
      const list = [{ label: 'one', id: 1 }, { label: 'two', id: 2 }];
      const got = await vscode.window.showQuickPick(list, { placeHolder: 'which?' });
      return [got === list[1], got.id, got?.nothing?.at.all];
    }),
    vscode.commands.registerCommand('test.fail', async () => { throw new TypeError('on purpose'); }),
  );
  return { version: 3, provider };
};
exports.deactivate = () => { provider = undefined; };
