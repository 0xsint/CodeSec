'use strict';
// Runs language servers for the editor and talks the Language Server Protocol with them:
// completion with automatic imports, hover, signatures, go to definition, quick fixes, problems.
//
// TypeScript/JavaScript and Python servers come with CodeSec; others are used when they are
// installed. Each starts when a file of its language is first opened, and ends with the project.
//
// The open project may be hostile. Servers must not run its code just because a file was opened:
// they are started by full path from a folder outside the project, get options that turn off
// whatever would run project code, and one that cannot do without (`runsProject`) waits until
// the user agrees.
//
// Kept free of Electron so it is testable.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { which } = require('./lint-tools');

const windows = process.platform === 'win32';
const unpacked = (p) => p.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

/* ---------------- the servers ---------------- */

/** A file of a package that comes with CodeSec, or null. */
function bundled(pkg, file) {
  try {
    const full = unpacked(path.join(path.dirname(require.resolve(`${pkg}/package.json`)), file));
    return isFile(full) ? full : null;
  } catch { return null; }
}
/** A script of a package installed with `npm install -g`. */
function npmGlobal(script) {
  for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const base of [path.join(dir, 'node_modules'), path.join(dir, '..', 'lib', 'node_modules')]) if (isFile(path.join(base, script))) return path.join(base, script);
  }
  return null;
}
/** A file of an extension installed in VS Code; the newest version of it. */
function fromVsCode(prefix, file) {
  const dir = path.join(os.homedir(), '.vscode', 'extensions');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith(`${prefix}-`)); } catch { /* no VS Code */ }
  names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  return names.map((n) => path.join(dir, n, file)).find(isFile) || null;
}
const exe = (name) => (windows ? `${name}.exe` : name);
const native = (file, args = []) => file && { file, args };
/** Electron is Node too, so nobody has to install that. */
const script = (file, args = []) => file && { file: process.execPath, args: [file, ...args], env: { ELECTRON_RUN_AS_NODE: '1' } };

/** The packages of the project's virtual environment. Its own python is not run to find them. */
function sitePackages(root) {
  const found = [];
  for (const venv of ['.venv', 'venv', 'env']) {
    found.push(path.join(root, venv, 'Lib', 'site-packages'));
    try { for (const v of fs.readdirSync(path.join(root, venv, 'lib'))) found.push(path.join(root, venv, 'lib', v, 'site-packages')); } catch { /* none */ }
  }
  return [...new Set(found)].filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

const PYTHON_FILES = 1000;
const SERVERS = [
  {
    id: 'typescript', name: 'TypeScript', languages: ['javascript', 'typescript', 'javascriptreact', 'typescriptreact'],
    find() {
      const name = `typescript-${process.platform}-${process.arch}`;
      const file = path.join('lib', exe('tsc'));
      // Installed, it is beside the app: the packager leaves .d.ts files, which it needs, out of node_modules.
      const beside = path.join(process.resourcesPath || '', 'typescript', name, file);
      return native(process.resourcesPath && isFile(beside) ? beside : bundled(`@typescript/${name}`, file), ['--lsp', '--stdio']);
    },
    opens: { '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact' },
    // By itself it would download type packages, and so tell npm what the project uses.
    config: () => ({ 'js/ts': { tsserver: { automaticTypeAcquisition: { enabled: false } } } }),
    init: { runExternalCode: false, disableAutomaticTypeAcquisition: true },
  },
  {
    id: 'python', name: 'Pyright', languages: ['python'],
    find: () => script(bundled('pyright', 'langserver.index.js'), ['--stdio']),
    config: (root, files) => ({
      python: {
        ...(which('python3') || which('python') ? { pythonPath: which('python3') || which('python') } : {}),
        analysis: {
          autoImportCompletions: true, autoSearchPaths: true, useLibraryCodeForTypes: true, typeCheckingMode: 'off',
          // It offers imports only from files it went through, so let it, unless there are very many.
          diagnosticMode: root && files((rel) => /\.py$/i.test(rel), PYTHON_FILES + 1).length <= PYTHON_FILES ? 'workspace' : 'openFilesOnly',
          diagnosticSeverityOverrides: { reportMissingModuleSource: 'none', reportMissingImports: 'warning' },
          extraPaths: root ? sitePackages(root) : [],
        },
      },
      pyright: { disableOrganizeImports: true },
    }),
  },
  { id: 'cpp', name: 'clangd', languages: ['c', 'cpp'], find: () => native(which('clangd')), hint: 'install clangd (clangd.llvm.org)' },
  { id: 'go', name: 'gopls', languages: ['go'], find: () => native(which('gopls') || [path.join(os.homedir(), 'go', 'bin', exe('gopls'))].find(isFile)), env: { GOTOOLCHAIN: 'local', GOPROXY: 'off' }, hint: 'run: go install golang.org/x/tools/gopls@latest' },
  {
    id: 'php', name: 'Intelephense', languages: ['php'], hint: 'run: npm install -g intelephense',
    find: () => script(npmGlobal(path.join('intelephense', 'lib', 'intelephense.js')) || fromVsCode('bmewburn.vscode-intelephense-client', path.join('node_modules', 'intelephense', 'lib', 'intelephense.js')), ['--stdio']),
  },
  { id: 'lua', name: 'Lua', languages: ['lua'], find: () => native(which('lua-language-server') || fromVsCode('sumneko.lua', path.join('server', 'bin', exe('lua-language-server')))), hint: 'install lua-language-server (luals.github.io)' },
  { id: 'shell', name: 'Bash', languages: ['shell', 'shellscript'], find: () => script(npmGlobal(path.join('bash-language-server', 'out', 'cli.js')), ['start']), hint: 'run: npm install -g bash-language-server' },
  {
    // cargo runs the compiler and toolchain that the project names
    id: 'rust', name: 'rust-analyzer', languages: ['rust'], runsProject: true, hint: 'run: rustup component add rust-analyzer',
    find: () => native(which('rust-analyzer') || fromVsCode('rust-lang.rust-analyzer', path.join('server', exe('rust-analyzer')))),
    init: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false },
  },
];

/* ---------------- one connection ---------------- */

const CAPABILITIES = {
  general: { positionEncodings: ['utf-16'] },
  workspace: { diagnostics: { refreshSupport: true }, configuration: true, workspaceFolders: true, didChangeConfiguration: {} }, // no file watching, so that the servers do it themselves
  textDocument: {
    synchronization: { didSave: true },
    completion: {
      contextSupport: true,
      completionItem: { snippetSupport: true, commitCharactersSupport: true, documentationFormat: ['markdown', 'plaintext'], deprecatedSupport: true, insertReplaceSupport: true, labelDetailsSupport: true, resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] } },
      completionList: { itemDefaults: ['commitCharacters', 'editRange', 'insertTextFormat', 'data'] },
    },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    signatureHelp: { contextSupport: true, signatureInformation: { documentationFormat: ['markdown', 'plaintext'], activeParameterSupport: true, parameterInformation: { labelOffsetSupport: true } } },
    definition: { linkSupport: true },
    codeAction: { isPreferredSupport: true, dataSupport: true, resolveSupport: { properties: ['edit'] }, codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } } },
    publishDiagnostics: { tagSupport: { valueSet: [1, 2] }, codeDescriptionSupport: false },
  },
};

const REQUESTS = {
  completion: 'textDocument/completion', resolveCompletion: 'completionItem/resolve',
  hover: 'textDocument/hover', signature: 'textDocument/signatureHelp', definition: 'textDocument/definition',
  codeAction: 'textDocument/codeAction', resolveCodeAction: 'codeAction/resolve',
};

/** Splits what a server writes into messages. */
function reader(onMessage) {
  let rest = Buffer.alloc(0);
  let chunks = [];
  let need = 0; // bytes before it is worth looking again; big answers come in many pieces
  let have = 0;
  return (chunk) => {
    chunks.push(chunk);
    have += chunk.length;
    if (have < need) return;
    rest = Buffer.concat([rest, ...chunks]);
    chunks = [];
    for (;;) {
      const head = rest.indexOf('\r\n\r\n');
      if (head < 0) { need = 0; break; }
      const size = Number((/content-length:\s*(\d+)/i.exec(rest.toString('latin1', 0, head)) || [])[1]);
      if (!Number.isFinite(size)) throw new Error('not a language server');
      if (rest.length < head + 4 + size) { need = head + 4 + size - rest.length; break; }
      const body = rest.toString('utf8', head + 4, head + 4 + size);
      rest = rest.subarray(head + 4 + size);
      onMessage(JSON.parse(body));
    }
    have = 0;
  };
}

/** Starts a server. `root` is null when a single file is open: then it must not go through the folder around it. */
function connect({ spec, program, root, files, onDiagnostics, onStale, onExit }) {
  const child = cp.spawn(program.file, program.args, { cwd: os.tmpdir(), env: { ...process.env, ...spec.env, ...program.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map(); // id -> { resolve, reject }
  let nextId = 1;
  let ended = false;
  let capabilities = {};
  const config = spec.config ? spec.config(root, files) : {};
  const folders = root ? [{ uri: pathToFileURL(root).href, name: path.basename(root) || root }] : null;

  const write = (message) => {
    if (ended) return;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
  };
  const notify = (method, params) => write({ method, params });
  function request(method, params, signal) {
    if (ended) return Promise.reject(new Error('The language server stopped.'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      if (signal) signal.addEventListener('abort', () => { if (waiting.delete(id)) { notify('$/cancelRequest', { id }); resolve(null); } }, { once: true });
      write({ id, method, params });
    });
  }

  /** What a server may ask of the editor. Nothing here changes files or answers questions for the user. */
  function answer(method, params) {
    if (method === 'workspace/configuration') return ((params && params.items) || []).map(({ section }) => { const v = section ? section.split('.').reduce((o, k) => (o == null ? o : o[k]), config) : config; return v === undefined ? null : v; });
    if (method === 'workspace/diagnostic/refresh') onStale();
    if (method === 'workspace/applyEdit') return { applied: false };
    if (method === 'workspace/workspaceFolders') return folders;
    return null;
  }
  function end(code) {
    if (ended) return;
    ended = true;
    for (const { reject } of waiting.values()) reject(new Error('The language server stopped.'));
    waiting.clear();
    onExit(code);
  }

  const read = reader((m) => {
    if (m.method && m.id !== undefined) write({ id: m.id, result: answer(m.method, m.params) });
    else if (m.method === 'textDocument/publishDiagnostics') onDiagnostics(m.params);
    else if (m.id !== undefined && waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
    }
  });
  child.stdout.on('data', (d) => { try { read(d); } catch { child.kill(); } });
  child.stdin.on('error', () => { /* 'exit' reports it */ });
  child.on('error', () => end(null));
  child.on('exit', end);

  const ready = request('initialize', {
    processId: process.pid, clientInfo: { name: 'editor' }, rootUri: folders && folders[0].uri, workspaceFolders: folders,
    capabilities: CAPABILITIES, initializationOptions: spec.init || {},
  }).then((result) => {
    capabilities = (result && result.capabilities) || {};
    notify('initialized', {});
    notify('workspace/didChangeConfiguration', { settings: config });
    return capabilities;
  });
  ready.catch(() => { /* the caller hears of it through onExit too */ });

  return {
    ready, request, notify,
    get capabilities() { return capabilities; },
    stop() {
      if (ended) return;
      ended = true; // first: its exit is not a crash
      for (const { resolve } of waiting.values()) resolve(null);
      waiting.clear();
      child.kill();
    },
  };
}

/* ---------------- all of them, for one project ---------------- */

const MAX_TEXT = 2e6; // characters; longer files get no language server
const OTHERS = { files: 400, size: 200e3, total: 8e6 }; // see fill()

/**
 * `where()` gives { root, only } of the open project on this computer, or null.
 * `fileOf(rel)` gives the full path of a file shown in a tab, or null when it is not on this computer.
 * `files(filter, max)` gives the project's files, as tab names.
 * `relOf(full)` gives { rel } or { outside } for a file a server names.
 * onDiagnostics gets (rel, list); onState gets { language ids, name, state, hint }.
 */
function createLsp({ where, fileOf, relOf, files = () => [], onDiagnostics = () => {}, onState = () => {}, enabled = () => true, servers = SERVERS }) {
  const running = new Map(); // server id -> { spec, link, state, crashes }
  const docs = new Map();    // rel -> { uri, spec, language, version, text }
  const agreed = new Set();  // servers the user let run code of this project
  const specFor = (language) => servers.find((s) => s.languages.includes(language));
  const stateOf = (spec, state) => ({ id: spec.id, name: spec.name, languages: spec.languages, state, hint: state === 'missing' ? spec.hint || '' : '' });

  const didOpen = (link, d) => link.notify('textDocument/didOpen', { textDocument: { uri: d.uri, languageId: d.language, version: d.version, text: d.text } });
  const didClose = (link, d) => link.notify('textDocument/didClose', { textDocument: { uri: d.uri } });
  function opened(entry, rel, d) {
    if (entry.others.has(rel)) { didClose(entry.link, d); entry.others.delete(rel); } // it was open as one of the project's other files
    didOpen(entry.link, d);
  }
  const relFor = (uri) => { const key = sameUri(uri); for (const [rel, d] of docs) if (sameUri(d.uri) === key) return rel; return null; };

  function start(spec) {
    const now = running.get(spec.id);
    if (now) return now;
    const entry = { spec, link: null, state: 'missing', crashes: 0, others: new Map(), filling: null, pulls: new Map() };
    running.set(spec.id, entry);
    if (spec.runsProject && !agreed.has(spec.id)) entry.state = spec.find() ? 'ask' : 'missing';
    else launch(entry);
    onState(stateOf(spec, entry.state));
    return entry;
  }
  function launch(entry) {
    const { spec } = entry;
    entry.others.clear();
    const program = spec.find();
    if (!program) { entry.state = 'missing'; return; }
    entry.state = 'starting';
    const { root, only } = where();
    let link;
    try {
      link = connect({
        spec, program, root: only ? null : root, files,
        onDiagnostics: ({ uri, diagnostics }) => { const rel = relFor(uri); if (rel && entry.link === link) onDiagnostics(rel, spec.id, diagnostics || []); },
        onStale: () => { if (entry.link === link) pullAll(entry); },
        onExit: () => {
          if (entry.link !== link) return;
          entry.link = null;
          entry.state = 'failed';
          for (const [rel, d] of docs) if (d.spec === spec) onDiagnostics(rel, spec.id, []);
          // Once more, in case it was a hiccup; a server that keeps ending stays off.
          if (entry.crashes++ < 2) setTimeout(() => { if (running.get(spec.id) === entry && !entry.link && enabled()) { launch(entry); onState(stateOf(spec, entry.state)); } }, 1000 * entry.crashes).unref();
          onState(stateOf(spec, entry.state));
        },
      });
    } catch { entry.state = 'failed'; return; }
    entry.link = link;
    link.ready.then(() => {
      if (entry.link !== link) return;
      entry.state = 'ready';
      for (const [rel, d] of docs) if (d.spec === spec) opened(entry, rel, d);
      pullAll(entry);
      fill(entry)
      onState(stateOf(spec, 'ready'));
    }, () => {});
  }

  /** TypeScript's server only tells a file's problems when asked. */
  async function pull(entry, rel) {
    const { link } = entry;
    const d = docs.get(rel);
    if (!d || !link || !link.capabilities.diagnosticProvider) return;
    if (entry.pulls.has(rel)) entry.pulls.get(rel).abort();
    const abort = new AbortController();
    entry.pulls.set(rel, abort);
    const { version } = d;
    const report = await link.request('textDocument/diagnostic', { textDocument: { uri: d.uri } }, abort.signal).catch(() => null);
    if (entry.pulls.get(rel) === abort) entry.pulls.delete(rel);
    if (report && report.items && docs.get(rel) === d && d.version === version && entry.link === link) onDiagnostics(rel, entry.spec.id, report.items);
  }
  const pullAll = (entry) => { for (const [rel, d] of docs) if (d.spec === entry.spec) pull(entry, rel); };

  /** Tells the server what a tab holds now. Resolves with the state of its language's server, or null when there is none to have. */
  function sync(rel, language, text) {
    const spec = specFor(language);
    if (spec && spec.opens) language = spec.opens[path.extname(rel).toLowerCase()] || language; // the editor does not tell .tsx from .ts
    const full = spec && enabled() && where() ? fileOf(rel) : null;
    if (!full || text.length > MAX_TEXT) { close(rel); return null; }
    let d = docs.get(rel);
    if (d && (d.spec !== spec || d.language !== language)) { close(rel); d = null; }
    const entry = start(spec);
    const live = entry.state === 'ready';
    if (!d) {
      d = { uri: pathToFileURL(full).href, spec, language, version: 1, text };
      docs.set(rel, d);
      if (live) opened(entry, rel, d);
    } else if (d.text !== text) {
      d.text = text;
      d.version++;
      if (live) entry.link.notify('textDocument/didChange', { textDocument: { uri: d.uri, version: d.version }, contentChanges: [{ text }] });
    } else return stateOf(spec, entry.state);
    if (live) pull(entry, rel);
    return stateOf(spec, entry.state);
  }
  function close(rel) {
    const d = docs.get(rel);
    if (!d) return;
    docs.delete(rel);
    const entry = running.get(d.spec.id);
    if (entry && entry.state === 'ready') { didClose(entry.link, d); fill(entry); }
  }

  /**
   * TypeScript only offers imports from files it knows. Without a tsconfig.json or jsconfig.json
   * that is just the open ones, so the project's other files are opened here as well.
   */
  async function fill(entry) {
    const { spec, link } = entry;
    const { root, only } = where() || {};
    if (!spec.opens || !root || only || ['tsconfig.json', 'jsconfig.json'].some((f) => isFile(path.join(root, f)))) return;
    const mine = entry.filling = {}; // a newer call takes over
    const current = () => entry.filling === mine && entry.link === link && entry.state === 'ready';
    const names = files((rel) => spec.opens[path.extname(rel).toLowerCase()] && !/\.min\.js$/i.test(rel), OTHERS.files);
    const left = new Set(entry.others.keys());
    let total = 0;
    for (const rel of names) {
      left.delete(rel);
      if (docs.has(rel)) continue;
      const full = path.join(root, rel);
      try {
        const { size, mtimeMs } = await fs.promises.stat(full);
        if (size > OTHERS.size || (total += size) > OTHERS.total) continue;
        const old = entry.others.get(rel);
        if (old && old.mtimeMs === mtimeMs) continue;
        const text = await fs.promises.readFile(full, 'utf8');
        if (!current()) return;
        if (docs.has(rel)) continue;
        const d = { uri: pathToFileURL(full).href, language: spec.opens[path.extname(rel).toLowerCase()], version: 1, text };
        if (old) didClose(link, d);
        didOpen(link, d);
        entry.others.set(rel, { uri: d.uri, mtimeMs });
      } catch { /* deleted meanwhile, or not readable */ }
    }
    if (current()) for (const rel of left) { didClose(link, entry.others.get(rel)); entry.others.delete(rel); }
  }
  /** After the project was scanned again: its files may have changed. */
  function refresh() { for (const e of running.values()) if (e.state === 'ready') { pullAll(e); fill(e); } }
  const asking = new Map(); // kind of request -> the last one; a newer one makes it pointless
  async function ask(rel, kind, params = {}) {
    const d = docs.get(rel);
    const entry = d && running.get(d.spec.id);
    if (!entry || entry.state !== 'ready' || !REQUESTS[kind]) return null;
    let abort = null;
    if (kind === 'completion' || kind === 'hover' || kind === 'signature') {
      if (asking.has(kind)) asking.get(kind).abort();
      abort = new AbortController();
      asking.set(kind, abort);
    }
    const body = kind.startsWith('resolve') ? params.item : { ...params, textDocument: { uri: d.uri } };
    const result = await entry.link.request(REQUESTS[kind], body, abort && abort.signal).catch(() => null);
    if (abort && asking.get(kind) === abort) asking.delete(kind);
    if (kind === 'definition') return places(result);
    if (kind === 'codeAction') return Promise.all((result || []).map((a) => forWindow(a)));
    if (kind === 'resolveCodeAction') return result && forWindow(result);
    if (kind === 'completion') return completionList(result, entry.link.capabilities.completionProvider);
    return result;
  }
  /** The hover of something in the project, found by its name: for names that a docstring mentions. */
  async function hoverNamed(rel, name) {
    const d = docs.get(rel);
    const entry = d && running.get(d.spec.id);
    if (!entry || entry.state !== 'ready' || !entry.link.capabilities.workspaceSymbolProvider) return null;
    const { link } = entry;
    const found = (await link.request('workspace/symbol', { query: name }).catch(() => null) || []).filter((s) => s.name.replace(/\(.*$/, '') === name && s.location && s.location.range);
    for (const s of found.slice(0, 5)) {
      const place = placeOf(s.location.uri);
      if (!place || !place.rel) continue; // only the project's own
      try {
        // What is named may start before its name, as in "export function name".
        const { start } = s.location.range;
        const open = docs.get(place.rel);
        const line = (open ? open.text : await fs.promises.readFile(fileOf(place.rel), 'utf8')).split(/\r?\n/)[start.line];
        const at = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).exec(line.slice(start.character));
        const hover = at && await link.request('textDocument/hover', { textDocument: { uri: s.location.uri }, position: { line: start.line, character: start.character + at.index } });
        if (hover) return { contents: hover.contents };
      } catch { /* gone meanwhile */ }
    }
    return null;
  }
  function placeOf(uri) {
    try { return uri.startsWith('file:') ? relOf(fileURLToPath(uri)) : null; } catch { return null; }
  }
  const places = (result) => [result || []].flat().map((l) => ({ ...placeOf(l.targetUri || l.uri), range: l.targetSelectionRange || l.range })).filter((l) => l.rel || l.outside);
  /** A code action with its edits listed by tab name; null `edits` when it cannot be done here. */
  function forWindow(action) {
    const edits = [];
    const all = action.edit && [...Object.entries(action.edit.changes || {}).map(([uri, e]) => ({ uri, edits: e })), ...(action.edit.documentChanges || []).map((c) => ({ uri: c.textDocument && c.textDocument.uri, edits: c.edits }))];
    for (const c of all || []) {
      const at = c.uri && placeOf(c.uri);
      if (!at || !at.rel || !c.edits) return { title: action.title, unusable: true };
      edits.push({ rel: at.rel, edits: c.edits });
    }
    return { title: action.title, isPreferred: !!action.isPreferred, diagnostics: action.diagnostics, edits: all ? edits : null, item: action, unusable: !!action.command && !action.edit };
  }

  function stop() {
    for (const e of running.values()) { const { link } = e; e.link = null; if (link) link.stop(); }
    running.clear();
    docs.clear();
    agreed.clear();
  }
  /** The user agreed that this server may run the project's own build tools. */
  function allow(id) {
    const entry = running.get(id);
    if (!entry || entry.state !== 'ask') return;
    agreed.add(id);
    launch(entry);
    onState(stateOf(entry.spec, entry.state));
  }
  return { sync, close, refresh, ask, hoverNamed, placeOf, allow, stop, nameOf: (id) => (servers.find((s) => s.id === id) || {}).name };
}

/** Windows paths come back with other letter case or escaping than they were sent. */
function sameUri(uri) {
  try { const f = fileURLToPath(uri); return windows ? f.toLowerCase() : f; } catch { return uri; }
}

/** One shape for the shapes a server may answer in: every item complete, without shared defaults. */
function completionList(result, provider) {
  if (!result) return null;
  const items = Array.isArray(result) ? result : result.items || [];
  const base = result.itemDefaults || {};
  return {
    incomplete: !!result.isIncomplete,
    resolves: !!(provider && provider.resolveProvider),
    items: items.map((i) => {
      const item = { ...i };
      for (const k of ['commitCharacters', 'insertTextFormat', 'data']) if (item[k] === undefined && base[k] !== undefined) item[k] = base[k];
      if (!item.textEdit && base.editRange) item.textEdit = { newText: item.textEditText || item.insertText || item.label, ...(base.editRange.insert ? base.editRange : { range: base.editRange }) };
      return item;
    }),
  };
}

module.exports = { createLsp, SERVERS, reader, completionList, sitePackages };
