'use strict';
// CodeSec's window: VS Code's workbench (vscode-ui/) in a frame that fills it, run by the
// extension server that vscode-host.js starts. CodeSec's own screens are views in its activity
// bar. They are drawn here, over the place the frame says the view has, because extensions
// draw in the frame and this page can do things they must not.
//
// The editor CodeSec had before is still here, as the "classic" one: for single files on a
// server, and when the extension server cannot run. Uses names from app.js and the scripts after it.
let vsFrame = null;     // { frame, origin, root, ready }
let vsStarting = null;  // the promise of a start under way
let vsWaiting = null;   // while extensions are being installed
let vsDirty = new Set(); // files with unsaved changes over there
let vsColours = null;   // the last colours it sent
let classic = false;
/** Whether the new editor is the one on screen. */
const wb = () => !classic && !!(vsFrame && vsFrame.ready);

function vsSend(data) { if (vsFrame && vsFrame.ready) vsFrame.frame.contentWindow.postMessage(data, vsFrame.origin); }
const vsRun = (command) => vsSend({ type: 'run', command });
/** VS Code waits for the focus before it asks whether to trust the folder. */
function vsFocus() { if (wb()) vsFrame.frame.focus(); }

function vsFindings() {
  if (!vsFrame || vsFrame.root !== projectRoot) return;
  const pick = ({ line, col, endLine, endCol, title, why, severity, ruleId }) => ({ line, col, endLine, endCol, title, why, severity, ruleId });
  vsSend({ type: 'findings', results: results.map(({ file, findings }) => ({ file, findings: findings.map(pick) })) });
}
/** Opens a file in the new editor. `outside`: `rel` is a full path then. */
function vsOpenFile(rel, line, outside, col) {
  if (outside && outside.server) { setClassic(true); return openFile(rel, line, outside); }
  vsSend(outside ? { type: 'open', path: `/${rel.replace(/\\/g, '/').replace(/^\//, '')}`, line, col } : { type: 'open', file: rel, line, col });
  if (!outside) activeRel = rel;
  return Promise.resolve();
}

/* ---------------- starting ---------------- */
function vsNote(...nodes) { $('vs-body').querySelectorAll('.empty').forEach((n) => n.remove()); if (nodes.length) { const p = el('p', 'empty'); p.append(...nodes); $('vs-body').append(p); } }

/** What the workbench has a view for: CodeSec's screens, and Vix on the right. */
const PLACED = [...WINDOWS, 'vix'];

function setClassic(on) {
  if (liveOn && on !== classic) { if (on) vsSend({ type: 'live', on: false }); else detachTabs(); }
  classic = on;
  document.body.classList.toggle('classic', on);
  placeVix();
  $('back').hidden = !on || !vsFrame;
  if (on) {
    placeScreens({ views: [], holes: [], modal: false });
    showWindow('findings');
    loadExplorer();
    if (editor) editor.layout();
    if (liveOn) attachTabs();
  } else {
    activeRel = null;
    for (const w of PLACED) $(`win-${w}`).hidden = true;
    if (vsViews) placeScreens(vsViews);
    if (liveOn) vsSend({ type: 'live', on: true });
    vsFocus();
  }
}

/** Starts the workbench for the open project, or again when another one was opened. */
async function vsStart() {
  if (vsStarting) { await vsStarting; if (vsFrame && vsFrame.root === projectRoot) return; }
  let done;
  vsStarting = new Promise((r) => { done = r; });
  try {
    // The last project's files must not stay on screen while the next one's server is prepared.
    if (vsFrame && projectRoot && vsFrame.root !== projectRoot) { vsFrame.frame.remove(); vsFrame = null; vsViews = null; placeScreens({ views: [], holes: [], modal: false }); }
    if (!vsFrame) vsNote('Starting the editor…');
    const answer = await api.vscodeStart({ light: isLight(), ai: !(settings && settings.noAi), vix: vixAllowed() });
    if (answer.stale) return; // another project was opened meanwhile
    if (answer.server) { vsNote(); setClassic(true); if (answer.why) $('status').textContent = answer.why; return; }
    if (classic && !vsFrame) setClassic(false);
    if (vsFrame && vsFrame.root === answer.root) return;
    if (vsFrame) vsFrame.frame.remove();
    if (classic) setClassic(false);
    vsDirty = new Set();
    vsViews = null;
    activeRel = null;
    placeScreens({ views: [], holes: [], modal: false });
    vsNote('Starting the editor…');
    const frame = el('iframe');
    frame.title = 'Editor';
    frame.allow = 'clipboard-read; clipboard-write';
    frame.src = answer.url;
    vsFrame = { frame, origin: answer.origin, root: answer.root, ready: false };
    $('vs-body').append(frame);
  } catch (err) {
    vsFrame = null;
    setClassic(true);
    $('status').textContent = `The new editor could not start, so this is the classic one. ${message(err)}`;
  } finally { vsStarting = null; done(); }
}
$('back').onclick = () => setClassic(false);

api.onScanned(() => { if (!vsFrame || vsFrame.root !== projectRoot || classic) vsStart(); vsFindings(); });
// The editor's settings were changed in another window.
api.onVscodeFile((file) => vsSend({ type: 'user-file', ...file }));
api.onVscodeStopped(({ root }) => {
  if (root && vsFrame && vsFrame.root !== root) return; // of a project that is not on screen any more
  if (vsFrame) vsFrame.frame.remove();
  vsFrame = null;
  placeScreens({ views: [], holes: [], modal: false });
  const again = el('button', '', 'start again');
  again.onclick = () => vsStart();
  vsNote('The editor stopped. ', again);
});

/* ---------------- CodeSec's screens, over their views ---------------- */
let vsViews = null;
function placeScreens({ views, holes, modal }) {
  const at = new Map(views.map((v) => [v.id, v.at]));
  for (const w of PLACED) {
    const node = $(`win-${w}`);
    const box = at.get(w);
    const was = !node.hidden;
    if (!classic) node.hidden = !box;
    if (!box) { node.style.cssText = ''; continue; }
    const [x, y, width, height] = box;
    // Cut out what VS Code shows in front, so that it is seen and can be clicked.
    const cuts = holes.map(([hx, hy, hw, hh]) => [Math.max(0, hx - x), Math.max(0, hy - y), Math.min(width, hx + hw - x), Math.min(height, hy + hh - y)]).filter(([l, t, r, b]) => r > l && b > t);
    const clip = cuts.length ? `path(evenodd, "M0 0H${width}V${height}H0Z${cuts.map(([l, t, r, b]) => `M${l} ${t}H${r}V${b}H${l}Z`).join('')}")` : '';
    Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, right: 'auto', bottom: 'auto', clipPath: clip, opacity: modal ? '.5' : '', pointerEvents: modal ? 'none' : '' });
    if (!was) enteredWindow(w);
  }
  if (classic) $('win-vix').hidden = true;
  showVixButton();
}

/* ---------------- what the frame says ---------------- */
let rescanTimer = null;
/** Whether the editor asks for grey suggestions while typing. */
function vsSuggest() { vsSend({ type: 'suggestions', on: !settings.noAi && settings.editor.ghostText }); }
let vsSuggestProblem = '';
// The only questions the frame may ask.
const vsAsks = {
  fixes: ({ file, text }) => api.fixes(String(file), String(text)),
  async suggest({ before, after, file, recent }) {
    try {
      const text = await api.ghostText({ before: String(before), after: String(after), file, recent });
      vsSuggestProblem = '';
      return text;
    } catch (err) {
      if (vsSuggestProblem !== message(err)) { vsSuggestProblem = message(err); $('status').textContent = vsSuggestProblem; }
      throw err;
    }
  },
  'suggest-cancel': () => api.ghostCancel(),
};
const vsSays = {
  ready() {
    vsFrame.ready = true;
    vsNote();
    if (/^Starting the editor/.test($('status').textContent)) $('status').textContent = '';
    vsFindings();
    api.vscodeFiles().then((files) => { for (const f of files) vsSend({ type: 'user-file', ...f }); }); // changed while it started
    vsSend({ type: 'ai', on: !settings.noAi });
    vsSend({ type: 'vix', on: vixAllowed() });
    vsSuggest();
    if (liveOn && !classic) vsSend({ type: 'live', on: true });
    vsSend({ type: 'commands', list: vsCommands().map(({ id, title }) => ({ id, title })) });
    vsFocus();
  },
  'user-file': ({ name, text }) => { api.vscodeFileSet(name, text).catch((err) => { $('status').textContent = message(err); }); },
  views(now) { vsViews = now; if (!classic) placeScreens(now); },
  active({ file }) {
    if (classic) return;
    activeRel = file;
    if (discordShown !== file) { discordShown = file; api.discordFile(file); }
  },
  /** Her side was closed with the workbench's own buttons. */
  'vix-closed': () => { if (!classic && settings.vix.show) setVixShown(false).catch((err) => { $('status').textContent = message(err); }); },
  dirty({ files }) { vsDirty = new Set(files); },
  async ask(data) {
    const { id, what } = data;
    let answer;
    try { answer = Object.hasOwn(vsAsks, what) ? { result: await vsAsks[what](data) } : { error: 'Unknown question.' }; } catch (err) { answer = { error: message(err) }; }
    vsSend({ type: 'reply', id, ...answer });
  },
  live({ msg }) { if (liveOn && !classic) api.collabLiveSend(msg); },
  problem({ text }) { $('status').textContent = text; },
  explain({ file, ruleId, line }) {
    showWindow('findings');
    const all = (results.find((r) => r.file === file) || { findings: [] }).findings.filter((f) => f.ruleId === ruleId);
    const finding = all.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0]; // lines may have moved since the scan
    if (finding) showProblem(file, finding); else $('status').textContent = 'Save the file first, so that it is scanned.';
  },
  saved() { if (liveOn && !classic) api.collabLiveSync(); clearTimeout(rescanTimer); rescanTimer = setTimeout(() => api.rescan(), 400); },
  colours(now) { vsColours = now; applyVsColours(); },
  command({ id }) { const c = vsCommands().find((x) => x.id === id); if (c) Promise.resolve(c.run()).catch((err) => { $('status').textContent = message(err); }); },
  'open-folder': () => api.openFolder(),
  'open-file': () => api.openFile(),
  'open-path': ({ path, local }) => { if (local) api.openPath(/^\/[a-z]:/i.test(path) ? path.slice(1) : path); else $('status').textContent = 'Open folders of a server with Project, Open remote folder.'; },
  'new-window': () => api.newWindow(),
  installed({ id, error }) { if (vsWaiting) { vsWaiting.done++; $('vs-status').textContent = `${vsWaiting.done} of ${vsWaiting.total}: ${id}${error ? ' could not be installed' : ''}`; } },
  answer({ to, error, result }) {
    if (to !== 'install') { if (error) $('status').textContent = error; return; }
    if (!vsWaiting) return;
    const failed = Object.keys((result && result.failed) || {});
    $('vs-status').textContent = error || `${vsWaiting.total - failed.length} installed.${failed.length ? ` Not installed: ${failed.join(', ')}` : ''}`;
    $('vs-status').title = failed.map((f) => `${f}: ${result.failed[f]}`).join('\n');
    vsWaiting = null;
    $('vs-install').disabled = false;
  },
};
addEventListener('message', (event) => {
  if (!vsFrame || event.source !== vsFrame.frame.contentWindow || event.origin !== vsFrame.origin) return;
  const data = event.data || {};
  if (Object.hasOwn(vsSays, data.type)) vsSays[data.type](data);
});

/** The window follows the theme chosen in the workbench. Its two usual ones are CodeSec's own colours. */
function applyVsColours() {
  if (!vsColours || classic) return;
  const { own, theme } = vsColours;
  setUiTheme(own && lightQuery.matches === (theme.uiTheme === 'vs') ? null : theme);
}

// Light or dark was changed in another window, or by the system. A theme picked in the workbench stays.
lightQuery.addEventListener('change', () => { if (vsColours && vsColours.own) vsSend({ type: 'theme', light: lightQuery.matches }); });

/* ---------------- commands ---------------- */
/** What VS Code's palette offers of CodeSec's. */
function vsCommands() {
  const list = [];
  for (const [id, title, inWindow] of BUTTONS) {
    if (inWindow === 'findings' && id !== 'compile-btn') continue; // VS Code has its own
    if (AI_WINDOWS.includes(inWindow) && settings.noAi) continue;
    list.push({ id, title, run() { if (inWindow) showWindow(inWindow); if ($(id).disabled) $('status').textContent = `"${title}" is not possible right now.`; else $(id).click(); } });
  }
  list.push(
    { id: 'no-ai', title: 'AI: Turn All AI On or Off', run: () => setNoAi(!settings.noAi) },
    { id: 'vix', title: 'View: Show or Hide Vix', run: toggleVix },
    { id: 'import-extensions', title: 'Extensions: Add My VS Code Extensions', run: () => { showWindow('settings'); return listExtensions(true); } },
    { id: 'classic', title: 'View: Classic Editor', run: () => setClassic(true) },
  );
  return list;
}
// While one of CodeSec's screens has the focus, the workbench does not see the keys.
const KEYS = { 'ctrl+shift+p': 'workbench.action.showCommands', f1: 'workbench.action.showCommands', 'ctrl+p': 'workbench.action.quickOpen', 'ctrl+b': 'workbench.action.toggleSidebarVisibility', 'ctrl+j': 'workbench.action.togglePanel', 'ctrl+`': 'workbench.action.terminal.toggleTerminal', 'ctrl+shift+e': 'workbench.view.explorer', 'ctrl+shift+f': 'workbench.view.search', 'ctrl+shift+g': 'workbench.view.scm', 'ctrl+shift+x': 'workbench.view.extensions', 'ctrl+,': 'workbench.action.openSettings' };
document.addEventListener('keydown', (e) => {
  if (!wb()) return;
  const command = KEYS[`${e.ctrlKey || e.metaKey ? 'ctrl+' : ''}${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`];
  if (!command) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  vsFocus();
  vsRun(command);
}, true);

/* ---------------- the title bar's menu ---------------- */
function closeMenu() { $('menu').hidden = true; $('menu-btn').setAttribute('aria-expanded', 'false'); }
$('menu-btn').onclick = () => { const open = $('menu').hidden; $('menu').hidden = !open; $('menu-btn').setAttribute('aria-expanded', open); if (open) $('menu').querySelector('button:not(:disabled)').focus(); };
$('menu').addEventListener('click', closeMenu);
$('menu').onkeydown = (e) => {
  const items = [...$('menu').querySelectorAll('button:not(:disabled)')];
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) { e.preventDefault(); items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus(); }
  if (e.key === 'Escape') { closeMenu(); $('menu-btn').focus(); }
};
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu, #menu-btn')) closeMenu(); });
addEventListener('blur', closeMenu); // a click in the frame

/* ---------------- the extensions this computer's VS Code has, from Open VSX ---------------- */
async function listExtensions(open = $('vs-list').hidden) {
  if (!open) { $('vs-list').hidden = true; return; }
  const list = await api.extList();
  $('vs-choices').replaceChildren(...(list.length ? list.map((e) => {
    const row = el('label', 'ext-row');
    const box = el('input'); box.type = 'checkbox'; box.value = e.id;
    row.append(box, el('span', 'ext-name', e.name), el('span', 'ext-what', e.id));
    if (e.convertible) row.append(convertButton(e, $('vs-status')));
    return row;
  }) : [el('p', 'empty', 'No VS Code extensions were found on this computer.')]));
  $('vs-list').hidden = false;
}
$('vs-add').onclick = () => listExtensions().catch((err) => { $('vs-status').textContent = message(err); });
$('vs-install').onclick = () => {
  const ids = [...document.querySelectorAll('#vs-choices input:checked')].map((b) => b.value);
  if (!ids.length) { $('vs-status').textContent = 'tick the extensions to install first.'; return; }
  if (!wb()) { $('vs-status').textContent = 'the new editor is not running.'; return; }
  vsWaiting = { total: ids.length, done: 0 };
  $('vs-install').disabled = true;
  $('vs-status').textContent = 'installing…';
  vsSend({ type: 'install', ids });
};
