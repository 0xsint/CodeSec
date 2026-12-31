'use strict';
const api = window.codesec;
const $ = (id) => document.getElementById(id);
const ORDER = ['critical', 'high', 'medium', 'low'];

let results = [];
let history = [];
let settings = null;
let features = { ssh: true, server: true, network: true, gitExclude: true, containers: true }; // the optional parts that were installed
let hasInfo = false;
let projectRoot = null; // the open project's absolute folder, from scan events; used to show real absolute paths in Chat

/** rel -> { model: monaco.editor.ITextModel, eol, dirty, breakpoints: Set<line0>, debuggable: bool|null, decorationIds: string[] } */
const openTabs = new Map();
let activeRel = null;
let mode = null;        // null | 'run' | 'debug'
let debugRel = null;    // the file currently being debugged, if mode === 'debug'
let lastPaused = null;  // { line, callFrameId, frames }

/* ---------------- editor (Monaco) ---------------- */
// What TypeScript says when a project's packages or their types are not installed.
const NEEDS_PACKAGES = [1192, 1259, 2305, 2307, 2503, 2580, 2581, 2582, 2583, 2584, 2591, 2686, 2688, 2792, 5097, 7016, 7026, 17004];
// loader.js (loaded before this file) defines the global `require` AMD loader.
let editor = null; // the single monaco editor instance; tabs share it via setModel()
require.config({ paths: { vs: '../node_modules/monaco-editor/min/vs' } });
/** Every script of the page is there. Monaco and the first scan can be sooner, and what they need is partly in the scripts after this one. */
const pageRead = document.readyState === 'loading' ? new Promise((resolve) => { document.addEventListener('DOMContentLoaded', resolve, { once: true }); }) : Promise.resolve();
const editorReady = pageRead.then(() => new Promise((resolve, reject) => { require(['vs/editor/editor.main'], resolve, reject); })).then(() => {
  monaco.editor.defineTheme('codesec', { base: isLight() ? 'vs' : 'vs-dark', inherit: true, colors: editorColors(), rules: [] });
  editor = monaco.editor.create($('monaco-editor'), {
    automaticLayout: true, theme: 'codesec', fontSize: 13, minimap: { enabled: false },
    glyphMargin: true, readOnly: true, scrollBeyondLastLine: false,
    fixedOverflowWidgets: true, wordBasedSuggestions: 'allDocuments', inlineSuggest: { enabled: true },
    quickSuggestions: { other: 'on', comments: 'off', strings: 'off' }, // also while there is ghost text
  });
  editor.onMouseDown((e) => {
    const onGutter = e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN
      || e.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS;
    const tab = activeRel && openTabs.get(activeRel);
    if (!onGutter || !tab || !tab.debuggable || !e.target.position) return;
    const line0 = e.target.position.lineNumber - 1;
    if (tab.breakpoints.has(line0)) tab.breakpoints.delete(line0); else tab.breakpoints.add(line0);
    rebuildDecorations();
    if (mode === 'debug' && debugRel === activeRel) api.debugSetBreakpoints([...tab.breakpoints]);
  });
  editor.onDidChangeCursorSelection(looking);
  editor.onDidChangeModel(looking);
  updateEmptyState();
  useBuiltInScripts(!!settings && !settings.editor.languageServers);
  // Monaco's own checks (JavaScript, TypeScript, JSON, CSS) see one file at a time, without
  // the project's packages and types, so whatever only those could explain is not an error.
  const ts = monaco.typescript || monaco.languages.typescript;
  if (ts) for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) d.setDiagnosticsOptions({ ...d.getDiagnosticsOptions(), diagnosticCodesToIgnore: [2304, ...NEEDS_PACKAGES] });
  monaco.editor.onDidChangeMarkers((uris) => {
    for (const [rel, tab] of openTabs) if (uris.some((u) => u.toString() === tab.model.uri.toString())) readEditorMarkers(rel, tab);
  });
});
/**
 * Monaco's own JavaScript and TypeScript service only knows open files. It is there for when language
 * servers are turned off; both at once would say everything twice. Works only until it is first used.
 */
function useBuiltInScripts(on) {
  const ts = monaco.typescript || monaco.languages.typescript;
  if (ts) for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) d.setModeConfiguration({ ...d.modeConfiguration, completionItems: on, hovers: on, signatureHelp: on, definitions: on, codeActions: on, diagnostics: on });
}
function updateEmptyState() { $('editor-empty').hidden = openTabs.size > 0; }

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const message = (err) => String(err && err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const basename = (p) => p.split('/').pop();
/** `rel`, joined onto the open project's real folder - the renderer has no node:path, so this just matches whatever separator projectRoot itself uses. */
function absPath(rel) {
  if (!projectRoot) return rel;
  if (!rel) return projectRoot;
  const sep = projectRoot.includes('\\') ? '\\' : '/';
  return `${projectRoot}${sep}${rel.replace(/\//g, sep)}`;
}

/* ---------------- CodeSec's screens ---------------- */
// In the workbench they are views, see workbench.js. The tabs are for the classic editor.
const WINDOWS = ['findings', 'map', 'deps', 'integrations', 'git', 'cloud', 'chat', 'claude', 'generate', 'vixcode', 'settings', 'extensions'];
const WIN_LABEL = { findings: 'code' };
const AI_WINDOWS = ['integrations', 'chat', 'claude', 'generate'];
/** Numbers the tabs that can be seen, without gaps. */
function labelTabs() {
  let n = 0;
  for (const b of document.querySelectorAll('#windows button')) {
    const name = b.dataset.win;
    if (settings && settings.noAi && AI_WINDOWS.includes(name)) continue;
    b.textContent = `${n++}:${WIN_LABEL[name] || name}${b.classList.contains('on') ? '*' : ''}`;
  }
}
function showWindow(name) {
  if (settings && settings.noAi && AI_WINDOWS.includes(name)) name = 'findings';
  if (wb()) { if (name === 'extensions') vsRun('workbench.view.extensions'); else vsSend({ type: 'show', id: name }); return; }
  if (!$('win-claude').hidden && name !== 'claude' && claudeTermUsed) { claudeTermUsed = false; loadExplorer(); refreshOpenTabsFromDisk(); } // Claude Code may have changed files
  for (const w of WINDOWS) $(`win-${w}`).hidden = w !== name;
  for (const b of document.querySelectorAll('#windows button')) b.classList.toggle('on', b.dataset.win === name);
  labelTabs();
  enteredWindow(name);
  showVixButton();
}
/** Fills a screen that has just come into view. */
function enteredWindow(name) {
  if (name === 'chat') { showModelBar(); showTraining(); if (!$('model').options.length) loadModels(); loadTrainingText(); }
  if (name === 'generate' && !$('gen-model').options.length) loadModels($('gen-model'));
  if (name === 'settings' && !$('settings-form').children.length) buildSettingsForm();
  if (name === 'vixcode') loadVixcode().catch((err) => vcSay(message(err)));
  if (name === 'vix') showVixBar().catch(() => { /* asking her says what is wrong */ });
  if (name === 'git') loadGit();
  if (name === 'extensions') showExtensions();
  if (name === 'claude') showClaudeView();
  if (name === 'cloud') { loadCloud(); loadMcp(); }
}
document.getElementById('windows').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-win]');
  if (b) showWindow(b.dataset.win);
});

/** Hides everything that uses AI, or shows it again. The main process refuses it too. */
function applyNoAi() {
  document.body.classList.toggle('no-ai', settings.noAi);
  labelTabs();
  vsSend({ type: 'ai', on: !settings.noAi });
  vsSuggest();
  if ($('noAi')) $('noAi').checked = settings.noAi; // the Settings form, once built
  applyVix();
  vcAi();
  if (!settings.noAi) { showModelBar(); return; }
  if (!wb() && AI_WINDOWS.some((w) => !$(`win-${w}`).hidden)) showWindow('findings');
  if (claudeXterm) claudeTermStopped('stopped, because AI was turned off.');
  $('model').replaceChildren(); $('gen-model').replaceChildren(); $('vc-model').replaceChildren(); // looked up again once it is back on
  loadMcp();
}
async function setAppearance(appearance) {
  const now = await api.settingsGet();
  settings = await api.settingsSet({ ...now, appearance, extensions: { ...now.extensions, theme: '' } });
  if ($('appearance')) $('appearance').value = appearance; // the Settings form, once built
  if ($('ext-theme')) $('ext-theme').value = '';
  useTheme(''); // light or dark was chosen instead of an imported theme
  vsSend({ type: 'theme', light: appearance === 'system' ? lightQuery.matches : appearance === 'light' });
}
async function setNoAi(off) {
  settings = await api.settingsSet({ ...await api.settingsGet(), noAi: off });
  applyNoAi();
  $('status').textContent = off ? 'All AI is off. You can turn it on in Settings.' : 'AI features are on.';
}

/* ---------------- bottom panel switching (Problems / Output / Terminal / Debug Console) ---------------- */
const PANELS = ['problems', 'output', 'terminal', 'debugconsole'];
function showPanel(name) {
  for (const p of PANELS) $(`panel-${p}`).hidden = p !== name;
  document.querySelectorAll('#bottom-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.panel === name));
  if (name === 'terminal') syncTerminals();
}
$('bottom-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-panel]');
  if (b) showPanel(b.dataset.panel);
});

/* ---------------- explorer (file tree) ---------------- */
async function loadExplorer() {
  if (!classic) return; // the workbench has its own
  const tree = await api.fileTree();
  if (!tree) { $('explorer').replaceChildren(el('p', 'empty', 'Open a project to browse its files.')); return; }
  $('explorer').replaceChildren(treeNode(tree, true));
}
function treeNode(node, isRoot) {
  if (node.type === 'file') {
    const b = el('button', 'node file', node.name);
    const marks = el('span', 'marks');
    const sev = worstSeverityOf(node.path);
    if (sev) marks.append(el('span', sev));
    b.append(marks);
    b.dataset.path = node.path;
    b.onclick = () => openFile(node.path);
    return b;
  }
  const wrap = el('div');
  const b = el('button', 'node dir', `${isRoot ? '' : '📁 '}${node.name || '/'}`);
  b.dataset.path = node.path;
  b.dataset.dir = '1';
  const kids = el('ul');
  kids.hidden = !isRoot;
  b.onclick = () => { kids.hidden = !kids.hidden; };
  for (const child of node.children) kids.append(wrapLi(child));
  wrap.append(b, kids);
  return wrap;
}
function wrapLi(child) {
  const li = el('li');
  li.append(treeNode(child, false));
  return li;
}
// Right-click anywhere in the tree opens a native menu (New/Rename/Cut/Copy/
// Paste/Reveal/Delete), built and shown by the main process since only it can
// pop a real OS context menu; the empty area (no .node under the cursor) acts
// like a right-click on the project root.
$('explorer').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const b = e.target.closest('.node');
  const rel = b ? b.dataset.path : '';
  const isDir = !b || b.dataset.dir === '1';
  api.explorerContextMenu({ rel: rel || '', isDir });
});
// window.prompt() isn't supported in Electron's renderer, so "new file"/"new
// folder"/"rename" all reuse this one inline input instead of a native prompt
// dialog; the context menu's Rename item just triggers this same form.
let newEntryKind = null; // 'file' | 'folder' | 'rename' while the inline input is open
let renameFrom = null;   // the rel being renamed, only set while newEntryKind === 'rename'
function openNewEntry(kind, opts = {}) {
  newEntryKind = kind;
  renameFrom = kind === 'rename' ? opts.rel : null;
  $('new-entry-form').hidden = false;
  if (kind === 'rename') {
    $('new-entry-input').placeholder = 'new path';
    $('new-entry-input').value = opts.rel;
    $('new-entry-input').focus();
    $('new-entry-input').select();
  } else {
    $('new-entry-input').placeholder = kind === 'file' ? 'path, e.g. src/util.js' : 'path, e.g. src/utils';
    $('new-entry-input').value = opts.parent ? `${opts.parent}/` : '';
    $('new-entry-input').focus();
  }
}
function closeNewEntry() { $('new-entry-form').hidden = true; newEntryKind = null; renameFrom = null; }
$('new-file-btn').onclick = () => openNewEntry('file');
$('new-folder-btn').onclick = () => openNewEntry('folder');
$('new-entry-input').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeNewEntry(); });
$('new-entry-form').onsubmit = async (e) => {
  e.preventDefault();
  const rel = $('new-entry-input').value.trim();
  const kind = newEntryKind;
  const from = renameFrom;
  if (!rel) return closeNewEntry();
  closeNewEntry();
  try {
    if (kind === 'file') { await api.createFile(rel); await loadExplorer(); await openFile(rel); }
    else if (kind === 'folder') { await api.createFolder(rel); await loadExplorer(); }
    else if (kind === 'rename') { await api.fsRename({ from, to: rel }); renameOpenTabs(from, rel); await loadExplorer(); }
  } catch (err) { $('status').textContent = message(err); }
};
api.onExplorerNewStart(({ parent, kind }) => openNewEntry(kind, { parent }));
api.onExplorerRenameStart(({ rel }) => openNewEntry('rename', { rel }));
api.onPathRenamed(({ from, to }) => renameOpenTabs(from, to));
api.onPathDeleted(({ rel }) => closeTabsUnder(rel));

/** Keeps open tabs in step with a rename/move that happened outside the editor (context menu or MCP/agent action) - same `rel` for a file, or a prefix match for everything under a renamed folder. */
function renameOpenTabs(from, to) {
  const prefix = `${from}/`;
  for (const [rel, tab] of [...openTabs.entries()]) {
    const newRel = rel === from ? to : rel.startsWith(prefix) ? to + rel.slice(from.length) : null;
    if (newRel == null) continue;
    openTabs.delete(rel);
    openTabs.set(newRel, tab);
    if (tab.live) { const dirty = tab.dirty; detachLive(tab); tab.dirty = dirty; attachLive(newRel, tab); }
    if (activeRel === rel) activeRel = newRel;
  }
  renderTabs();
}
/** Closes any open tab for a file or folder (and everything under it) that was deleted outside the editor. */
function closeTabsUnder(rel) {
  const prefix = `${rel}/`;
  closeTabsWhere((key) => key === rel || key.startsWith(prefix));
}
/** Another project was opened: its files must not mix with the last one's. Tabs with unsaved edits stay until their project is open again. */
function closeOtherProjectsTabs() {
  const below = `${projectRoot.replace(/\\/g, '/').replace(/\/$/, '')}/`.toLowerCase();
  // A file opened from elsewhere keeps its tab, unless it belongs to the project opened now.
  closeTabsWhere((key, tab) => !tab.dirty && (tab.outside ? key.toLowerCase().startsWith(below) : tab.root !== projectRoot));
}
/** Files below `root` with unsaved edits, asked for by the main process before it updates files from a server. */
function unsavedFiles(root) {
  return [...openTabs].filter(([, tab]) => tab.dirty && tab.root === root).map(([rel]) => rel);
}
function closeTabsWhere(matches) {
  let activeClosed = false;
  for (const key of [...openTabs.keys()]) {
    if (matches(key, openTabs.get(key))) {
      detachLive(openTabs.get(key));
      openTabs.get(key).model.dispose();
      forgetOutside(key, openTabs.get(key));
      openTabs.delete(key);
      if (activeRel === key) activeClosed = true;
    }
  }
  if (!activeClosed) { renderTabs(); updateEmptyState(); return; }
  const next = [...openTabs.keys()][0];
  if (next) setActive(next);
  else { activeRel = null; editor.setModel(null); editor.updateOptions({ readOnly: true }); renderTabs(); updateToolbar(); }
  updateEmptyState();
}
/** The problems of a file outside the project are listed only while it is open. */
function forgetOutside(rel, tab) {
  if (!tab.outside) return;
  clearTimeout(tab.lintTimer);
  for (const m of Object.values(codeProblems)) m.delete(rel);
  renderProblemsSoon();
}
function worstSeverityOf(rel) {
  const r = results.find((x) => x.file === rel);
  if (!r || !r.findings.length) return null;
  return ORDER[Math.min(...r.findings.map((f) => ORDER.indexOf(f.severity)))];
}

/* ---------------- tabs / editor ---------------- */
let discordShown = null;
function renderTabs() {
  if (discordShown !== activeRel) { discordShown = activeRel; api.discordFile(activeRel); }
  const nodes = [...openTabs.keys()].map((rel) => {
    const tab = openTabs.get(rel);
    const b = el('button', `tab${rel === activeRel ? ' on' : ''}`);
    if (tab.dirty) b.append(el('span', 'dot'));
    b.append(el('span', '', basename(rel)));
    const x = el('span', 'x', '✕');
    x.onclick = (e) => { e.stopPropagation(); closeTab(rel); };
    b.append(x);
    b.onclick = () => setActive(rel);
    b.title = tab.outside ? `${rel} (not in this project)` : rel;
    return b;
  });
  $('tabs').replaceChildren(...nodes);
  renderPath();
}

/** The line above the code: where the shown file is. */
function renderPath() {
  const tab = activeRel && openTabs.get(activeRel);
  $('file-path').hidden = !tab;
  if (!tab) return;
  const { outside } = tab;
  const full = !outside ? absPath(activeRel) : outside.server ? activeRel : activeRel.replace(/\//g, '\\');
  const at = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/')) + 1;
  $('file-path').replaceChildren(el('span', 'dir', full.slice(0, at)), el('span', 'name', full.slice(at)));
  if (outside) $('file-path').append(el('span', 'note', outside.server ? 'on the server; saving changes it there' : 'not in this project'));
}

/** Shows a file in a tab. `outside` is set for one that is not in the project; `rel` is its full path then. */
async function openFile(rel, jumpLine, outside = null) {
  if (wb()) return vsOpenFile(rel, jumpLine, outside);
  const other = openTabs.get(rel);
  if (other && !other.outside && other.root !== projectRoot) {
    setActive(rel);
    $('status').textContent = `This tab is ${rel} of ${other.root}, with unsaved edits. Close it to open this project's ${rel}.`;
    return;
  }
  if (!openTabs.has(rel)) {
    const root = outside ? null : projectRoot;
    let content;
    try { content = await api.read(rel); } catch (err) { $('status').textContent = message(err); return; }
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const model = monaco.editor.createModel(content.replace(/\r\n/g, '\n'), undefined, monaco.Uri.file(outside ? rel : `/${rel}`));
    model.setEOL(monaco.editor.EndOfLineSequence.LF); // an empty file would otherwise get the system's
    const tab = { model, eol, root, outside, dirty: false, breakpoints: new Set(), debuggable: null, decorationIds: [], suppressDirty: false };
    model.onDidChangeContent(() => {
      lintSoon(tab);
      if (tab.suppressDirty) return;
      tab.dirty = true;
      if (tab.live) tab.live.edit(model.getValue());
      renderTabs();
      updateToolbar();
      if (activeRel === rel) rebuildDecorations();
    });
    openTabs.set(rel, tab);
    if (outside) lintSoon(tab); // the project's scan does not cover it
    else if (liveOn) attachLive(rel, tab);
    markProblems();
    api.debuggable(rel).then((d) => { tab.debuggable = d; if (activeRel === rel) updateToolbar(); });
  }
  setActive(rel);
  if (jumpLine != null) jumpToLine(jumpLine);
  updateEmptyState();
}

function setActive(rel) {
  activeRel = rel;
  const tab = openTabs.get(rel);
  editor.setModel(tab.model);
  editor.updateOptions({ readOnly: false });
  renderTabs();
  rebuildDecorations();
  updateToolbar();
  revealInExplorer(rel);
}

/**
 * Replaces a tab's content from disk without disturbing the user if they
 * have their own unsaved edits - used when a Cloud collaborator changes a
 * file this window also has open, so the host doesn't have to close and
 * reopen the tab to see it (see onCollabChange, below).
 */
function refreshTabFromDisk(rel, content, eol) {
  const tab = openTabs.get(rel);
  if (!tab || tab.dirty || isLive(tab)) return false; // don't clobber local edits; the next save will just overwrite the remote change, same as any other editor
  const text = content.replace(/\r\n?/g, '\n');
  const op = LiveOT.diffLines(tab.model.getValue(), text);
  if (op) applyRemote(tab, op, text); // as edits, so the cursor and scroll position stay
  tab.eol = eol;
  return true;
}

/* ---------------- live editing with Cloud guests ---------------- */
// While sharing is on, every open tab is tied to the shared text of its file:
// typing goes out as it happens and guests' typing comes in, with no save.
let liveOn = false;
const isLive = (tab) => !!(tab.live && tab.live.attached);

function attachLive(rel, tab) {
  tab.live = new LiveOT.LiveClient({
    path: rel, text: tab.model.getValue(), dirty: tab.dirty,
    send: (msg) => api.collabLiveSend(msg),
    onRemote: (op, text) => applyRemote(tab, op, text),
    onState: () => {
      if (!tab.live || tab.dirty === tab.live.dirty) return;
      tab.dirty = tab.live.dirty;
      renderTabs();
      updateToolbar();
    },
    onError: (text) => { $('status').textContent = `${rel}: ${text}`; },
    onOthers: () => drawOthers(tab),
  });
  tab.live.open();
  looking();
}
/** Where the guests' cursors are in this tab. */
function drawOthers(tab) {
  if (tab.model.isDisposed()) return;
  tab.otherMarks = tab.model.deltaDecorations(tab.otherMarks || [], tab.live ? LiveCursors.decorations(tab.live.others, tab.live.text) : []);
}
/** Tells the guests where the cursor is here. */
function looking() {
  if (!liveOn || !editor || wb()) return;
  const tab = openTabs.get(activeRel);
  for (const t of openTabs.values()) if (t !== tab && t.live) t.live.away();
  if (tab && tab.live && editor.getModel() === tab.model) tab.live.look(...LiveCursors.selectionOf(editor));
}

function detachLive(tab) {
  if (!tab.live) return;
  const live = tab.live;
  tab.live = null;
  live.stop();
  drawOthers(tab);
  api.collabLiveSend({ type: 'close', path: live.path });
}

/** Puts a guest's edit into the editor as a real edit, so the host's cursor, scroll position and undo steps stay valid. */
function applyRemote(tab, op, text) {
  const { model } = tab;
  const edits = [];
  let at = 0;
  for (const c of op) {
    if (typeof c === 'number' && c > 0) { at += c; continue; }
    const from = model.getPositionAt(at);
    if (typeof c === 'string') edits.push({ range: monaco.Range.fromPositions(from), text: c, forceMoveMarkers: false });
    else { at -= c; edits.push({ range: monaco.Range.fromPositions(from, model.getPositionAt(at)), text: '' }); }
  }
  tab.suppressDirty = true;
  try {
    model.pushStackElement();
    model.pushEditOperations([], edits, () => null);
    model.pushStackElement();
    if (model.getValue() !== text) { model.setValue(text); model.setEOL(monaco.editor.EndOfLineSequence.LF); } // never drift from the shared text
  } finally { tab.suppressDirty = false; }
  if (openTabs.get(activeRel) === tab) rebuildDecorations();
}

// One editor at a time takes part: the one on screen.
function attachTabs() { for (const [rel, tab] of openTabs) if (tab.root === projectRoot && !tab.live) attachLive(rel, tab); }
function detachTabs() { for (const tab of openTabs.values()) { const { dirty } = tab; detachLive(tab); tab.dirty = dirty; } }

api.onCollabLive((msg) => {
  if (msg.type === 'started') {
    liveOn = true;
    tellColour();
    if (wb()) vsSend({ type: 'live', on: true }); else attachTabs();
  } else if (msg.type === 'stopped') {
    liveOn = false;
    vsSend({ type: 'live', on: false });
    for (const tab of openTabs.values()) if (tab.live) { const { live } = tab; tab.live = null; live.stop(); drawOthers(tab); }
  } else if (msg.type === 'offline' || msg.type === 'online') { // of a project joined in joined.js
    if (msg.type === 'online') tellColour();
    if (wb()) vsSend({ type: 'live-msg', msg });
    else for (const tab of openTabs.values()) if (tab.live) { if (msg.type === 'online') tab.live.open(); else tab.live.offline(); }
  } else if (msg.type === 'people') { liveNow = msg.people; showPlaces(); } else if (wb()) vsSend({ type: 'live-msg', msg });
  else {
    const tab = openTabs.get(msg.path);
    if (tab && tab.live) tab.live.receive(msg);
  }
});

/** Forgets a tab so its file can be read again from disk. */
function dropTab(rel) {
  const tab = openTabs.get(rel);
  if (!tab || isLive(tab)) return; // a live tab follows the disk by itself
  detachLive(tab);
  openTabs.delete(rel);
  tab.model.dispose();
}
/** A fix is made on disk, so unsaved shared edits would silently undo it at the next save. */
function requireSaved(rel) {
  if (vsDirty.has(rel)) throw new Error('This file has unsaved changes. Save it first.');
  const tab = openTabs.get(rel);
  if (tab && isLive(tab) && tab.dirty) throw new Error('This file has unsaved live edits. Save it first.');
}

/** "Follow directory": expands the tree down to the active file and highlights it, so the Explorer always shows where the open file lives. */
function revealInExplorer(rel) {
  document.querySelectorAll('#explorer .node.on').forEach((x) => x.classList.remove('on'));
  const btn = document.querySelector(`#explorer .node.file[data-path="${CSS.escape(rel)}"]`);
  if (!btn) return;
  btn.classList.add('on');
  for (let node = btn.parentElement; node && node !== $('explorer'); node = node.parentElement) {
    if (node.tagName === 'UL') node.hidden = false;
  }
  btn.scrollIntoView({ block: 'nearest' });
}

function closeTab(rel) {
  const tab = openTabs.get(rel);
  // Live edits stay in the shared copy after the tab closes, so there is nothing to discard.
  if (tab.dirty && !(tab.live && tab.live.synced) && !confirm(`${basename(rel)} has unsaved changes. Discard them?`)) return;
  detachLive(tab);
  forgetOutside(rel, tab);
  openTabs.delete(rel);
  tab.model.dispose();
  if (activeRel === rel) {
    const next = [...openTabs.keys()][0];
    if (next) setActive(next);
    else { activeRel = null; editor.setModel(null); editor.updateOptions({ readOnly: true }); renderTabs(); updateToolbar(); }
  } else renderTabs();
  updateEmptyState();
}

function updateToolbar() {
  const tab = activeRel && openTabs.get(activeRel);
  const running = mode !== null;
  $('run-btn').disabled = !tab || running;
  $('debug-btn').disabled = !tab || !tab.debuggable || running;
  $('debug-btn').title = tab && tab.debuggable === false ? 'Breakpoint debugging works for Node/JavaScript files only' : 'Debug this file (Node/JavaScript only)';
  $('save-btn').disabled = !tab || !tab.dirty;
  $('stop-btn').hidden = !running;
  $('run-btn').hidden = running;
  $('debug-btn').hidden = running;
  const debugging = mode === 'debug';
  $('continue-btn').hidden = !debugging;
  $('step-over-btn').hidden = !debugging;
  $('step-into-btn').hidden = !debugging;
  $('step-out-btn').hidden = !debugging;
  const paused = debugging && lastPaused;
  $('continue-btn').disabled = $('step-over-btn').disabled = $('step-into-btn').disabled = $('step-out-btn').disabled = !paused;
  const debugTag = mode === 'debug' && debugRel !== activeRel ? `${basename(debugRel)}: ` : '';
  $('editor-status').textContent = mode === 'run' ? 'running…' : mode === 'debug' ? `${debugTag}${lastPaused ? `paused at line ${lastPaused.line + 1}` : 'running…'}` : '';
}

/** Rebuilds the active tab's breakpoint/current-line/findings decorations and native squiggly markers. Monaco owns line numbers and scrolling itself now, so this only needs to describe what should be marked. */
function rebuildDecorations() {
  const tab = activeRel && openTabs.get(activeRel);
  if (!tab || !editor) return;
  const findingsLines = new Map();
  const r = results.find((x) => x.file === activeRel);
  if (r) for (const f of r.findings) if (!findingsLines.has(f.line) || ORDER.indexOf(f.severity) < ORDER.indexOf(findingsLines.get(f.line))) findingsLines.set(f.line, f.severity);
  const curLine = mode === 'debug' && debugRel === activeRel && lastPaused ? lastPaused.line : -1;

  const decorations = [];
  for (const line0 of tab.breakpoints) {
    decorations.push({ range: new monaco.Range(line0 + 1, 1, line0 + 1, 1), options: { glyphMarginClassName: 'bp-glyph', glyphMarginHoverMessage: { value: 'Breakpoint' } } });
  }
  if (curLine >= 0) {
    decorations.push({ range: new monaco.Range(curLine + 1, 1, curLine + 1, 1), options: { isWholeLine: true, className: 'cur-line-decoration', glyphMarginClassName: 'cur-line-glyph' } });
  }
  for (const [line0, sev] of findingsLines) {
    decorations.push({ range: new monaco.Range(line0 + 1, 1, line0 + 1, 1), options: { linesDecorationsClassName: `mark-${sev}` } });
  }
  tab.decorationIds = editor.deltaDecorations(tab.decorationIds, decorations);

  const markers = r ? r.findings.map((f) => ({
    severity: f.severity === 'critical' || f.severity === 'high' ? monaco.MarkerSeverity.Error : f.severity === 'medium' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
    message: `${f.ruleId}: ${f.title}`,
    startLineNumber: f.line + 1, startColumn: 1, endLineNumber: f.line + 1, endColumn: tab.model.getLineMaxColumn(f.line + 1),
  })) : [];
  monaco.editor.setModelMarkers(tab.model, 'codesec', markers);
}

function jumpToLine(line) {
  if (wb()) { if (activeRel) vsOpenFile(activeRel, line); return; }
  if (!editor) return;
  const model = editor.getModel();
  const endCol = model ? model.getLineMaxColumn(line + 1) : 1;
  editor.revealLineInCenter(line + 1);
  editor.setSelection(new monaco.Range(line + 1, 1, line + 1, endCol));
  editor.focus();
}

async function saveActive() {
  const tab = activeRel && openTabs.get(activeRel);
  if (!tab || !tab.dirty) return true;
  const rel = activeRel;
  if (!tab.outside && tab.root !== projectRoot) { $('status').textContent = `Not saved: this file belongs to ${tab.root}. Open that project again to save it.`; return false; }
  try {
    if (isLive(tab)) { await tab.live.save(); uploadSaved(rel); return true; }
    const content = tab.model.getValue();
    await api.writeFile(rel, tab.eol === '\r\n' ? content.replace(/\n/g, '\r\n') : content);
    tab.dirty = false;
    renderTabs();
    updateToolbar();
    if (!tab.outside) uploadSaved(rel);
    else $('status').textContent = `${basename(rel)} saved`;
    return true;
  } catch (err) { $('status').textContent = message(err); return false; }
}
$('save-btn').onclick = saveActive;
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveActive(); }
});

/* ---------------- SSH: the open project's folder on a server ---------------- */
let sshLink = null; // { root, label, auto, connected } while the open project is tied to a server folder
api.onSshLink((link) => {
  if (!link || !sshLink || link.root !== sshLink.root || link.connected !== sshLink.connected || link.inPlace !== sshLink.inPlace) $('ssh-status').textContent = '';
  sshLink = link;
  $('ssh-bar').hidden = !link;
  if (!link) return;
  $('ssh-label').textContent = link.label;
  $('ssh-auto').checked = link.auto;
  $('ssh-kind').textContent = link.inPlace ? 'on' : 'ssh';
  $('ssh-auto-label').hidden = !!link.inPlace;
  $('ssh-push').hidden = !link.connected || !!link.inPlace;
  $('ssh-connect').hidden = link.connected;
  if (link.inPlace) $('ssh-status').textContent = link.connected ? 'everything here happens there' : 'not connected - connect to go on';
  else if (!link.connected) $('ssh-status').textContent = 'not connected - saves stay on this computer until you connect and upload';
});
/** After a save: sends the file on to the server. The local copy is safe whatever happens here. */
async function uploadSaved(rel) {
  if (!sshLink || !sshLink.auto || sshLink.root !== projectRoot) return;
  if (!sshLink.connected) { $('ssh-status').textContent = `${rel} saved on this computer only - connect to upload it`; return; }
  $('ssh-status').textContent = `uploading ${rel}…`;
  try {
    const r = await api.sshPush(sshLink.root, rel);
    $('ssh-status').textContent = r.offline || r.conflict ? `${rel} saved on this computer only` : `${rel} uploaded`;
  } catch (err) { $('ssh-status').textContent = `${rel} not uploaded: ${message(err)}`; }
}
$('ssh-folder').onclick = $('ssh-connect').onclick = () => api.sshWindow();
$('ssh-auto').onchange = () => api.sshAuto($('ssh-auto').checked);
$('ssh-push').onclick = async () => {
  $('ssh-push').disabled = true;
  $('ssh-status').textContent = 'looking for changes…';
  try {
    const r = await api.sshPushAll();
    $('ssh-status').textContent = r.cancelled ? 'cancelled' : r.offline ? 'not connected'
      : `${r.uploaded ? `${r.uploaded} file(s) uploaded` : 'nothing to upload'}${r.left ? `, ${r.left} left as they are on the server` : ''}`;
  } catch (err) { $('ssh-status').textContent = `not everything was uploaded: ${message(err)}`; } finally { $('ssh-push').disabled = false; }
};
api.onSshOpened(async ({ rel }) => {
  showWindow('findings');
  await refreshOpenTabsFromDisk();
  if (rel) openFile(rel);
});

/** A file picked with open-file, dropped here, or opened from a server or share. */
api.onFileOpened(async ({ rel, outside }) => {
  await editorReady;
  showWindow('findings');
  const tab = openTabs.get(rel);
  if (tab && tab.outside) {
    if (!tab.dirty) try { const text = await api.read(rel); refreshTabFromDisk(rel, text, text.includes('\r\n') ? '\r\n' : '\n'); } catch (err) { $('status').textContent = message(err); }
  }
  await openFile(rel, null, outside || null);
});

/* ---------------- problems panel ---------------- */
// Besides the scanner's findings (`results`), problems in the code itself come from:
const codeProblems = {
  lint: new Map(),     // rel -> problems of the built-in lint; redone while typing
  checked: new Map(),  // rel -> syntax checks by compilers on this machine, of the file on disk
  editor: new Map(),   // rel -> Monaco's own checks, for open files
  build: new Map(),    // file -> what "compile project" reported last
  run: new Map(),      // file -> what the last run crashed with
};
const outsideFiles = new Set(); // named by a compiler, but not in the project
let problemFilter = 'all';
const PROBLEM_FILTERS = { all: 'all', security: 'security', error: 'errors', warning: 'warnings' };

function setProblems(kind, list) {
  codeProblems[kind].clear();
  for (const { file, outside, problems } of list) { codeProblems[kind].set(file, problems); if (outside) outsideFiles.add(file); }
}
/** One file's problems from all sources, without saying anything twice. */
function codeProblemsOf(rel) {
  const tab = openTabs.get(rel);
  const editorSays = codeProblems.editor.get(rel) || [];
  let lint = codeProblems.lint.get(rel) || [];
  const checked = tab && tab.dirty ? null : codeProblems.checked.get(rel);
  // A real compiler, or Monaco's own parser, knows better than the built-in lint whether a file parses.
  if (checked || editorSays.some((p) => p.severity === 'error')) lint = lint.filter((p) => p.code !== 'syntax');
  const seen = new Set();
  return [...lint, ...(checked || []), ...editorSays, ...(codeProblems.build.get(rel) || []), ...(codeProblems.run.get(rel) || [])]
    .filter((p) => { const key = `${p.line}\0${p.message}`; return !seen.has(key) && seen.add(key); })
    .sort((x, y) => x.line - y.line || x.col - y.col);
}

function readEditorMarkers(rel, tab) {
  const list = monaco.editor.getModelMarkers({ resource: tab.model.uri })
    .filter((m) => !m.owner.startsWith('codesec') && m.severity >= monaco.MarkerSeverity.Warning)
    .map((m) => ({ line: m.startLineNumber - 1, col: m.startColumn - 1, severity: m.severity === monaco.MarkerSeverity.Error ? 'error' : 'warning', code: String((m.code && m.code.value) || m.code || ''), message: m.message, source: m.owner }));
  if (!list.length && !codeProblems.editor.has(rel)) return;
  if (list.length) codeProblems.editor.set(rel, list); else codeProblems.editor.delete(rel);
  renderProblemsSoon();
}

/** Lints a tab's text shortly after the last change to it. */
function lintSoon(tab) {
  clearTimeout(tab.lintTimer);
  tab.lintTimer = setTimeout(async () => {
    const relNow = () => [...openTabs].find(([, t]) => t === tab)?.[0];
    const rel = relNow();
    if (!rel) return;
    const version = tab.model.getVersionId();
    const list = await api.lintText(rel, tab.model.getValue()).catch(() => []);
    if (relNow() !== rel || tab.model.getVersionId() !== version) return; // closed, renamed or changed again
    if (list.length) codeProblems.lint.set(rel, list); else codeProblems.lint.delete(rel);
    renderProblems();
  }, 400);
}

/** Underlines the problems in every open file. */
function markProblems() {
  for (const [rel, tab] of openTabs) {
    const { model } = tab;
    monaco.editor.setModelMarkers(model, 'codesec-lint', codeProblemsOf(rel).filter((p) => !(codeProblems.editor.get(rel) || []).includes(p)).map((p) => {
      const line = Math.min(p.line + 1, model.getLineCount());
      const max = model.getLineMaxColumn(line);
      const start = Math.min(p.col + 1, max);
      const word = model.getWordAtPosition({ lineNumber: line, column: start });
      const end = p.endCol !== undefined ? p.endCol + 1 : word ? word.endColumn : start + 1;
      return {
        severity: p.severity === 'error' ? monaco.MarkerSeverity.Error : p.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
        message: p.message, source: p.source, code: p.code === 'syntax' ? undefined : p.code,
        startLineNumber: line, endLineNumber: line, startColumn: start === max && max > 1 ? max - 1 : start, endColumn: Math.min(Math.max(end, start + 1), max + 1),
      };
    }));
  }
}

let renderTimer = null;
function renderProblemsSoon() { clearTimeout(renderTimer); renderTimer = setTimeout(renderProblems, 100); }
function renderProblems() {
  clearTimeout(renderTimer);
  const LEVEL = { critical: 0, error: 0, high: 1, medium: 2, warning: 2, low: 3, info: 3 };
  const files = new Map(); // file -> [{ severity, line, text, from, open }]
  const count = { all: 0, security: 0, error: 0, warning: 0 };
  const add = (file, kind, item) => {
    count.all++; count[kind]++;
    if (problemFilter !== 'all' && problemFilter !== kind) return;
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(item);
  };
  for (const r of results) for (const f of r.findings) add(r.file, 'security', { severity: f.severity, line: f.line, text: f.title, from: '', open: (b) => showProblem(r.file, f, b) });
  for (const rel of new Set(Object.values(codeProblems).flatMap((m) => [...m.keys()]))) {
    for (const p of codeProblemsOf(rel)) add(rel, p.severity === 'error' ? 'error' : 'warning', { severity: p.severity, line: p.line, text: p.message, from: [p.source, p.code === 'syntax' ? '' : p.code].filter(Boolean).join(' '), open: (b) => showCodeProblem(rel, p, b) });
  }

  $('problems-tab').textContent = count.all ? `Problems (${count.all})` : 'Problems';
  $('problems-filter').replaceChildren(...Object.entries(PROBLEM_FILTERS).map(([key, label]) => {
    const b = el('button', key === problemFilter ? 'on' : '', `${label} ${count[key]}`);
    b.onclick = () => { problemFilter = key; renderProblems(); };
    return b;
  }));

  const nodes = [];
  const worst = new Map([...files].map(([file, list]) => [file, Math.min(...list.map((p) => LEVEL[p.severity]))]));
  let shown = 0;
  for (const [file, list] of [...files].sort((a, b) => worst.get(a[0]) - worst.get(b[0]) || a[0].localeCompare(b[0]))) {
    if (shown >= 2000) { nodes.push(el('p', 'empty', 'Only the first 2000 problems are listed.')); break; }
    nodes.push(el('h4', '', `${file} (${list.length})`));
    for (const p of list.slice(0, 2000 - shown)) {
      const b = el('button', 'finding');
      b.append(el('span', `sev ${p.severity}`, p.severity), el('span', '', `${p.text} · ${p.line + 1}`));
      if (p.from) b.append(el('span', 'from', p.from));
      b.onclick = () => p.open(b);
      nodes.push(b);
      shown++;
    }
  }
  const none = count.all ? 'Nothing of this kind.' : projectRoot ? 'No problems found. That does not prove the code is safe.' : 'Open a project to see its problems.';
  const top = $('problems-list').scrollTop;
  $('problems-list').replaceChildren(...(nodes.length ? nodes : [el('p', 'empty', none)]));
  $('problems-list').scrollTop = top;
  if (editor) markProblems();
}

async function showCodeProblem(file, p, button) {
  document.querySelectorAll('.finding.on').forEach((b) => b.classList.remove('on'));
  button.classList.add('on');
  const head = el('p');
  head.append(el('span', `sev ${p.severity}`, p.severity), el('span', '', ` line ${p.line + 1}${p.source ? `, from ${p.source}` : ''}${p.code && p.code !== 'syntax' ? ` (${p.code})` : ''}`));
  $('explain').replaceChildren(head, el('p', '', p.message));
  showSide('explain');
  if (outsideFiles.has(file)) { $('explain').append(el('p', 'empty', `${file} is not part of this project.`)); return; }
  if (wb()) { vsOpenFile(file, p.line, null, p.col); return; }
  await openFile(file);
  if (activeRel !== file) return; // could not be opened; the status line says why
  const line = Math.min(p.line + 1, editor.getModel().getLineCount());
  editor.revealLineInCenter(line);
  editor.setPosition({ lineNumber: line, column: p.col + 1 });
  editor.focus();
}

api.onChecked(({ root, results: list }) => { if (root === projectRoot) { setProblems('checked', list); renderProblems(); } });

$('compile-btn').onclick = async () => {
  if ([...openTabs.values()].some((t) => t.dirty)) { $('compile-status').textContent = 'save your open files first, so the compiler sees your changes.'; return; }
  const root = projectRoot;
  $('compile-btn').disabled = true;
  $('compile-stop').hidden = false;
  $('compile-status').textContent = 'compiling…';
  try {
    $('output-log').replaceChildren();
    const r = await api.compileStart();
    if (r.cancelled || root !== projectRoot) { $('compile-status').textContent = ''; return; }
    setProblems('build', r.results);
    renderProblems();
    const errors = r.results.reduce((n, f) => n + f.problems.filter((p) => p.severity === 'error').length, 0);
    $('compile-status').textContent = r.error || (r.code === 0 ? `${r.command}: done.` : errors ? `${r.command}: ${errors} error(s).` : `${r.command} failed (code ${r.code}); see Output.`);
  } catch (err) { $('compile-status').textContent = message(err); }
  finally { $('compile-btn').disabled = false; $('compile-stop').hidden = true; }
};
$('compile-stop').onclick = () => api.compileStop();

function renderChatFiles() {
  const chosen = $('chat-file').value;
  $('chat-file').replaceChildren(new Option('(whole project)', ''), ...results.map((r) => new Option(r.file, r.file)));
  if (results.some((r) => r.file === chosen)) $('chat-file').value = chosen;
}

async function showProblem(file, finding, button) {
  document.querySelectorAll('.finding.on').forEach((b) => b.classList.remove('on'));
  if (button) button.classList.add('on');
  await openFile(file, finding.line);

  const head = el('p');
  head.append(el('span', `sev ${finding.severity}`, finding.severity), el('span', '', `line ${finding.line + 1}`));
  if (finding.edits) {
    const fix = el('button', 'fix', finding.editTitle);
    fix.onclick = async () => {
      try { requireSaved(file); await api.fix(file, { ruleId: finding.ruleId, line: finding.line, col: finding.col }, finding.editTitle); dropTab(file); await openFile(file, finding.line); } catch (err) { $('status').textContent = message(err); }
    };
    head.append(fix);
  }
  if (finding.canSuppress) {
    const sup = el('button', 'suppress', 'ignore line');
    sup.onclick = async () => {
      try { requireSaved(file); await api.suppress(file, { ruleId: finding.ruleId, line: finding.line }); dropTab(file); await openFile(file, finding.line); } catch (err) { $('status').textContent = message(err); }
    };
    head.append(sup);
  }
  const fuzzBtn = el('button', 'fuzz', 'fuzz');
  fuzzBtn.onclick = () => runFuzz(file, finding, fuzzBtn);
  head.append(fuzzBtn);
  const claudeBtn = el('button', 'fuzz ai-part', 'ask Claude');
  claudeBtn.onclick = () => {
    showWindow('claude');
    const ask = `CodeSec reports ${finding.ruleId} (${finding.title}) in ${file}, line ${finding.line + 1}. Check whether it is a real vulnerability. If it is, fix it.`;
    if (claudeView === 'terminal') {
      navigator.clipboard.writeText(ask);
      $('claude-term-status').textContent = 'question copied: paste it into Claude Code with Ctrl+V.';
    } else { $('claude-text').value = ask; $('claude-text').focus(); } // left for the user to read and send
  };
  head.append(claudeBtn);

  const body = el('div');
  body.innerHTML = await api.explain(finding.ruleId); // rendered by the engine, which escapes its input
  $('explain').replaceChildren(head, body);
  showSide('explain');
}

/* ---------------- fuzzing (appended under the explanation) ---------------- */
async function runFuzz(file, finding, button) {
  button.disabled = true;
  button.textContent = 'fuzzing…';
  let built;
  try { built = await api.fuzzBuild({ rel: file, finding }); } catch (err) { $('status').textContent = message(err); button.disabled = false; button.textContent = 'fuzz'; return; }
  button.disabled = false;
  button.textContent = 'fuzz';

  const panel = el('div', 'md');
  panel.append(el('h3', '', `Fuzz: ${finding.ruleId} (${built.category})`),
    el('p', '', `${built.cases.length} case(s) — ${built.aiNote}.`));
  const saveBtn = el('button', '', 'save harness');
  saveBtn.onclick = async () => {
    const p = await api.fuzzSave(built.harness, `codesec_fuzz_${finding.ruleId}.py`);
    if (p) $('status').textContent = `Harness saved to ${p}`;
  };
  const runBtn = el('button', '', 'run locally');
  const stopBtn = el('button', '', 'stop'); stopBtn.hidden = true;
  const log = el('pre');
  runBtn.onclick = async () => {
    runBtn.disabled = true; stopBtn.hidden = false; log.textContent = '';
    api.onFuzzLine((line) => { log.textContent += `${line}\n`; log.scrollTop = log.scrollHeight; });
    try {
      const r = await api.fuzzRun({ cases: built.cases });
      log.textContent += r.cancelled ? '(not started — cancelled)\n' : `\n${r.interesting} interesting case(s) of ${r.total}.\n`;
    } catch (err) { log.textContent += `${message(err)}\n`; }
    runBtn.disabled = false; stopBtn.hidden = true;
  };
  stopBtn.onclick = () => api.fuzzStop();
  panel.append(saveBtn, runBtn, stopBtn, log);
  $('explain').append(panel);
  panel.scrollIntoView({ block: 'nearest' });
}

/* ---------------- run ---------------- */
/** `where`: a <pre> or its id. */
function appendLog(where, text, cls) {
  const pre = typeof where === 'string' ? $(where) : where;
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
  pre.append(cls ? el('span', cls, `${text}\n`) : document.createTextNode(`${text}\n`));
  if (atBottom) pre.scrollTop = pre.scrollHeight;
  // Keep the log from growing without bound across a long session.
  if (pre.childNodes.length > 5000) pre.removeChild(pre.firstChild);
}

$('run-btn').onclick = async () => {
  if (!activeRel) return;
  if (!(await saveActive())) return;
  mode = 'run';
  updateToolbar();
  showPanel('output');
  $('output-log').replaceChildren();
  appendLog('output-log', `$ run ${activeRel}`);
  await api.runStart(activeRel);
};
api.onRunLine(({ line, stream }) => appendLog('output-log', line, stream === 'stderr' ? 'err' : undefined));
api.onRunExit(({ code, error, problems }) => {
  setProblems('run', problems || []);
  renderProblems();
  appendLog('output-log', error || `(exited, code ${code})`);
  mode = null;
  updateToolbar();
});
$('stop-btn').onclick = () => {
  if (mode === 'run') api.runStop();
  if (mode === 'debug') api.debugStop();
  mode = null;
  lastPaused = null;
  debugRel = null;
  updateToolbar();
  rebuildDecorations();
};

/* ---------------- debug ---------------- */
$('debug-btn').onclick = async () => {
  const tab = activeRel && openTabs.get(activeRel);
  if (!tab || !tab.debuggable) return;
  if (!(await saveActive())) return;
  mode = 'debug';
  debugRel = activeRel;
  lastPaused = null;
  updateToolbar();
  showPanel('debugconsole');
  $('debug-log').replaceChildren();
  appendLog('debug-log', `$ debug ${activeRel} (${tab.breakpoints.size} breakpoint(s))`);
  await api.debugStart(activeRel, [...tab.breakpoints]);
};
api.onDebugPaused((p) => {
  lastPaused = p;
  appendLog('debug-log', `— paused at line ${p.line + 1} —`);
  updateToolbar();
  if (activeRel === debugRel) { rebuildDecorations(); editor.revealLineInCenter(p.line + 1); }
});
api.onDebugConsole((line) => appendLog('debug-log', line));
api.onDebugExited((code) => {
  appendLog('debug-log', `program exited (code ${code})`);
  mode = null;
  lastPaused = null;
  const was = debugRel; debugRel = null;
  updateToolbar();
  if (activeRel === was) rebuildDecorations();
});
function afterStep() { lastPaused = null; updateToolbar(); }
$('continue-btn').onclick = () => { api.debugResume(); afterStep(); };
$('step-over-btn').onclick = () => { api.debugStepOver(); afterStep(); };
$('step-into-btn').onclick = () => { api.debugStepInto(); afterStep(); };
$('step-out-btn').onclick = () => { api.debugStepOut(); afterStep(); };
$('debug-form').onsubmit = async (e) => {
  e.preventDefault();
  const expr = $('debug-input').value.trim();
  if (!expr) return;
  $('debug-input').value = '';
  appendLog('debug-log', `» ${expr}`);
  const result = await api.debugEvaluate(expr, lastPaused && lastPaused.callFrameId);
  appendLog('debug-log', result);
};

/* ---------------- project map ---------------- */
$('map-run').onclick = async () => {
  $('map-status').textContent = 'mapping…';
  try {
    const r = await api.projectMap();
    if (!r) { $('map-body').replaceChildren(el('p', 'empty', 'Open a project first.')); $('map-status').textContent = ''; return; }
    $('map-body').innerHTML = r.html;
    $('map-status').textContent = r.info.server.isServer ? `${r.info.server.framework} :${r.info.server.port} ${r.portLive ? '(live)' : '(not listening)'}` : 'no server detected';
  } catch (err) { $('map-status').textContent = message(err); }
};

/* ---------------- dependencies / CVE check ---------------- */
async function runCVECheck(confirmed) {
  $('deps-confirm').hidden = true;
  $('deps-status').textContent = 'querying api.osv.dev…';
  try {
    const r = await api.checkCVEs({ confirmed });
    if (r.needsConfirm) { $('deps-confirm').hidden = false; $('deps-status').textContent = ''; return; }
    $('deps-body').innerHTML = r.html;
    $('deps-status').textContent = r.total === undefined ? '' : `${r.total} advisory(ies) across ${r.scanned ?? 0} dependency(ies)`;
  } catch (err) { $('deps-status').textContent = message(err); }
}
$('deps-run').onclick = () => runCVECheck(false);
$('deps-confirm-yes').onclick = () => runCVECheck(true);
$('deps-confirm-no').onclick = () => { $('deps-confirm').hidden = true; };

/* ---------------- integrations ---------------- */
$('targets-run').onclick = async () => {
  $('int-status').textContent = 'exporting…';
  try {
    const r = await api.exportTargets();
    $('int-body').innerHTML = r.html;
    $('int-status').textContent = `wrote ${r.written.join(', ')}`;
  } catch (err) { $('int-status').textContent = message(err); }
};
$('pentagi-run').onclick = () => api.launchPentagi();
$('hexstrike-run').onclick = () => api.launchHexstrike();

/* ---------------- git / source control ---------------- */
let gitBusy = false;
let gitStatusCache = null;
let gitLogText = '';

function cloneBox() {
  const box = el('div', 'clone-box');
  const input = el('input'); input.type = 'text'; input.placeholder = 'github.com/owner/repo, owner/repo, or any git URL';
  const btn = el('button', '', 'clone / open');
  btn.onclick = async () => {
    if (!input.value.trim()) return;
    btn.disabled = true;
    $('git-status').textContent = 'cloning…';
    try {
      const r = await api.gitClone(input.value.trim());
      if (r && r.cancelled) { $('git-status').textContent = ''; return; }
      if (r.code !== 0) { $('git-status').textContent = 'clone failed — see output below'; return; }
      $('git-status').textContent = 'cloned.';
      showWindow('findings');
    } catch (err) { $('git-status').textContent = message(err); }
    finally { btn.disabled = false; }
  };
  box.append(el('label', '', 'Clone / open from GitHub'), input, btn);
  return box;
}

function fileRow(path, status, actions) {
  const row = el('div', 'git-file');
  const name = el('span', 'git-file-name', `${status ? `[${status}] ` : ''}${path}`);
  name.onclick = () => { showWindow('findings'); openFile(path); };
  row.append(name);
  for (const [label, fn, cls] of actions) {
    const b = el('button', cls || '', label);
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    row.append(b);
  }
  return row;
}

async function gitAction(fn) {
  if (gitBusy) return;
  gitBusy = true;
  $('git-cancel').hidden = false;
  try { await fn(); } catch (err) { $('git-status').textContent = message(err); }
  finally { gitBusy = false; $('git-cancel').hidden = true; await loadGit(); }
}

let ghStatusCache = null;
let excludedOpen = false;
api.onGitIgnoreChanged(() => { if (!$('win-git').hidden && !gitBusy) loadGit(); });
async function loadGhStatus() { ghStatusCache = await api.ghStatus().catch(() => ({ available: false })); return ghStatusCache; }

function ghAccountBox(canPublish) {
  const box = el('div', 'gh-account');
  const s = ghStatusCache;
  if (!s || !s.available) {
    box.append(el('p', 'tokens', 'GitHub CLI ("gh") was not found. Install it from cli.github.com to link an account and publish.'));
    return box;
  }
  if (!s.loggedIn) {
    const btn = el('button', '', 'link GitHub account');
    btn.onclick = async () => {
      btn.disabled = true;
      await api.ghLogin();
      box.append(el('p', 'tokens', 'A terminal opened for sign-in (your browser will open too). Finish there, then click refresh.'));
      const refresh = el('button', '', 'refresh');
      refresh.onclick = async () => { await loadGhStatus(); renderGit(gitStatusCache); };
      box.append(refresh);
    };
    box.append(el('p', 'tokens', 'Not linked to GitHub yet.'), btn);
    return box;
  }
  box.append(el('p', 'tokens', `Linked to ${s.host} as ${s.user}.`));
  if (!canPublish) return box;
  const form = el('div', 'gh-publish');
  const nameInput = el('input'); nameInput.type = 'text'; nameInput.placeholder = 'repository name';
  const vis = document.createElement('select');
  for (const v of ['private', 'public']) { const o = document.createElement('option'); o.value = v; o.textContent = v; vis.append(o); }
  const btn = el('button', '', 'publish to GitHub');
  btn.onclick = () => {
    if (!nameInput.value.trim()) return;
    gitAction(async () => {
      const r = await api.ghPublish({ name: nameInput.value.trim(), visibility: vis.value });
      if (r === null) return; // cancelled at the confirm dialog
      if (r.code !== 0) throw new Error('gh repo create failed — see output below');
      await api.gitPush(); // gh repo create only adds the remote, it never pushes - do that now so "publish" actually lands the commits on GitHub
    });
  };
  form.append(el('label', '', 'publish as'), nameInput, vis, btn);
  box.append(form);
  return box;
}

/** What .gitignore keeps out of commits, with ways to add to it and take from it. */
function excludedBox() {
  const box = el('details', 'git-excluded');
  box.open = excludedOpen;
  box.ontoggle = () => { excludedOpen = box.open; };
  const title = el('summary', '', 'Excluded from GitHub');
  const form = el('form', 'git-row');
  const input = el('input'); input.type = 'text'; input.placeholder = 'file or folder, e.g. config/secrets.json'; input.spellcheck = false;
  form.append(input, el('button', '', 'exclude'));
  form.onsubmit = (e) => { e.preventDefault(); const rel = input.value.trim(); if (rel) gitAction(() => api.gitExclude(rel)); };
  const list = el('div');
  box.append(title, form, list);
  api.gitExcluded().then((names) => {
    title.textContent = `Excluded from GitHub (${names.length})`;
    list.replaceChildren(...names.slice(0, 300).map((n) => fileRow(n, '', [['include', () => gitAction(() => api.gitInclude(n))]])));
    if (names.length > 300) list.append(el('p', 'tokens', `… and ${names.length - 300} more`));
  }).catch((err) => { list.replaceChildren(el('p', 'tokens', message(err))); });
  return box;
}

function renderGit(data) {
  gitStatusCache = data;
  const body = $('git-body');
  body.replaceChildren();
  body.append(ghAccountBox(!data.noProject && !data.noRepo));

  if (data.noProject) {
    $('git-branch').textContent = '—';
    body.append(el('p', 'empty', 'Open a project first — or clone one below.'), cloneBox());
    return;
  }
  if (data.noRepo) {
    $('git-branch').textContent = 'not a repo';
    const initBtn = el('button', '', 'initialize repository');
    initBtn.onclick = () => gitAction(() => api.gitInit());
    body.append(el('p', 'empty', "This folder isn't a Git repository yet."), initBtn, el('hr'), cloneBox());
    return;
  }

  const ab = [data.ahead ? `↑${data.ahead}` : '', data.behind ? `↓${data.behind}` : ''].filter(Boolean).join(' ');
  $('git-branch').textContent = `${data.branch || '(detached)'}${ab ? ' ' + ab : ''}`;

  if (data.mergeInProgress) {
    const bar = el('div', 'git-merge-banner');
    const btn = el('button', '', 'conclude merge');
    btn.onclick = () => gitAction(() => api.gitConcludeMerge());
    bar.append(el('span', '', 'Merge in progress — resolve conflicts in the editor, then:'), btn);
    body.append(bar);
  }

  // branch switcher / new branch / merge
  const branchRow = el('div', 'git-row');
  const sel = el('select');
  for (const b of data.branches || []) {
    const o = document.createElement('option'); o.value = b.name; o.textContent = b.name;
    if (b.current) o.selected = true;
    sel.append(o);
  }
  const checkoutBtn = el('button', '', 'checkout');
  checkoutBtn.onclick = () => gitAction(() => api.gitCheckout(sel.value));
  const mergeBtn = el('button', '', 'merge into current');
  mergeBtn.onclick = () => gitAction(() => api.gitMerge(sel.value));
  const newBranchInput = el('input'); newBranchInput.type = 'text'; newBranchInput.placeholder = 'new branch name';
  const newBranchBtn = el('button', '', '+ branch');
  newBranchBtn.onclick = () => { if (newBranchInput.value.trim()) gitAction(() => api.gitNewBranch(newBranchInput.value.trim())); };
  branchRow.append(el('label', '', 'branch'), sel, checkoutBtn, mergeBtn, newBranchInput, newBranchBtn);
  body.append(branchRow);

  if ((data.conflicted || []).length) {
    body.append(el('h4', '', 'Conflicted'));
    for (const f of data.conflicted) body.append(fileRow(f.path, 'conflict', []));
  }

  body.append(el('h4', '', `Staged Changes (${(data.staged || []).length})`));
  if ((data.staged || []).length) {
    const allBtn = el('button', '', 'unstage all'); allBtn.onclick = () => gitAction(() => api.gitUnstage(data.staged.map((f) => f.path)));
    body.append(allBtn);
  }
  for (const f of data.staged || []) {
    body.append(fileRow(f.path, f.status, [['-', () => gitAction(() => api.gitUnstage([f.path]))]]));
  }

  const changes = [...(data.unstaged || []), ...(data.untracked || []).map((path) => ({ path, status: 'U' }))];
  body.append(el('h4', '', `Changes (${changes.length})`));
  if (changes.length) {
    const allBtn = el('button', '', 'stage all'); allBtn.onclick = () => gitAction(() => api.gitStage(changes.map((f) => f.path)));
    body.append(allBtn);
  }
  for (const f of changes) {
    body.append(fileRow(f.path, f.status || 'U', [
      ['+', () => gitAction(() => api.gitStage([f.path]))],
      ...(features.gitExclude ? [['exclude', () => gitAction(() => api.gitExclude(f.path))]] : []),
      ['discard', () => { if (confirm(`Discard changes to ${f.path}? This cannot be undone.`)) gitAction(() => api.gitDiscard([f.path])); }, 'danger'],
    ]));
  }

  if (features.gitExclude) body.append(excludedBox());

  const commitBox = el('div', 'git-commit');
  const msg = el('textarea'); msg.rows = 2; msg.placeholder = 'commit message';
  const commitBtn = el('button', '', 'commit');
  commitBtn.onclick = () => {
    if (!msg.value.trim()) return;
    gitAction(async () => {
      if (!(data.staged || []).length && changes.length) await api.gitStage(changes.map((f) => f.path));
      await api.gitCommit(msg.value.trim());
    });
  };
  commitBox.append(msg, commitBtn);
  body.append(commitBox);

  body.append(el('hr'), cloneBox());

  const log = el('pre', 'git-log', gitLogText);
  log.id = 'git-log';
  body.append(log);
}

async function loadGit() {
  $('git-status').textContent = 'loading…';
  try {
    if (!ghStatusCache) await loadGhStatus();
    const data = await api.gitStatus();
    renderGit(data);
    $('git-status').textContent = '';
  } catch (err) { $('git-status').textContent = message(err); }
}
$('git-fetch').onclick = () => gitAction(() => api.gitFetch());
$('git-pull').onclick = () => gitAction(() => api.gitPull());
$('git-push').onclick = () => gitAction(() => api.gitPush());
$('git-sync').onclick = () => gitAction(() => api.gitSync());
$('git-cancel').onclick = () => api.gitCancel();
api.onGitLine(({ line, stream }) => {
  gitLogText += (stream === 'stderr' ? '! ' : '') + line + '\n';
  const log = $('git-log');
  if (log) { log.textContent = gitLogText; log.scrollTop = log.scrollHeight; }
});

/* ---------------- cloud / collaborate ---------------- */
/** For sending the link and the token separately; the guest page asks for a missing token. */
function tokenRow(url, token) {
  const row = el('div', 'link-row');
  for (const [label, value] of [['copy token', token], ['copy link without token', url]]) {
    const b = el('button', '', label);
    b.onclick = () => { navigator.clipboard.writeText(value); b.textContent = 'copied'; setTimeout(() => { b.textContent = label; }, 1200); };
    row.append(b);
  }
  return row;
}
function linkRow(label, value) {
  const row = el('div', 'link-row');
  const input = el('input'); input.type = 'text'; input.readOnly = true; input.value = value;
  input.onclick = () => input.select();
  const copy = el('button', '', 'copy');
  copy.onclick = () => { navigator.clipboard.writeText(value); copy.textContent = 'copied'; setTimeout(() => { copy.textContent = 'copy'; }, 1200); };
  row.append(el('label', '', label), input, copy);
  return row;
}

function cloudField(id, label, value, placeholder) {
  const row = el('div', 'link-row');
  const input = el('input'); input.type = 'text'; input.id = id; input.value = value; input.placeholder = placeholder; input.spellcheck = false;
  const name = el('label', '', label); name.htmlFor = id;
  row.append(name, input);
  return row;
}

function renderCloud(status) {
  drawCloud(status);
  if (portsNow) showPorts(portsNow); // it was in what is drawn anew
}
function drawCloud(status) {
  const typed = $('cloud-domain-name') && $('cloud-domain-name').value; // not saved until it is used
  const body = $('cloud-body');
  body.replaceChildren();
  $('cloud-share').hidden = !!(status && status.joined);
  if (status && status.joined) {
    renderJoined(body, status.joined);
    body.append(colourBox());
    $('cloud-ngrok').hidden = $('cloud-domain').hidden = true;
    return;
  }
  if (!status) {
    $('cloud-share').textContent = 'start sharing';
    const roInput = document.createElement('input'); roInput.type = 'checkbox'; roInput.id = 'cloud-readonly'; roInput.checked = true;
    const roLabel = el('label', '', ' read-only (viewers cannot edit files)');
    roLabel.prepend(roInput);
    body.append(el('p', 'empty', hasInfo ? 'Not sharing yet.' : 'Open a folder (not a single file) first.'), roLabel);
    body.append(cloudField('cloud-port', 'local port', settings && settings.collab.port ? settings.collab.port : '', 'any free port'));
    body.append(colourBox(), approveBox(), vixGuestsBox(), ...Object.keys(GUEST_AIS).map(guestAiBox), discordBox());
    $('cloud-ngrok').hidden = $('cloud-domain').hidden = true;
    return;
  }
  $('cloud-share').textContent = 'stop sharing';
  if (status.askToken) { // an agent of an older version on a server has none
    const outside = status.domainUrl || status.publicUrl;
    body.append(linkRow('invite for Discord', `${outside || `http://${status.lan || 'localhost'}:${status.port}`}/?token=${status.askToken}`));
    body.append(el('p', 'tokens', `Paste this into a Discord chat. It opens in the browser, for everyone: nobody needs CodeSec, or Discord's game invites. Those who have CodeSec can click "Open in CodeSec" there to get the whole editor. Whoever opens it always waits until you let them in.${outside ? '' : ' It only works on this network until you get a public link or use your domain.'}`));
  }
  if (status.askToken) {
    const outside = status.domainUrl || status.publicUrl || `http://${status.lan || 'localhost'}:${status.port}`;
    body.append(linkRow('opens CodeSec', `codesec://join?link=${encodeURIComponent(`${outside}/?token=${status.askToken}`)}`));
    body.append(el('p', 'tokens', 'Opens this project straight in the CodeSec of whoever has it installed. Many chats, Discord too, do not make it clickable; the invite above works everywhere.'));
  }
  body.append(linkRow('local / LAN', `http://${status.lan || 'localhost'}:${status.port}/?token=${status.token}`));
  body.append(el('p', 'tokens', 'Works immediately for anyone on this network. For people elsewhere, get a public link with ngrok, or use your own domain with cloudflared (either has to be installed).'));
  const roLabel2 = el('label', '', ' read-only for everyone (you can choose differently for each person below)');
  const roInput2 = document.createElement('input'); roInput2.type = 'checkbox'; roInput2.checked = status.readOnly;
  roInput2.onchange = () => api.collabSetReadonly(roInput2.checked);
  roLabel2.prepend(roInput2);
  roLabel2.title = 'Turning this on stops everyone from editing. With it on you can still let one person edit, and with it off make one person read-only, in the list of who is here.';
  const people = el('div'); people.id = 'cloud-guests';
  const secret = status.secrets || [];
  body.append(el('p', 'tokens', secret.length ? `Kept secret, guests only see the name: ${secret.slice(0, 12).join(', ')}${secret.length > 12 ? ` and ${secret.length - 12} more` : ''}. Settings can add more.` : 'No secret files such as .env found. If you add one, guests only see its name.'));
  body.append(roLabel2, colourBox(), approveBox(), vixGuestsBox(status), ...Object.keys(GUEST_AIS).map(guestAiBox), discordBox(), people);
  showGuests({ readOnly: status.readOnly, list: status.guestList || [] });
  if (status.publicUrl) {
    body.append(linkRow('public (ngrok)', `${status.publicUrl}/?token=${status.token}`), tokenRow(status.publicUrl, status.token));
    body.append(el('p', 'tokens', "On ngrok's free tier, first-time visitors see a one-time \"Visit Site\" warning page before reaching this — that's ngrok, not an error; they just click through once."));
  }
  if (status.domainUrl) {
    body.append(linkRow('your domain', `${status.domainUrl}/?token=${status.token}`), tokenRow(status.domainUrl, status.token));
    body.append(el('p', 'tokens', `Cloudflare Tunnel to port ${status.port} on this computer. A new domain can take a few minutes to work everywhere.`));
  } else {
    body.append(cloudField('cloud-domain-name', 'your domain (optional)', typed || (settings && settings.collab.domain) || '', 'code.example.com'));
    body.append(el('p', 'tokens', `Has to be on your Cloudflare account. "use my domain" adds a DNS record for it there and routes it to port ${status.port} on this computer; the first time, your browser opens to sign in. A name that is already in use is left alone. When you stop sharing or close CodeSec, ${routed() ? 'the tunnel and its DNS record are deleted from your account again' : 'the route is cleared; the DNS record stays, so you can use the same domain again'}.`));
  }
  body.append(routesBox());
  $('cloud-ngrok').hidden = false;
  $('cloud-domain').hidden = !!status.domainUrl;
}

/** For the Cloud tab: the ports of the server that the open project is on. Only the C# version sends this. */
let portsNow = null;
const portsTold = new Set(); // the addresses that were already mentioned
function showPorts(now) {
  portsNow = now;
  const urls = now ? now.list.filter((p) => p.url) : [];
  const fresh = urls.filter((p) => !portsTold.has(p.url));
  portsTold.clear();
  for (const p of urls) portsTold.add(p.url);
  if (fresh.length) $('status').textContent = `Port ${fresh[0].port} of the server is now at ${fresh[0].url}. The Cloud tab has all of them.`;
  let box = $('cloud-ports');
  if (!now) { if (box) box.remove(); return; }
  if (!box) { box = el('section', 'cloud-ports'); box.id = 'cloud-ports'; $('cloud-body').prepend(box); }
  const act = (label, what, about) => {
    const b = el('button', '', label); b.setAttribute('aria-label', `${label} port ${about}`);
    b.onclick = async () => { b.disabled = true; try { const r = await what(); if (r) showPorts(r); } catch (err) { $('cloud-status').textContent = message(err); } finally { b.disabled = false; } };
    return b;
  };
  const label = el('label', '', ' forward the web ports of the server to this computer');
  const auto = el('input'); auto.type = 'checkbox'; auto.id = 'cloud-ports-auto'; auto.checked = now.on;
  auto.onchange = async () => { try { showPorts(await api.portsAuto(auto.checked)); settings = await api.settingsGet(); } catch (err) { $('cloud-status').textContent = message(err); } };
  label.prepend(auto);
  const rows = now.list.map((p) => {
    const row = el('div', 'link-row');
    const name = el('span', 'route', p.here ? `${p.port} → localhost:${p.here}` : String(p.port)); name.title = p.command;
    row.append(name, el('span', 'tokens', p.problem || (p.command ? p.command.split(' ')[0].split('/').pop() : '')));
    if (p.url) row.append(act('open', () => api.portsOpen(p.port), p.port));
    row.append(p.here ? act('close', () => api.portsClose(p.port), p.port) : act('forward', () => api.portsForward(p.port), p.port));
    return row;
  });
  box.replaceChildren(el('h3', '', 'ports on the server'), label,
    el('p', 'tokens', !now.known ? 'This server does not show which ports are open. It has to run Linux.' : !now.on ? 'Off. Nothing of the server is reachable from here.' : now.list.length ? 'Only this computer can open them.' : 'None of your programs there listens on a port. Start one, and it shows up here.'), ...rows);
}
if (api.onRemotePorts) api.onRemotePorts(showPorts);

/** Whether the tunnel can have other addresses too. Only the C# version can. */
const routed = () => !!settings && Array.isArray(settings.collab.routes);
/** For the Cloud tab: other names that the tunnel to the user's domain leads elsewhere, such as to a site that is being made. */
function routesBox() {
  if (!routed()) return '';
  const box = el('details', 'cloud-routes'); box.id = 'cloud-routes'; box.open = settings.collab.routes.length > 0;
  const list = el('div');
  const note = el('p', 'tokens'); note.setAttribute('role', 'status');
  const form = el('form', 'link-row');
  const field = (label, placeholder) => { const i = el('input'); i.type = 'text'; i.placeholder = placeholder; i.spellcheck = false; i.setAttribute('aria-label', label); return i; };
  const host = field('Address', 'app.example.com');
  const service = field('Port, or address it leads to', '5173');
  const add = el('button', '', 'add'); add.type = 'submit';
  form.append(host, el('span', '', '→'), service, add);
  const show = (routes) => {
    list.replaceChildren(...routes.map((r) => {
      const row = el('div', 'link-row');
      const remove = el('button', '', 'remove'); remove.type = 'button'; remove.setAttribute('aria-label', `remove ${r.host}`);
      remove.onclick = () => change(() => api.tunnelRouteRemove(r.host));
      row.append(el('span', 'route', `${r.host} → ${r.service}`), el('span', 'tokens', r.live ? 'live' : r.problem ? 'not working' : 'when you use your domain'), remove);
      if (!r.problem) return row;
      const both = el('div'); both.append(row, el('p', 'tokens', r.problem));
      return both;
    }));
  };
  const change = async (what) => {
    add.disabled = true; note.textContent = 'one moment…';
    try {
      const routes = await what();
      if (routes) { show(routes); settings = await api.settingsGet(); }
      note.textContent = '';
      return !!routes;
    } catch (err) { note.textContent = message(err); return false; } finally { add.disabled = false; }
  };
  form.onsubmit = async (e) => { e.preventDefault(); if (await change(() => api.tunnelRouteAdd(host.value, service.value))) host.value = service.value = ''; };
  box.append(el('summary', '', 'other addresses through the tunnel'),
    el('p', 'tokens', 'Lead more names of your Cloudflare domain to something else that runs here, such as a site you are making. They work while you share on your own domain. Anyone can open them, without an access code.'), list, form, note);
  api.tunnelRoutes().then(show, (err) => { note.textContent = message(err); });
  return box;
}

const GUEST_AIS = {
  codex: { name: 'Codex', to: 'OpenAI', about: ' let guests chat with Codex (sent to OpenAI, on your ChatGPT plan)', set: (on) => api.codexGuests(on), state: () => api.codexGuestsState(), commands: (on) => api.codexGuestsCommands(on), answer: (id, yes) => api.codexGuestsAnswer(id, yes) },
  claude: { name: 'Claude Code', to: 'Anthropic', about: ' let guests chat with Claude Code (sent to Anthropic, billed to a Claude Console account)', set: (on) => api.claudeGuests(on), state: () => api.claudeGuestsState(), commands: (on) => api.claudeGuestsCommands(on), answer: (id, yes) => api.claudeGuestsAnswer(id, yes) },
  opencode: { name: 'opencode', to: 'the company whose model answers', about: ' let guests chat with opencode (with a model that you name)', set: (on) => api.opencodeGuests(on), state: () => api.opencodeGuestsState(), commands: (on) => api.opencodeGuestsCommands(on), answer: (id, yes) => api.opencodeGuestsAnswer(id, yes), model: (...a) => api.opencodeGuestsModel(...a) },
  copilot: { name: 'GitHub Copilot', to: 'the company whose model answers', about: ' let guests chat with GitHub Copilot (with a model that you name, not your GitHub plan)', set: (on) => api.copilotGuests(on), state: () => api.copilotGuestsState(), commands: (on) => api.copilotGuestsCommands(on), answer: (id, yes) => api.copilotGuestsAnswer(id, yes), model: (...a) => api.copilotGuestsModel(...a) },
};
/** For the Cloud tab: whether guests may talk to one of these. Only the C# version has it. */
function guestAiBox(who) {
  if (!settings || !settings[who] || settings[who].guests === undefined || (settings.chats && settings.chats[who === 'claude' ? 'claudeCode' : who] === false)) return '';
  const ai = GUEST_AIS[who];
  const whole = el('div', 'ai-part');
  const label = el('label', '', ai.about);
  label.style.display = 'block';
  const box = el('input'); box.type = 'checkbox'; box.id = `cloud-${who}`; box.checked = settings[who].guests;
  const note = el('p', 'tokens'); note.id = `cloud-${who}-note`; note.setAttribute('role', 'status');
  if (box.checked) ai.state().then((now) => showGuestAi(who, now), () => {});
  box.onchange = async () => {
    box.disabled = true;
    try { const now = await ai.set(box.checked); settings = await api.settingsGet(); showGuestAi(who, now); }
    catch (err) { box.checked = false; note.textContent = message(err); }
    finally { box.disabled = false; }
  };
  label.prepend(box);
  whole.append(label, note);
  if (settings[who].guestLimit !== undefined) whole.append(guestLimitRow(who, box.checked, note));
  if (settings[who].guestModel !== undefined) whole.append(guestModelRow(who, box.checked, note));
  if (settings[who].guestCommands === undefined) return whole;
  const runs = el('label', '', ' let it ask me to run commands for guests who can edit (you see each one first)');
  runs.style.display = 'block'; runs.style.marginLeft = '22px'; runs.id = `cloud-${who}-runs`; runs.hidden = !box.checked;
  const run = el('input'); run.type = 'checkbox'; run.id = `cloud-${who}-commands`; run.checked = settings[who].guestCommands;
  run.onchange = async () => {
    run.disabled = true;
    try { run.checked = await ai.commands(run.checked); settings = await api.settingsGet(); }
    catch (err) { run.checked = !run.checked; note.textContent = message(err); } finally { run.disabled = false; }
  };
  runs.prepend(run);
  whole.append(runs);
  return whole;
}
/** Which model answers guests, where it is, and the key for it. */
function guestModelRow(who, on, note) {
  const row = el('form', 'link-row'); row.id = `cloud-${who}-model-row`; row.style.marginLeft = '22px'; row.style.display = on ? '' : 'none';
  const field = (name, label, placeholder, value, type = 'text') => { const i = el('input'); i.type = type; i.id = `cloud-${who}-${name}`; i.value = value; i.placeholder = placeholder; i.spellcheck = false; i.autocomplete = 'off'; i.setAttribute('aria-label', label); return i; };
  const address = field('address', 'Address of the model for guests', who === 'copilot' ? 'http://localhost:11434/v1' : "address (empty = opencode's own list)", settings[who].guestAddress);
  address.title = 'Any address that speaks as the OpenAI API does. That of Ollama on this computer is http://localhost:11434/v1';
  const model = field('model', 'Model for guests', who === 'copilot' ? 'model, such as qwen3-coder' : 'model (empty = a free one)', settings[who].guestModel);
  const key = field('key', 'API key for that address', 'API key, if it needs one', '', 'password');
  const use = el('button', '', 'use'); use.type = 'submit';
  row.onsubmit = async (e) => {
    e.preventDefault();
    use.disabled = true; note.textContent = 'one moment…';
    try { const now = await GUEST_AIS[who].model(address.value, model.value, ...(key.value ? [key.value] : [])); key.value = ''; settings = await api.settingsGet(); showGuestAi(who, now); }
    catch (err) { note.textContent = message(err); } finally { use.disabled = false; }
  };
  row.append(address, model, key, use);
  return row;
}
/** What it may cost for guests in a month. */
function guestLimitRow(who, on, note) {
  const row = el('div', 'link-row'); row.id = `cloud-${who}-limit-row`; row.style.marginLeft = '22px'; row.style.display = on ? '' : 'none';
  const input = el('input'); input.type = 'number'; input.min = 1; input.max = 1000; input.id = `cloud-${who}-limit`; input.value = settings[who].guestLimit; input.style.width = '80px';
  const label = el('label', '', 'stop at about this many dollars a month'); label.htmlFor = input.id;
  const spent = el('span', 'tokens'); spent.id = `cloud-${who}-spent`;
  input.onchange = async () => {
    try { input.value = await api.claudeGuestsLimit(Number(input.value)); settings = await api.settingsGet(); note.textContent = ''; showGuestAi(who, await GUEST_AIS[who].state()); }
    catch (err) { input.value = settings[who].guestLimit; note.textContent = message(err); }
  };
  row.append(label, input, spent);
  return row;
}
function showGuestAi(who, { on, ready, error, spent }) {
  if (!$(`cloud-${who}`)) return;
  const { name, set } = GUEST_AIS[who];
  $(`cloud-${who}`).checked = on;
  if ($(`cloud-${who}-runs`)) $(`cloud-${who}-runs`).hidden = !on;
  if ($(`cloud-${who}-limit-row`)) { $(`cloud-${who}-limit-row`).style.display = on ? '' : 'none'; $(`cloud-${who}-spent`).textContent = `about $${(spent || 0).toFixed(2)} used this month`; }
  if ($(`cloud-${who}-model-row`)) $(`cloud-${who}-model-row`).style.display = on ? '' : 'none';
  const note = $(`cloud-${who}-note`);
  note.replaceChildren(!on ? '' : error || (ready ? `Guests can chat with ${name}.` : `Finish signing in to ${name} in your browser. Guests see it once you have. `));
  if (!on || ready || GUEST_AIS[who].model) return;
  const again = el('button', '', 'sign in');
  again.onclick = () => set(true).then((now) => showGuestAi(who, now), (err) => { note.textContent = message(err); });
  note.append(' ', again);
}
for (const who of Object.keys(GUEST_AIS)) { const heard = api[`on${who[0].toUpperCase()}${who.slice(1)}Guests`]; if (heard) heard((now) => showGuestAi(who, now)); }
/** An assistant wants to run something for a guest: asks over any tab. Nothing runs without a click here. */
function showRunAsk({ id, name, command, folder, server, gone }, who = 'codex') {
  const ai = GUEST_AIS[who];
  const old = document.getElementById(`run-ask-${id}`);
  if (old) old.remove();
  if (gone) return;
  const card = el('div', 'join-ask run-ask'); card.id = `run-ask-${id}`; card.setAttribute('role', 'alertdialog'); card.setAttribute('aria-label', `${ai.name} wants to run a command`);
  const button = (label, yes) => { const b = el('button', '', label); b.onclick = () => { card.remove(); ai.answer(id, yes); }; return b; };
  const pre = el('pre', '', command); pre.tabIndex = 0;
  card.append(el('p', '', `For the guest "${name}", ${ai.name} wants to run this on ${server ? `the server ${server}` : 'your computer'}:`), pre, el('p', 'tokens', `In ${folder}. What it prints goes to the guest and to ${ai.to}.`), button('run it', true), button("don't run", false));
  $('join-asks').append(card);
}
for (const who of Object.keys(GUEST_AIS)) { const heard = api[`on${who[0].toUpperCase()}${who.slice(1)}GuestsAsk`]; if (heard) heard((ask) => showRunAsk(ask, who)); }

/** Tells the others which colour this person's cursor has. Only the C# version has the setting. */
function tellColour() { if (liveOn && settings && settings.collab.colour !== undefined) api.collabLiveSend({ type: 'colour', colour: settings.collab.colour || null }); }
/** For the Cloud tab: the colour of one's own cursor, for a project shared or joined. */
function colourBox() {
  if (!settings || settings.collab.colour === undefined) return '';
  const row = el('div', 'link-row');
  const input = el('input'); input.type = 'color'; input.id = 'cloud-colour';
  const name = el('label', '', 'your cursor'); name.htmlFor = input.id;
  const auto = el('button', '', 'automatic'); auto.title = 'Let CodeSec choose the colour';
  const note = el('span', 'tokens');
  const show = () => {
    const { colour } = settings.collab;
    input.value = colour || LiveCursors.colourOf(0);
    auto.disabled = !colour;
    note.textContent = colour ? 'Everyone in the shared project sees your cursor in this colour.' : 'CodeSec chooses the colour. Click it to choose your own.';
  };
  const set = async (colour) => {
    try {
      const now = await api.settingsGet();
      settings = await api.settingsSet({ ...now, collab: { ...now.collab, colour } });
      tellColour();
    } catch (err) { $('cloud-status').textContent = message(err); }
    show();
  };
  input.onchange = () => set(input.value);
  auto.onclick = () => set('');
  show();
  row.append(name, input, auto, note);
  return row;
}
/** For the Cloud tab: whether people wait until the user lets them in. */
function approveBox() {
  const label = el('label', '', ' ask me before anyone joins (nobody sees a file until you allow them)');
  label.style.display = 'block';
  const box = el('input'); box.type = 'checkbox'; box.checked = settings.collab.approve;
  box.onchange = async () => {
    try {
      const now = await api.settingsGet();
      settings = await api.settingsSet({ ...now, collab: { ...now.collab, approve: box.checked } });
      if ($('collab.approve')) $('collab.approve').checked = settings.collab.approve; // the Settings form, once built
    } catch (err) { $('cloud-status').textContent = message(err); }
  };
  label.prepend(box);
  return label;
}
/** Asks about whoever waits, over any tab, and lists who is there in the Cloud tab. Names are what people call themselves. */
let liveNow = []; // everybody connected, and the file and line their cursor is at
function showGuests({ list }) {
  const decide = (g, allow) => api.collabGuest(g.id, allow).catch((err) => { $('status').textContent = message(err); });
  const button = (label, run) => { const b = el('button', '', label); b.onclick = run; return b; };
  $('join-asks').replaceChildren(...$('join-asks').querySelectorAll('.run-ask'), ...list.filter((g) => g.state === 'waiting').map((g) => {
    const card = el('div', 'join-ask');
    card.append(el('p', '', `Someone calling themselves "${g.name}" wants to join. They will be able to ${g.readOnly ? 'view' : 'view and edit'} this project.`), button('let in', () => decide(g, true)), button('turn away', () => decide(g, false)));
    return card;
  }));
  const people = $('cloud-guests');
  if (!people) return;
  const here = list.filter((g) => g.state === 'in');
  const focused = people.contains(document.activeElement) && document.activeElement.id; // drawn anew, so the keyboard would lose its place
  people.replaceChildren(el('p', 'tokens', here.length ? 'Here now:' : 'Nobody has joined yet.'), ...here.map((g) => {
    const row = el('div', 'guest');
    row.dataset.guest = g.id;
    const edits = el('input'); edits.type = 'checkbox'; edits.id = `edits-${g.id}`; edits.checked = !g.readOnly;
    edits.onchange = () => api.collabGuestReadonly(g.id, !edits.checked).catch((err) => { edits.checked = !edits.checked; $('status').textContent = message(err); });
    const label = el('label', '', ' can edit');
    label.prepend(edits);
    label.title = `Without this, ${g.name} can only read. It takes effect at once.`;
    const place = el('button', 'place'); place.id = `place-${g.id}`;
    const remove = button('remove', () => decide(g, false)); remove.id = `remove-${g.id}`;
    row.append(el('span', 'dot'), el('span', 'who', g.name), label, place, remove);
    return row;
  }));
  if (here.length && !settings.collab.approve) people.append(el('p', 'tokens', 'You are not asked before people join, so somebody you make read-only can open the link again as a new person. Turn asking on to prevent that.'));
  showPlaces();
  if (focused && $(focused)) $(focused).focus();
}
/** Where each person's cursor is, in the Cloud tab. Choosing it goes there. */
function showPlaces() {
  for (const row of document.querySelectorAll('#cloud-guests .guest')) {
    const p = liveNow.find((x) => x.guest === row.dataset.guest);
    const place = row.querySelector('.place');
    row.querySelector('.dot').style.background = p ? LiveCursors.colourOf(p.colour) : '';
    place.disabled = !p || !p.path;
    place.textContent = p && p.path ? `${p.path}:${p.line + 1}` : 'no file open';
    place.title = p && p.path ? `Go to where ${p.name} is` : '';
    place.onclick = () => { showWindow('findings'); openFile(p.path, p.line); };
  }
}
api.onCollabGuests(showGuests);

/** For the Cloud tab: a button on Discord that opens the share, which also turns on showing CodeSec there. */
function discordBox() {
  const wrap = el('div');
  const label = el('label', '', ' let people join from Discord');
  const box = el('input'); box.type = 'checkbox';
  box.checked = settings.discord.enable && settings.discord.invite;
  label.prepend(box);
  const note = el('p', 'tokens');
  const tell = async () => {
    if (!box.checked) { note.textContent = ''; return; }
    const { state, local, refused, notBoth } = await api.discordStatus();
    const button = settings.discord.button.trim() || 'Join in browser';
    const { joinBy } = settings.discord;
    note.textContent = refused ? `Discord did not accept it: ${refused}. Check the application ID and texts in Settings > Discord.`
      : state !== 'connected' ? 'Waiting for the Discord program on this computer.'
        : [
          'While you share, people can join from Discord. It leads to the newest link to this project, in their browser.',
          joinBy !== 'invite' && `Your profile has a "${button}" button, which needs nothing installed. You may not see it yourself.`,
          joinBy !== 'button' && !notBoth && 'In a chat, click + and choose the game invite. On a computer, Discord only passes that on to people who have CodeSec with Discord turned on; for everyone else, paste the invite link from above into the chat.',
          joinBy === 'both' && notBoth && 'Discord does not take a button and a game invite together, so only the button is there. Settings > Discord can switch to the game invite.',
          'Everyone who can see your activity can use these, so they always wait until you let them in, also when asking is turned off above.',
          local && 'Without a public link or your own domain, this only works on this network.',
        ].filter(Boolean).join(' ');
  };
  const timer = setInterval(() => { if (!wrap.isConnected) clearInterval(timer); else tell().catch(() => {}); }, 3000);
  box.onchange = async () => {
    try {
      const now = await api.settingsGet();
      settings = await api.settingsSet({ ...now, discord: { ...now.discord, invite: box.checked, enable: box.checked || now.discord.enable } });
      for (const key of ['discord.enable', 'discord.invite']) if ($(key)) $(key).checked = getPath(settings, key); // the Settings form, once built
      await tell();
    } catch (err) { $('cloud-status').textContent = message(err); }
  };
  tell().catch(() => {});
  wrap.append(label, note);
  return wrap;
}

async function loadCloud() {
  if (settings && settings.remote) api.portsState().then(showPorts, () => {});
  try { renderCloud(await api.collabStatus()); } catch (err) { $('cloud-status').textContent = message(err); }
}
$('cloud-share').onclick = async () => {
  $('cloud-status').textContent = '';
  try {
    const status = await api.collabStatus();
    if (status) { await api.collabStop(); renderCloud(null); return; }
    const readOnly = !$('cloud-readonly') || $('cloud-readonly').checked;
    $('cloud-status').textContent = 'starting…';
    const r = await api.collabStart({ readOnly, port: $('cloud-port') ? $('cloud-port').value.trim() : 0 });
    settings = await api.settingsGet(); // the port was saved
    $('cloud-status').textContent = r ? '' : 'cancelled.';
    renderCloud(r);
  } catch (err) { $('cloud-status').textContent = message(err); }
};
$('cloud-ngrok').onclick = async () => {
  $('cloud-status').textContent = 'starting ngrok, this can take a few seconds…';
  $('cloud-ngrok').disabled = true;
  try {
    const r = await api.collabNgrok();
    if (r.error) { $('cloud-status').textContent = r.error; return; }
    $('cloud-status').textContent = 'public link ready.';
    loadCloud();
  } catch (err) { $('cloud-status').textContent = message(err); }
  finally { $('cloud-ngrok').disabled = false; }
};

$('cloud-domain').onclick = async () => {
  $('cloud-status').textContent = 'starting cloudflared…';
  $('cloud-domain').disabled = true;
  try {
    const r = await api.collabDomain($('cloud-domain-name').value);
    settings = await api.settingsGet(); // the domain was saved
    if (r.stopped) return;
    if (r.error) { $('cloud-status').textContent = r.error; return; }
    $('cloud-status').textContent = 'your domain is ready.';
    loadCloud();
  } catch (err) { $('cloud-status').textContent = message(err); }
  finally { $('cloud-domain').disabled = false; }
};
api.onCollabDomainStatus(({ text, ended }) => { $('cloud-status').textContent = text; if (ended) loadCloud(); });

/* ---------------- MCP server ---------------- */
function renderMcp(status) {
  const body = $('mcp-body');
  body.replaceChildren();
  if (!status) {
    $('mcp-share').textContent = 'start MCP server';
    body.append(el('p', 'empty', 'Off. Start it to get a URL and token to put in your MCP client\'s config.'));
    return;
  }
  $('mcp-share').textContent = 'stop MCP server';
  body.append(linkRow('endpoint', `http://127.0.0.1:${status.port}/mcp`));
  body.append(linkRow('token', status.token));
  body.append(el('p', 'tokens', 'Point your MCP client at the endpoint above with that token as a Bearer token (Authorization header) or a ?token= query parameter.'));
}
async function loadMcp() {
  try { renderMcp(await api.mcpStatus()); } catch (err) { $('mcp-status').textContent = message(err); }
}
$('mcp-share').onclick = async () => {
  $('mcp-status').textContent = '';
  try {
    const status = await api.mcpStatus();
    if (status) { await api.mcpStop(); renderMcp(null); return; }
    $('mcp-status').textContent = 'starting…';
    const r = await api.mcpStart();
    if (r && r.error) { $('mcp-status').textContent = r.error; renderMcp(null); return; }
    $('mcp-status').textContent = r ? '' : 'cancelled.';
    renderMcp(r);
  } catch (err) { $('mcp-status').textContent = message(err); }
};

/* ---------------- chat: "save as file" on code blocks in a reply ---------------- */
const LANG_EXT = {
  javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', python: 'py', py: 'py', java: 'java',
  c: 'c', cpp: 'cpp', 'c++': 'cpp', 'c#': 'cs', csharp: 'cs', go: 'go', golang: 'go', rust: 'rs',
  php: 'php', ruby: 'rb', swift: 'swift', kotlin: 'kt', sql: 'sql', bash: 'sh', shell: 'sh', sh: 'sh',
  html: 'html', json: 'json', yaml: 'yml', yml: 'yml',
};
function guessPath(lang) {
  if (activeRel) return activeRel;
  const ext = LANG_EXT[(lang || '').trim().toLowerCase()] || 'txt';
  return `generated.${ext}`;
}
/** Adds a "save as file" button to every fenced code block renderMarkdown produced inside `root` (a chat reply). */
function addSaveButtons(root) {
  for (const block of root.querySelectorAll('.code')) {
    const head = block.querySelector('.code-head');
    const code = block.querySelector('pre').textContent;
    const lang = block.querySelector('.code-head span').textContent;
    const saveBtn = el('button', 'save-file', 'Save as file');
    head.append(saveBtn);
    saveBtn.onclick = () => {
      if (block.nextSibling && block.nextSibling.classList && block.nextSibling.classList.contains('save-row')) {
        block.nextSibling.remove();
        return;
      }
      const row = el('div', 'save-row');
      const input = document.createElement('input');
      input.value = guessPath(lang);
      const confirmBtn = el('button', '', 'save');
      const cancelBtn = el('button', '', 'cancel');
      const status = el('span', '', '');
      row.append(input, confirmBtn, cancelBtn, status);
      block.after(row);
      input.focus();
      input.select();
      cancelBtn.onclick = () => row.remove();
      confirmBtn.onclick = async () => {
        const rel = input.value.trim();
        if (!rel) return;
        confirmBtn.disabled = true;
        try {
          await saveCodeToFile(rel, code);
          status.textContent = `saved to ${absPath(rel)}`;
          await loadExplorer();
          openFile(rel);
        } catch (err) { status.textContent = message(err); }
        confirmBtn.disabled = false;
      };
    };
  }
}

/* ---------------- chat ---------------- */
async function loadModels(select) {
  const sel = select || $('model');
  const all = await api.models();
  const names = all.filter((m) => !m.offer).map((m) => m.name);
  const option = (m) => { const o = new Option(m.info ? `${m.name} (${m.info})` : m.name, m.name); o.title = m.name; return o; };
  // The one from Settings, else CodeSec's own. Ollama means ":latest" where a name has no tag.
  const full = (n) => (n.includes(':') ? n : `${n}:latest`);
  const chosen = [settings.ai.model, 'codeprotection:latest'].map((want) => names.find((n) => full(n) === full(want))).find(Boolean) || names[0];
  sel.replaceChildren(...all.filter((m) => !m.offer).map(option));
  const offers = all.filter((m) => m.offer);
  if (offers.length) {
    const group = el('optgroup');
    group.label = 'download';
    group.append(...offers.map((m) => { const o = option(m); o.dataset.offer = '1'; return o; }));
    if (!names.length) sel.append(new Option('(none yet)', ''));
    sel.append(group);
  }
  sel.value = chosen || '';
  sel.dataset.before = sel.value;
  sel.onchange = () => {
    const o = sel.selectedOptions[0];
    if (!o || !o.dataset.offer) { sel.dataset.before = sel.value; return; }
    const name = sel.value;
    sel.value = sel.dataset.before; // it cannot answer before it is there
    getModel(name, sel);
  };
  if (names.length || sel === $('vc-model')) return;
  if (sel === $('model')) $('log').replaceChildren(el('p', 'empty', 'No local model found. Download one above, or pull any other with Ollama and reopen this tab.'));
  else $('gen-log').replaceChildren(el('p', 'empty', 'No local model found. Download one in the chat tab first.'));
}

/** Offers the download while the model is not there. */
async function showModelBar() {
  const s = await api.modelStatus();
  $('model-bar').hidden = !s.offer && !s.downloading;
  $('model-get').hidden = !s.offer;
  $('own-model').hidden = $('model-remove').hidden = !s.own; // only the C# version can
}
/** What is in the user's training data folder (see engine/training.js). */
async function showTraining(status = api.trainingStatus()) {
  try {
    const { files, datasets = [], count } = await status;
    const bad = files.filter((f) => f.problem);
    $('training-info').textContent = [
      count ? `${count} ${count === 1 ? 'entry' : 'entries'} from ${files.length - bad.length} file(s)${datasets.length ? `, ${datasets.length} dataset(s)` : ''} and the box below; the ones that fit go with each question` : 'add files with your own examples; the model gets the ones that fit each question',
      ...bad.map((f) => `${f.name} not used: ${f.problem}`),
    ].join(' · ');
  } catch (err) { $('training-info').textContent = message(err); }
}
$('training-open').onclick = () => showTraining(api.trainingOpen());
window.addEventListener('focus', () => { if (!$('win-chat').hidden) showTraining(); }); // back from adding files
// User-typed training text box
async function loadTrainingText() {
  try {
    const text = await api.trainingTextGet();
    $('training-text').value = text;
    $('training-save-status').textContent = '';
  } catch (err) { $('training-save-status').textContent = message(err); }
}
$('training-save').onclick = async () => {
  const text = $('training-text').value;
  try {
    await api.trainingTextSet(text);
    $('training-save-status').textContent = 'saved.';
    showTraining(api.trainingStatus());
    setTimeout(() => { $('training-save-status').textContent = ''; }, 3000);
  } catch (err) { $('training-save-status').textContent = message(err); }
};
$('training-text').oninput = () => { $('training-save-status').textContent = 'unsaved changes.'; };
api.onModelProgress(({ text, name }) => { $(name === 'vix:latest' || !$('vix-get-stop').hidden ? 'vix-get-status' : 'model-status').textContent = text; if (name === 'vix:latest' && !$('model-cancel').hidden) $('model-status').textContent = text; });
/** After a model came or went. */
const refreshModels = () => Promise.all([loadModels(), loadModels($('gen-model')), ...($('vc-model').options.length ? [vcLoadModels()] : []), showModelBar(), showVixBar()]);
/** Downloads one of the models offered, or any other by its name or address, and chooses it in the list it was asked for. */
async function getModel(name, sel = $('model')) {
  if ($('model-get').disabled) return false; // one at a time
  if (sel !== $('model')) showWindow('chat'); // the progress is there
  $('model-bar').hidden = false;
  $('model-get').disabled = $('own-model-get').disabled = true;
  let ok = false;
  $('model-cancel').hidden = false;
  $('model-status').textContent = 'looking for Ollama…';
  try {
    const r = await api.modelDownload(name);
    $('model-status').textContent = r.ok ? '' : r.cancelled ? 'cancelled. What was downloaded is kept for next time.' : r.error;
    ok = !!r.ok;
    if (ok) {
      name = r.name || name;
      $('log').replaceChildren(el('p', 'empty', 'The model is ready. Ask it something.'));
      $('gen-log').replaceChildren(el('p', 'empty', 'Describe what you want below, then generate.'));
      await refreshModels();
      if (name && [...sel.options].some((o) => o.value === name)) sel.value = sel.dataset.before = name;
    }
  } catch (err) { $('model-status').textContent = message(err); }
  $('model-get').disabled = $('own-model-get').disabled = false;
  $('model-cancel').hidden = true;
  return ok;
}
$('own-model').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('own-model-name').value.trim();
  if (name && await getModel(name)) $('own-model-name').value = '';
};
$('model-remove').onclick = async () => {
  const name = $('model').value;
  if (!name) return;
  $('model-remove').disabled = true;
  try {
    if ((await api.modelRemove(name)).ok) { await refreshModels(); $('status').textContent = `${name} was removed.`; }
  } catch (err) { $('model-bar').hidden = false; $('model-status').textContent = message(err); }
  $('model-remove').disabled = false;
};
$('model-get').onclick = () => getModel();
$('model-cancel').onclick = () => api.modelCancel();
let chatWaiting = null; // the "thinking…" line of the running chat turn
let genWaiting = null; // the same for the generate tab
/** OpenMythos shows its answer while writing it, because it can be slow. */
api.onMythosProgress(({ where, state, text }) => {
  const line = where === 'chat' ? chatWaiting : genWaiting;
  if (!line) return;
  line.classList.toggle('writing', !!text);
  line.textContent = text || (state === 'downloading' ? 'getting the OpenMythos model (the first time, this downloads it)…' : 'loading the OpenMythos model…');
  line.scrollIntoView({ block: 'nearest' });
});
api.onChatLookup((label) => { if (chatWaiting) chatWaiting.textContent = `${label}…`; });
$('chat-web').onchange = async () => {
  await api.webSet($('chat-web').checked);
  settings = await api.settingsGet();
  $('chat-web').checked = settings.web.enable;
  if ($('web.enable')) $('web.enable').checked = settings.web.enable; // the Settings form, once built
};
$('chat-file').onchange = () => { history = []; $('log').replaceChildren(); };

$('ask').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || $('send').disabled) return;
  $('text').value = '';
  $('send').disabled = true;
  $('stop').hidden = false;
  const waiting = el('p', 'empty', 'thinking…');
  chatWaiting = waiting;
  $('log').append(el('div', 'you', text), waiting);
  try {
    const reply = await api.chat({ model: $('model').value, rel: $('chat-file').value, history, text });
    history.push({ role: 'user', content: text }, { role: 'assistant', content: reply.text });
    const out = el('div');
    const looked = reply.lookups.flatMap((l) => [l.error ? `${l.label} (failed: ${l.error})` : l.label, ...l.sources.map((s) => `  ${s}`)]).map((t) => el('p', 'lookup', t));
    out.innerHTML = reply.html; // escaped by the engine's Markdown renderer
    addSaveButtons(out);
    if (reply.action) addActionCard(out, reply.action, reply.actionLabel);
    chatWaiting = null;
    waiting.replaceWith(...looked, out);
  } catch (err) {
    chatWaiting = null;
    waiting.textContent = /abort/i.test(message(err)) ? 'stopped.' : message(err);
  }
  $('send').disabled = false;
  $('stop').hidden = true;
};

/**
 * Shows what the model just proposed (one action, per actionInstructions()'s
 * convention) and runs it only on explicit approval - agent-run-action still
 * confirms again in a native dialog, this is the UI-side half of that same
 * gate. Used by both Chat and single-file Generate; `recordHistory` is false
 * for Generate, which has no running conversation of its own to log into (and
 * logging there anyway would leak into Chat's next turn unexpectedly).
 */
function addActionCard(root, action, label, recordHistory = true) {
  const card = el('div', 'action-card');
  card.append(el('p', '', `AI proposes: ${label}`));
  const row = el('div', 'action-card-buttons');
  const approveBtn = el('button', '', 'Approve');
  const denyBtn = el('button', '', 'Deny');
  const status = el('span', '', '');
  row.append(approveBtn, denyBtn, status);
  card.append(row);
  root.append(card);
  const log = (content) => { if (recordHistory) history.push({ role: 'user', content }); };
  denyBtn.onclick = () => {
    approveBtn.disabled = true; denyBtn.disabled = true;
    status.textContent = 'denied.';
    log('[Action denied by user]');
  };
  approveBtn.onclick = async () => {
    approveBtn.disabled = true; denyBtn.disabled = true;
    status.textContent = 'running…';
    try {
      const res = await api.agentRunAction(action);
      if (res.cancelled) { status.textContent = 'cancelled.'; log('[Action cancelled by user]'); return; }
      status.textContent = res.ok ? 'done.' : `failed.`;
      log(`[Action result]\n${res.result}`);
      await loadExplorer();
    } catch (err) {
      status.textContent = message(err);
      log(`[Action result]\nError: ${message(err)}`);
    }
  };
}
$('text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('ask').requestSubmit(); } };
$('stop').onclick = () => api.stop();

/* ---------------- Claude Code in a terminal ---------------- */
let claudeView = 'terminal';
let claudeTermUsed = false; // since the tab was last left
let claudeXterm = null;
let claudeFit = null;
function showClaudeView(view = claudeView) {
  claudeView = view;
  for (const v of ['terminal', 'panel']) $(`claude-view-${v}`).hidden = v !== view;
  document.querySelectorAll('#claude-views button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
  if (view === 'terminal' && claudeXterm) { claudeFit.fit(); claudeXterm.focus(); }
}
$('claude-views').onclick = (e) => { if (e.target.dataset.view) showClaudeView(e.target.dataset.view); };

function claudeTermStopped(text) {
  $('claude-term-start').hidden = false;
  $('claude-term-stop').hidden = true;
  $('claude-term-status').textContent = text;
}
function createClaudeXterm() {
  claudeXterm = new Terminal({ fontFamily: '"Cascadia Code", Consolas, monospace', fontSize: 13 });
  themeTerminal(claudeXterm);
  copySelection(claudeXterm);
  claudeFit = new FitAddon.FitAddon();
  claudeXterm.loadAddon(claudeFit);
  claudeXterm.open($('claude-term'));
  // Let the browser paste. Ctrl+C always reaches Claude Code: selecting has copied already.
  claudeXterm.attachCustomKeyEventHandler((e) => !(e.ctrlKey && !e.altKey && e.key === 'v'));
  claudeXterm.onData(async (d) => {
    try {
      if (!await api.claudeTermWrite(d)) return;
      await $('claude-term-start').onclick();
      if ($('claude-term-start').hidden) $('claude-term-status').textContent = 'Claude forgot the conversation. This is a new one.';
    } catch (err) { claudeTermStopped(message(err)); }
  });
  claudeXterm.onResize(({ cols, rows }) => api.claudeTermResize({ cols, rows }));
  new ResizeObserver(() => { if ($('claude-term').clientHeight) claudeFit.fit(); }).observe($('claude-term'));
}
$('claude-term-start').onclick = async () => {
  if ([...openTabs.values()].some((t) => t.dirty)) { $('claude-term-status').textContent = 'save your open files first, so Claude sees your changes.'; return; }
  if (!claudeXterm) createClaudeXterm();
  claudeXterm.reset();
  claudeFit.fit();
  $('claude-term-start').hidden = true;
  $('claude-term-stop').hidden = false;
  $('claude-term-status').textContent = 'Claude Code is running. Rescan after it changes code to update the findings.';
  claudeTermUsed = true;
  try { await api.claudeTermStart({ cols: claudeXterm.cols, rows: claudeXterm.rows }); claudeXterm.focus(); } catch (err) { claudeTermStopped(message(err)); }
};
$('claude-term-stop').onclick = async () => { await api.claudeTermStop(); claudeTermStopped('stopped.'); };
api.onClaudeTermData((d) => { claudeTermUsed = true; claudeXterm.write(d); });
api.onClaudeTermExit((code) => claudeTermStopped(code ? `Claude Code ended (code ${code}).` : 'Claude Code ended.'));

/* ---------------- Claude (Agent SDK) ---------------- */
const claudeCards = new Map(); // ask id -> { card, note }
function claudeAppend(node) {
  const log = $('claude-log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(node);
  if (atEnd) log.scrollTop = log.scrollHeight;
}

/** An approval, or Claude's own multiple-choice questions. The turn waits until it is answered. */
function claudeAskCard(ask) {
  const card = el('div', 'claude-ask');
  const buttons = el('div');
  const reply = (decision, note, answers) => {
    claudeCards.get(ask.id).note = note;
    api.claudeAnswer(ask.id, { decision, answers });
  };
  const button = (label, onclick) => { const b = el('button', '', label); b.type = 'button'; b.onclick = onclick; buttons.append(b); };
  if (ask.questions) {
    const fields = ask.questions.map((q, i) => {
      card.append(el('p', '', q.question));
      const boxes = q.options.map((o) => {
        const label = el('label');
        const box = el('input'); box.type = q.multiSelect ? 'checkbox' : 'radio'; box.name = `claude-q-${ask.id}-${i}`; box.value = o.label;
        label.append(box, ` ${o.label}${o.description ? ` — ${o.description}` : ''}`);
        card.append(label);
        return box;
      });
      const other = el('input'); other.type = 'text'; other.placeholder = 'or type your own answer';
      card.append(other);
      return { q, boxes, other };
    });
    button('answer', () => {
      const answers = {};
      for (const { q, boxes, other } of fields) {
        const value = other.value.trim() || boxes.filter((b) => b.checked).map((b) => b.value).join(', ');
        if (!value) { other.focus(); return; }
        answers[q.question] = value;
      }
      reply('allow', Object.values(answers).join(' · '), answers);
    });
    button('skip', () => reply('deny', 'skipped'));
  } else {
    card.append(el('p', '', `Claude wants to use ${ask.tool}${ask.reason ? ` — ${ask.reason}` : ''}`), el('pre', '', ask.detail));
    button('allow once', () => reply('allow', 'allowed'));
    if (ask.canRemember) button('allow similar in this conversation', () => reply('session', 'allowed for this conversation'));
    button('deny', () => reply('deny', 'denied'));
  }
  card.append(buttons);
  claudeCards.set(ask.id, { card, buttons, note: 'stopped' });
  claudeAppend(card);
  card.scrollIntoView({ block: 'nearest' });
}

function showClaudeEvent(e) {
  if (e.type === 'you') claudeAppend(el('div', 'you', e.text));
  else if (e.type === 'text') { const out = el('div'); out.innerHTML = e.html; claudeAppend(out); } // escaped by the engine's Markdown renderer
  else if (e.type === 'tool') claudeAppend(el('div', 'claude-tool', `› ${e.text}`));
  else if (e.type === 'ask') claudeAskCard(e);
  else if (e.type === 'reset') { $('claude-log').replaceChildren(); $('claude-status').textContent = ''; if (claudeXterm) { claudeXterm.reset(); claudeTermStopped('project changed. Start again to work on this one; its last conversation continues.'); } if (e.log.length) { e.log.forEach(showClaudeEvent); $('claude-status').textContent = 'your earlier conversation about this project. /forget deletes it.'; } } else if (e.type === 'ask-closed') {
    const { card, buttons, note } = claudeCards.get(e.id);
    claudeCards.delete(e.id);
    buttons.replaceChildren(el('span', '', note));
    card.querySelectorAll('input').forEach((i) => { i.disabled = true; });
  }
}
api.onClaude(showClaudeEvent);

$('claude-ask').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('claude-text').value.trim();
  if (!text || $('claude-send').disabled) return;
  if (text === '/forget') {
    try {
      await api.claudeForget();
      $('claude-text').value = '';
      $('claude-log').replaceChildren();
      $('claude-status').textContent = 'Claude forgot the conversation.';
    } catch (err) { $('claude-status').textContent = `not forgotten: ${message(err)}`; }
    return;
  }
  if ($('claude-mode').value === 'ask' && [...openTabs.values()].some((t) => t.dirty)) {
    $('claude-status').textContent = 'save your open files first, so Claude sees your changes and saving later does not undo its edits.';
    return;
  }
  $('claude-text').value = '';
  $('claude-send').disabled = $('claude-mode').disabled = $('claude-new').disabled = true;
  $('claude-stop').hidden = false;
  $('claude-status').textContent = 'working…';
  claudeAppend(el('div', 'you', text));
  try {
    const r = await api.claudeSend({ text, mode: $('claude-mode').value });
    if (r.cancelled) $('claude-text').value = text;
    $('claude-status').textContent = r.cancelled ? 'not sent.' : r.stopped ? 'stopped.' : r.costUsd ? `done. about $${r.costUsd.toFixed(2)} so far in this conversation (estimate)` : 'done.';
  } catch (err) {
    claudeAppend(el('p', 'empty', message(err)));
    $('claude-status').textContent = 'failed.';
  }
  $('claude-send').disabled = $('claude-mode').disabled = $('claude-new').disabled = false;
  $('claude-stop').hidden = true;
  settings = await api.settingsGet(); // the first message may have turned Claude on
  $('settings-form').replaceChildren(); // rebuilt from the current settings when next opened
  await refreshOpenTabsFromDisk();
};
$('claude-text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('claude-ask').requestSubmit(); } };
$('claude-stop').onclick = () => api.claudeStop();
$('claude-new').onclick = async () => { await api.claudeReset(); $('claude-log').replaceChildren(); $('claude-status').textContent = 'new conversation.'; };
$('claude-key').onclick = async () => {
  $('claude-key-form').hidden = !$('claude-key-form').hidden;
  $('claude-status').textContent = await api.claudeHasKey() ? 'using your saved API key.' : 'no key saved. To use a Claude account, switch to the terminal.';
};
async function saveClaudeKey(key) {
  try {
    await api.claudeSetKey(key);
    $('claude-key-form').hidden = true;
    $('claude-status').textContent = key ? 'key saved, encrypted on this computer.' : 'key removed.';
  } catch (err) { $('claude-status').textContent = message(err); }
  $('claude-key-input').value = '';
}
$('claude-key-form').onsubmit = (e) => { e.preventDefault(); const key = $('claude-key-input').value.trim(); if (key) saveClaudeKey(key); };
$('claude-key-clear').onclick = () => saveClaudeKey('');

/* ---------------- generate ---------------- */
/** Creates rel if it doesn't exist yet, else overwrites it. Shared by Generate's insert/scaffold and Chat's "save as file". */
async function saveCodeToFile(rel, code) {
  try {
    await api.generateInsert({ rel, code, create: true });
  } catch (err) {
    if (!/already exists/i.test(message(err))) throw err;
    await api.generateInsert({ rel, code, create: false });
  }
}

let lastGenerated = null;
let lastScaffold = null;
$('gen-ask').onsubmit = async (e) => {
  e.preventDefault();
  const prompt = $('gen-text').value.trim();
  if (!prompt || $('gen-send').disabled) return;
  $('gen-send').disabled = true;
  $('gen-stop').hidden = false;
  $('gen-insert-bar').hidden = true;
  $('gen-files-bar').hidden = true;
  const scaffold = $('gen-scaffold').checked;
  const waiting = el('p', 'empty', scaffold ? 'scaffolding…' : 'generating…');
  genWaiting = waiting;
  $('gen-log').replaceChildren(el('div', 'you', prompt), waiting);
  try {
    if (scaffold) {
      const result = await api.generateScaffold({ model: $('gen-model').value, prompt, lang: $('gen-lang').value });
      lastScaffold = result;
      waiting.replaceWith(renderScaffoldResult(result));
      renderFilesBar(result.files);
    } else {
      const result = await api.generateCode({ model: $('gen-model').value, rel: activeRel, prompt, lang: $('gen-lang').value });
      lastGenerated = result;
      const out = el('div');
      const pre = el('pre'); pre.textContent = result.code;
      out.append(pre);
      const notes = el('div'); notes.innerHTML = result.notesHtml; // escaped by the engine's Markdown renderer, same as chat
      out.append(notes);
      if (result.action) addActionCard(out, result.action, result.actionLabel, false);
      waiting.replaceWith(out);
      $('gen-path').value = activeRel || '';
      $('gen-insert-bar').hidden = false;
    }
  } catch (err) {
    waiting.textContent = /abort/i.test(message(err)) ? 'stopped.' : message(err);
  }
  genWaiting = null;
  $('gen-send').disabled = false;
  $('gen-stop').hidden = true;
};
$('gen-text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('gen-ask').requestSubmit(); } };
$('gen-stop').onclick = () => api.generateStop();
$('gen-copy').onclick = () => { if (lastGenerated) navigator.clipboard.writeText(lastGenerated.code); };
$('gen-insert').onclick = async () => {
  const rel = $('gen-path').value.trim();
  if (!rel || !lastGenerated) return;
  $('gen-insert').disabled = true;
  try {
    await saveCodeToFile(rel, lastGenerated.code);
    $('gen-insert-status').textContent = `saved to ${rel}.`;
    await loadExplorer();
    openFile(rel);
  } catch (err) { $('gen-insert-status').textContent = message(err); }
  $('gen-insert').disabled = false;
};

function renderScaffoldResult(result) {
  const out = el('div');
  for (const f of result.files) {
    out.append(el('h3', '', f.path || '(untitled file)'));
    const pre = el('pre'); pre.textContent = f.code;
    out.append(pre);
  }
  const notes = el('div'); notes.innerHTML = result.notesHtml; // escaped by the engine's Markdown renderer, same as chat
  out.append(notes);
  return out;
}

function renderFilesBar(files) {
  const list = $('gen-files-list');
  list.replaceChildren();
  for (const f of files) {
    const row = el('div', 'gen-file-row');
    const check = document.createElement('input');
    check.type = 'checkbox'; check.checked = true; check.dataset.path = f.path;
    const label = el('label', '', f.path || '(untitled file)');
    label.prepend(check);
    row.append(label);
    list.append(row);
  }
  $('gen-files-status').textContent = '';
  $('gen-files-bar').hidden = !files.length;
}
$('gen-create-all').onclick = async () => {
  if (!lastScaffold) return;
  $('gen-create-all').disabled = true;
  const checks = [...$('gen-files-list').querySelectorAll('input[type=checkbox]')];
  let created = 0, skipped = 0, failed = 0;
  for (const check of checks) {
    if (!check.checked || !check.dataset.path) { skipped++; continue; }
    const file = lastScaffold.files.find((f) => f.path === check.dataset.path);
    try { await saveCodeToFile(check.dataset.path, file.code); created++; } catch { failed++; }
  }
  $('gen-files-status').textContent = `created ${created}${skipped ? `, skipped ${skipped}` : ''}${failed ? `, failed ${failed}` : ''}.`;
  await loadExplorer();
  $('gen-create-all').disabled = false;
};

/* ---------------- settings ---------------- */
const SCHEMA = [
  { title: 'Appearance', fields: [
    { key: 'appearance', label: 'colours', type: 'select', options: ['dark', 'light', 'system'], hint: 'system = whatever this computer is set to. A theme picked with "Preferences: Color Theme" colours everything instead; changing this goes back to CodeSec\'s own colours.' },
  ] },
  { title: 'AI', fields: [
    { key: 'noAi', label: 'turn off all AI', type: 'bool', hint: 'on until you uncheck it. Hides and blocks chat, generate, Claude, AI actions, AI fuzz inputs, tasks, the PentAGI / HexStrike integrations and the MCP server; scanning, fixes and everything else keep working. Your AI settings are kept while it is off.' },
  ] },
  { title: 'Editor', fields: [
    { key: 'editor.languageServers', label: 'language servers', type: 'bool', hint: 'completion, automatic imports, hover, go to definition and problems from a language server. JavaScript, TypeScript and Python are built in; C/C++, Go, PHP, Lua, Bash and Rust use the one installed on this computer. CodeSec does not let them run the project\'s code or download packages; Rust\'s asks first, because it cannot work without the project\'s build tools. Restart CodeSec after changing this' },
  ] },
  { title: 'Ghost text', ai: true, fields: [
    { key: 'editor.ghostText', label: 'suggest while typing', type: 'bool', hint: 'an on-device model shows in grey what could come next: Tab takes it, Ctrl+Right takes one word, Esc hides it' },
    { key: 'ai.ghostModel', label: 'model for it', type: 'text', hint: 'empty = Vix or another installed model that is made to fill in code, or else the model below' },
  ] },
  { title: 'Problems', fields: [
    { key: 'lint.enable', label: 'lint', type: 'bool', hint: 'checks all code for syntax errors and likely mistakes, while you type and on every scan' },
    { key: 'lint.compilers', label: 'use installed compilers', type: 'bool', hint: 'lets compilers found on this machine (python, php, gcc, ...) check syntax; they never run the project\'s code' },
  ] },
  { title: 'Scanning', fields: [
    { key: 'minimumSeverity', label: 'minimum severity', type: 'select', options: ['low', 'medium', 'high', 'critical'] },
    { key: 'disabledRules', label: 'disabled rules', type: 'list', hint: 'comma-separated rule IDs, e.g. PHP002, GEN004' },
    { key: 'exclude', label: 'exclude globs', type: 'lines', hint: 'one glob per line, e.g. **/node_modules/**' },
  ] },
  { title: 'On-device AI', ai: true, fields: [
    { key: 'ai.enable', label: 'enable', type: 'bool' },
    { key: 'ai.provider', label: 'provider', type: 'select', options: ['ollama', 'openai'] },
    { key: 'ai.endpoint', label: 'endpoint', type: 'text' },
    { key: 'ai.model', label: 'model', type: 'text' },
    { key: 'ai.allowRemoteEndpoint', label: 'allow remote endpoint', type: 'bool', hint: 'off = refuses to send code anywhere but localhost' },
    { key: 'ai.timeoutSeconds', label: 'timeout (s)', type: 'number' },
    { key: 'ai.maxTokens', label: 'max tokens', type: 'number', hint: '0 = model default' },
  ] },
  { title: 'Fuzzing', fields: [
    { key: 'fuzz.enableRun', label: 'allow running cases', type: 'bool', hint: 'off = harness is written only, never executed' },
    { key: 'fuzz.delivery', label: 'delivery', type: 'select', options: ['stdin', 'arg', 'http'] },
    { key: 'fuzz.command', label: 'command', type: 'text', hint: 'e.g. ./target or python app.py ({} marks the input for arg delivery)' },
    { key: 'fuzz.url', label: 'url (http delivery)', type: 'text' },
    { key: 'fuzz.maxCases', label: 'max cases', type: 'number' },
    { key: 'fuzz.timeoutMs', label: 'per-case timeout (ms)', type: 'number' },
    { key: 'fuzz.okExitCodes', label: 'ok exit codes', type: 'list', hint: 'comma-separated, e.g. 0' },
  ] },
  { title: 'Dependency CVE check', fields: [
    { key: 'cve.enableOnline', label: 'enable online check', type: 'bool' },
    { key: 'cve.endpoint', label: 'OSV endpoint', type: 'text' },
  ] },
  { title: 'Integrations (PentAGI / HexStrike)', ai: true, fields: [
    { key: 'integrations.baseUrl', label: 'base URL override', type: 'text', hint: 'leave empty to use the detected server' },
    { key: 'integrations.pentagiPath', label: 'PentAGI folder', type: 'text' },
    { key: 'integrations.pentagiCommand', label: 'PentAGI command', type: 'text' },
    { key: 'integrations.hexstrikePath', label: 'HexStrike folder', type: 'text' },
    { key: 'integrations.hexstrikeCommand', label: 'HexStrike command', type: 'text' },
  ] },
  { title: 'Cloud / collaborate', fields: [
    { key: 'collab.approve', label: 'ask me before anyone joins', type: 'bool', hint: 'whoever opens your link waits until you let them in. With the Discord button people always wait' },
    { key: 'collab.secrets', label: 'also keep secret', type: 'lines', hint: 'one file, folder or glob per line, e.g. config/production.json. Guests see the name but not the contents. .env files, private keys, credentials and the like are always kept secret; put ! in front to share one after all, e.g. !public.pem' },
    { key: 'collab.ngrokCommand', label: 'ngrok command', type: 'text', hint: 'binary name or full path, used by "get public link" in the Cloud tab' },
    { key: 'collab.cloudflaredCommand', label: 'cloudflared command', type: 'text', hint: 'binary name or full path, used by "use my domain" in the Cloud tab' },
    { key: 'collab.ghCommand', label: 'gh (GitHub CLI) command', type: 'text', hint: 'binary name or full path, used by "Publish to GitHub" in the Git tab' },
  ] },
  { title: 'Discord', fields: [
    { key: 'discord.enable', label: 'show CodeSec on my profile', type: 'bool', hint: 'Discord shows that you are using CodeSec, and since when. Needs the Discord program running on this computer' },
    { key: 'discord.names', label: 'with file and project names', type: 'bool', hint: 'off = only "Editing code". On, everyone who can see your activity sees the name of the open file and project' },
    { key: 'discord.editing', label: 'text with a file open', type: 'text', hint: 'only used while names are shown. In all of these texts, {file}, {project} and {people} are filled in; file and project stay empty while names are not shown. Leave a text empty to hide that line' },
    { key: 'discord.noFile', label: 'text otherwise', type: 'text' },
    { key: 'discord.project', label: 'second line', type: 'text', hint: 'only used while names are shown' },
    { key: 'discord.sharing', label: 'second line while sharing', type: 'text' },
    { key: 'discord.button', label: 'text on the button', type: 'text', hint: 'at most 32 characters; empty = Join in browser' },
    { key: 'discord.appId', label: 'application ID', type: 'text', hint: 'empty = CodeSec. Discord shows the name and picture of the application with this ID; you can make your own at discord.com/developers/applications' },
    { key: 'discord.invite', label: 'let people join', type: 'bool', hint: 'while you share a project in the Cloud tab, people can join it from Discord, in their browser. Everyone who can see your activity can, and always waits until you let them in' },
    { key: 'discord.joinBy', label: 'how they join', type: 'select', options: ['both', 'button', 'invite'], hint: 'button = on your profile, for everyone. invite = a game invite you send in a chat; on a computer only for people with CodeSec, Discord turned on and the same application ID. both = the button and the invite, if Discord takes them together' },
  ] },
  { title: 'Agent actions (Chat)', ai: true, fields: [
    { key: 'agent.enableActions', label: 'allow AI to propose actions', type: 'bool', hint: 'off = Chat never offers an Approve button; on = each action still needs your approval' },
    { key: 'agent.shell', label: 'default shell', type: 'select', options: ['powershell', 'cmd', 'bash'] },
  ] },
  { title: 'Web access (Chat)', ai: true, fields: [
    { key: 'web.enable', label: 'enable', type: 'bool', hint: 'the on-device model may search the web and read public pages; queries and page addresses go to Exa (mcp.exa.ai)' },
  ] },
  { title: 'Vix', ai: true, fields: [
    { key: 'vix.show', label: 'show Vix on the right side', type: 'bool', hint: 'an assistant that uses Qwen2.5-Coder 7B, or another model you choose in her tab. The Vix button at the top right does the same. She runs on this computer and asks before she changes or runs anything' },
    { key: 'vix.guests', label: 'let guests chat with Vix', type: 'bool', hint: 'people you share a project with in the Cloud tab can talk to her in their browser. For them she cannot open, change or run files, but she uses this computer to answer' },
    { key: 'vix.size', label: 'size', type: 'select', options: ['auto', 'normal', 'light'], hint: 'of her own model. normal is a 4.7 GB download, light 3.8 GB for computers with less than 12 GB of memory; auto chooses by that. After a change, the Vix tab offers the other one' },
  ] },
  { title: 'Verbose log', ai: true, only: 'log', fields: [ // only the C# version has it
    { key: 'log.verbose', label: 'log Chat, Generate and Vix', type: 'bool', hint: 'writes everything sent to the on-device model, its answers, Vix\'s tools, errors and timings to ai.log on this computer. That includes your code and conversations, so look through it before you give it to someone. At 10 MB a new file is started, and one old one is kept' },
    { key: 'log.open', label: 'log folder', type: 'button', text: 'open', run: () => api.logOpen() },
  ] },
  { title: 'VixCode (online)', ai: true, fields: [
    { key: 'vixcode.clientId', label: 'app ID', type: 'text', hint: 'only for your own copy of CodeSec: its client ID on vixcode.demoness.site, which starts with app_. Empty = the built-in one' },
  ] },
  { title: 'Chats', ai: true, only: 'chats', fields: [ // only the C# version has it
    { key: 'chats.claude', label: 'Claude', type: 'bool', hint: 'each one you uncheck is gone from the chat screen, and is stopped and blocked, also for guests of a shared project. Its conversations are kept' },
    { key: 'chats.claudeCode', label: 'Claude Code', type: 'bool' },
    { key: 'chats.codex', label: 'Codex', type: 'bool' },
    { key: 'chats.opencode', label: 'opencode', type: 'bool' },
    { key: 'chats.copilot', label: 'GitHub Copilot', type: 'bool' },
    { key: 'chats.local', label: 'Local model', type: 'bool' },
    { key: 'chats.generate', label: 'Generate', type: 'bool' },
  ] },
  { title: 'Working without asking', ai: true, only: 'chats', fields: [
    { key: 'claude.auto', label: 'Claude and Claude Code', type: 'bool', hint: 'allows the mode "auto", which you choose below the message: it then changes files and runs commands in the project by itself. Without this you are asked once more when you choose it' },
    { key: 'codex.auto', label: 'Codex', type: 'bool' },
    { key: 'opencode.auto', label: 'opencode', type: 'bool' },
    { key: 'copilot.auto', label: 'GitHub Copilot', type: 'bool' },
  ] },
  { title: 'Claude (online)', ai: true, fields: [
    { key: 'claude.enable', label: 'enable', type: 'bool', hint: 'sends your messages and the files Claude reads to Anthropic' },
    { key: 'claude.model', label: 'model', type: 'text', hint: 'empty = default; otherwise e.g. opus, sonnet, haiku or a full model name' },
  ] },
  { title: 'Projects on a server', only: 'remote', fields: [ // only the C# version has it
    { key: 'remote.forwardPorts', label: 'forward web ports', type: 'bool', hint: 'a web server that you start there can be opened at a port of this computer, by nobody else. The Cloud tab lists them' },
  ] },
  { title: 'Codex (online)', ai: true, only: 'codex', fields: [ // only the C# version has it
    { key: 'codex.enable', label: 'enable', type: 'bool', hint: 'sends your messages and the files Codex reads to OpenAI' },
    { key: 'codex.model', label: 'model', type: 'text', hint: 'empty = default; the Codex tab of the chat lists the others' },
  ] },
  { title: 'opencode (online)', ai: true, only: 'opencode', fields: [
    { key: 'opencode.enable', label: 'enable', type: 'bool', hint: 'sends your messages and the files opencode reads to the company whose model you choose' },
    { key: 'opencode.model', label: 'model', type: 'text', hint: 'empty = default; the opencode tab of the chat lists the others' },
  ] },
  { title: 'GitHub Copilot (online)', ai: true, only: 'copilot', fields: [
    { key: 'copilot.enable', label: 'enable', type: 'bool', hint: 'sends your messages and the files Copilot reads to GitHub' },
    { key: 'copilot.model', label: 'model', type: 'text', hint: 'empty = default; the Copilot tab of the chat lists the others' },
  ] },
  { title: 'Build & test', fields: [
    { key: 'build.command', label: 'build command', type: 'text', hint: 'empty = auto-detect (npm run build, go build, cargo build, make, ...). Used by "compile project" in the Problems tab, the AI\'s "build the project" action and MCP\'s build_project tool.' },
    { key: 'test.command', label: 'test command', type: 'text', hint: 'empty = auto-detect (npm test, go test, cargo test, pytest, ...). Used by "run the tests" and MCP\'s test_project tool.' },
  ] },
  { title: 'MCP server', ai: true, fields: [
    { key: 'mcp.port', label: 'port', type: 'number', hint: '0 = pick a free port automatically. Start/stop it, and see its URL and token, from the Cloud tab.' },
  ] },
];
/** Groups that this version of CodeSec has. */
const settingGroups = () => SCHEMA.filter((g) => !g.only || settings[g.only]);
const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
const setPath = (obj, key, val) => { const ks = key.split('.'); let o = obj; for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]]; o[ks[ks.length - 1]] = val; };

function buildSettingsForm() {
  const form = $('settings-form');
  form.replaceChildren();
  for (const group of settingGroups()) {
    const fs = el('fieldset', group.ai ? 'ai-part' : '');
    fs.append(el('legend', '', group.title));
    for (const f of group.fields) {
      const row = el('div', 'row');
      const label = el('label', 'field', f.label);
      label.htmlFor = f.key;
      let input;
      const value = getPath(settings, f.key);
      if (f.type === 'select') {
        input = el('select'); input.id = f.key;
        input.append(...f.options.map((o) => new Option(o, o, false, o === value)));
      } else if (f.type === 'bool') {
        input = el('input'); input.type = 'checkbox'; input.id = f.key; input.checked = !!value;
      } else if (f.type === 'button') {
        input = el('button', '', f.text); input.type = 'button'; input.id = f.key;
        input.onclick = () => f.run().catch((err) => { $('settings-status').textContent = message(err); });
      } else if (f.type === 'number') {
        input = el('input'); input.type = 'number'; input.id = f.key; input.value = value;
      } else if (f.type === 'list') {
        input = el('input'); input.type = 'text'; input.id = f.key; input.value = (value || []).join(', ');
      } else if (f.type === 'lines') {
        input = el('textarea'); input.id = f.key; input.value = (value || []).join('\n');
      } else {
        input = el('input'); input.type = 'text'; input.id = f.key; input.value = value || '';
      }
      row.append(label, input);
      fs.append(row);
      if (f.hint) fs.append(el('p', 'hint', f.hint));
    }
    form.append(fs);
  }
}

$('settings-save').onclick = async () => {
  const next = JSON.parse(JSON.stringify(settings));
  for (const group of settingGroups()) {
    for (const f of group.fields) {
      if (f.type === 'button') continue;
      const input = $(f.key);
      if (f.type === 'select') setPath(next, f.key, input.value);
      else if (f.type === 'bool') setPath(next, f.key, input.checked);
      else if (f.type === 'number') setPath(next, f.key, Number(input.value) || 0);
      else if (f.type === 'list') setPath(next, f.key, input.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => (/^\d+$/.test(s) ? Number(s) : s)));
      else if (f.type === 'lines') setPath(next, f.key, input.value.split('\n').map((s) => s.trim()).filter(Boolean));
      else setPath(next, f.key, input.value);
    }
  }
  const repaint = next.appearance !== settings.appearance;
  settings = await api.settingsSet(next);
  if (repaint) await setAppearance(settings.appearance);
  applyNoAi();
  useTheme(settings.extensions.theme);
  $('chat-web').checked = settings.web.enable;
  $('settings-status').textContent = 'saved. rescan to apply scanning changes.';
  setTimeout(() => { $('settings-status').textContent = ''; }, 4000);
};

/** Another CodeSec window changed the settings, which all of them share. */
api.onSettingsChanged((next) => {
  if (!settings) return; // still starting; it reads them itself
  settings = next;
  applyNoAi();
  useTheme(settings.extensions.theme);
  $('chat-web').checked = settings.web.enable;
  if ($('win-settings').hidden) $('settings-form').replaceChildren(); else { buildSettingsForm(); $('settings-status').textContent = 'changed in another CodeSec window.'; }
});

/* ---------------- scan events ---------------- */
api.onScanning(({ root, count }) => {
  if (projectRoot !== root) { projectRoot = root; closeOtherProjectsTabs(); }
  $('cwd').textContent = basename(root.replace(/\\/g, '/')) || root;
  $('commands').title = `${root}\nSearch every command (Ctrl+Shift+P or F1)`;
  $('status').textContent = `scanning… ${count || ''}`;
  $('rescan').disabled = $('export').disabled = true;
});
let lintedRoot = null;
api.onScanned((data) => {
  if (data.root !== lintedRoot) { for (const m of Object.values(codeProblems)) m.clear(); outsideFiles.clear(); $('compile-status').textContent = ''; }
  lintedRoot = data.root;
  projectRoot = data.root;
  results = data.results;
  setProblems('lint', data.problems);
  shareTabs();
  for (const tab of openTabs.values()) if (tab.dirty || tab.outside) lintSoon(tab); // the scan read the disk, not what is being typed
  hasInfo = data.hasInfo;
  const total = results.reduce((n, r) => n + r.findings.length, 0);
  $('status').textContent = `${data.only ? `${data.only} — ` : ''}${total} finding(s), ${data.count} file(s) scanned`;
  $('rescan').disabled = $('export').disabled = false;
  $('map-body').replaceChildren(el('p', 'empty', hasInfo ? 'Run the project map.' : 'Open a folder (not a single file) to map a project.'));
  $('deps-body').replaceChildren(el('p', 'empty', hasInfo ? 'Check dependencies for known CVEs.' : 'Open a folder (not a single file) to check dependencies.'));
  $('int-body').replaceChildren(el('p', 'empty', hasInfo ? 'Export a handoff for PentAGI / HexStrike AI.' : 'Open a folder (not a single file) to export targets.'));
  renderProblems();
  renderChatFiles();
  loadExplorer();
  rebuildDecorations(); // refresh finding markers for the active tab, if any
  if (!$('win-git').hidden) loadGit();
  if (data.fromCollab) refreshOpenTabsFromDisk();
});

/**
 * A connected Cloud collaborator just changed something on disk - so far that
 * only ever updated the Explorer/findings (one-way: guest -> host's project
 * view). Any tab the host already has open for a file the guest touched
 * stayed stale until it was closed and reopened by hand. This re-reads every
 * open tab from disk and refreshes it in place (skipping any the host has
 * unsaved edits in, so a local edit is never silently clobbered).
 */
async function refreshOpenTabsFromDisk() {
  if (liveOn) await api.collabLiveSync(wb());
  for (const [rel, tab] of [...openTabs]) {
    if (tab.root !== projectRoot) continue;
    let content;
    try { content = await api.read(rel); } catch { continue; } // deleted or otherwise unreadable right now; leave the tab as is
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    refreshTabFromDisk(rel, content, eol);
  }
  renderTabs(); // a tab that was skipped for being dirty still shows its usual dot; nothing else to redraw here
}
api.onProblem((text) => { $('status').textContent = text; });

$('new-window').onclick = () => api.newWindow();
$('folder').onclick = () => api.openFolder();
$('file').onclick = () => api.openFile();
$('rescan').onclick = () => api.rescan();
$('export').onclick = () => api.exportReport();

document.addEventListener('click', (e) => {
  if (e.target.matches('button.copy')) navigator.clipboard.writeText(e.target.closest('.code').querySelector('pre').textContent);
  if (e.target.matches('a.ln')) jumpToLine(Number(e.target.dataset.line) - 1);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files[0]) api.drop(e.dataTransfer.files[0]);
});

(async () => {
  await pageRead;
  features = await api.features();
  settings = await api.ready();
  if (editor && !settings.editor.languageServers) useBuiltInScripts(true);
  applyNoAi();
  $('chat-web').checked = settings.web.enable;
  setTimeout(() => { if (!projectRoot) vsStart(); }, 700); // with a project, its scan does
  const asked = await api.joinLink(); // started by a codesec:// link
  if (asked) askToJoin(asked);
})();
