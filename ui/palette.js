'use strict';
// The command palette: CodeSec's own commands, the editor's, and what the extensions
// imported from VS Code add. The list is made each time it opens, so importing or
// removing an extension changes it at once.

// Buttons that are commands too; one that is hidden or greyed out now is not offered.
const BUTTONS = [
  ['new-window', 'File: New Window', null, 'Ctrl+Shift+N'],
  ['folder', 'File: Open Folder'], ['file', 'File: Open File'], ['ssh-folder', 'File: Open Remote (SSH, Container, WSL, Google Drive, Share)'],
  ['join-open', 'Cloud: Join a Shared Project'],
  ['save-btn', 'File: Save', 'findings', 'Ctrl+S'], ['new-file-btn', 'File: New File', 'findings'], ['new-folder-btn', 'File: New Folder', 'findings'],
  ['rescan', 'Security: Rescan Project', null, 'F5'], ['export', 'Security: Export Report', null, 'Ctrl+E'],
  ['map-run', 'Security: Run Project Map', 'map'], ['deps-run', 'Security: Check Dependencies for CVEs', 'deps'],
  ['run-btn', 'Run: Run This File', 'findings'], ['debug-btn', 'Run: Debug This File', 'findings'], ['stop-btn', 'Run: Stop', 'findings'],
  ['compile-btn', 'Run: Compile Project', 'findings'],
  ['git-fetch', 'Git: Fetch', 'git'], ['git-pull', 'Git: Pull', 'git'], ['git-push', 'Git: Push', 'git'], ['git-sync', 'Git: Sync', 'git'],
  ['ssh-push', 'SSH: Upload Changes'], ['cloud-share', 'Cloud: Start or Stop Sharing', 'cloud'], ['mcp-share', 'MCP: Start or Stop Server', 'cloud'],
  ['training-open', 'AI: Open Training Data Folder', 'chat'],
  ['model-get', 'AI: Download the On-Device Model', 'chat'],
  ['model-remove', 'AI: Remove the Chosen Model', 'chat'],
  ['own-model-search', 'AI: Search Ollama and Hugging Face for a Model', 'chat'],
  ['vc-sign-in', 'VixCode: Sign In', 'vixcode'], ['vc-sign-out', 'VixCode: Sign Out', 'vixcode'],
  ['vc-share-project', 'VixCode: Upload This Project', 'vixcode'], ['vc-refresh', 'VixCode: Refresh Tasks', 'vixcode'], ['vc-pick', 'VixCode: Choose Files to Upload', 'vixcode'], ['vc-share-file', 'VixCode: Upload This File', 'vixcode'], ['vc-scan', 'VixCode: Check This File', 'vixcode'],
  ['claude-term-start', 'Claude: Start Claude Code', 'claude'],
];
const PANEL_NAMES = { problems: 'Problems', output: 'Output', terminal: 'Terminal', debugconsole: 'Debug Console' };
const SHOWN = 200;

/** Hidden by itself or by what it is in, not counting the window it is on. */
function buttonOff(b) {
  for (let n = b; n && !n.classList.contains('win'); n = n.parentElement) if (n.hidden) return true;
  return b.disabled;
}

function ownCommands() {
  const list = [];
  for (const [id, title, inWindow, keys] of BUTTONS) {
    const b = $(id);
    if (settings && settings.noAi && (AI_WINDOWS.includes(inWindow) || b.closest('.ai-part'))) continue;
    if (!buttonOff(b)) list.push({ id, title, keys, run: () => { if (inWindow) showWindow(inWindow); b.click(); } });
  }
  if (activeRel) list.push({ id: 'close-tab', title: 'File: Close Tab', run: () => closeTab(activeRel) });
  if (settings) list.push({ id: 'no-ai', title: settings.noAi ? 'AI: Turn On AI Features' : 'AI: Turn Off All AI', run: () => setNoAi(!settings.noAi) });
  if (settings && !settings.noAi) list.push({ id: 'vix', title: vixSeen() ? 'View: Hide Vix' : 'View: Show Vix', run: toggleVix });
  for (const [value, title] of [['light', 'Light Mode'], ['dark', 'Dark Mode'], ['system', 'Light or Dark Like This Computer']]) list.push({ id: `appearance-${value}`, title: `View: ${title}`, run: () => setAppearance(value) });
  list.push({ id: 'term-new', title: 'Terminal: New Terminal', keys: 'Ctrl+Shift+`', run: () => newTerminal() });
  list.push({ id: 'term-tasks', title: 'Terminal: Run Task', run: () => { showWindow('findings'); showPanel('terminal'); openTasks(); } });
  for (const w of WINDOWS) if (!settings || !settings.noAi || !AI_WINDOWS.includes(w)) list.push({ id: `win-${w}`, title: `View: ${(WIN_LABEL[w] || w).replace(/^./, (c) => c.toUpperCase())}`, run: () => showWindow(w) });
  for (const p of PANELS) list.push({ id: `panel-${p}`, title: `View: ${PANEL_NAMES[p]} Panel`, run: () => { showWindow('findings'); showPanel(p); } });
  return list;
}

function editorCommands() {
  if (!activeRel || !editor) return [];
  return editor.getSupportedActions().filter((a) => a.label && a.id !== 'editor.action.quickCommand')
    .map((a) => ({ id: a.id, title: `Editor: ${a.label}`, run: () => { showWindow('findings'); editor.focus(); return a.run(); } }));
}

const appliesTo = (snippets, item, language) => (snippets.language ? [snippets.language].flat() : (item.scope || '').split(',').map((s) => s.trim())).includes(language);

function extensionCommands() {
  const list = [{ id: 'theme:', title: 'Color Theme: CodeSec', run: () => chooseTheme('') }];
  const language = activeRel && openTabs.get(activeRel).model.getLanguageId();
  for (const e of imported.values()) {
    const from = e.name;
    for (const t of e.themes) list.push({ id: `theme:${t.id}`, title: `Color Theme: ${t.label}`, from, run: () => chooseTheme(t.id) });
    if (activeRel) {
      for (const l of e.languages) {
        list.push({ id: `language:${l.id}`, title: `Change Language Mode: ${(l.aliases && l.aliases[0]) || l.id}`, from, run: () => { monaco.editor.setModelLanguage(openTabs.get(activeRel).model, l.id); } });
      }
      for (const s of e.snippets) {
        for (const i of s.items) {
          if (!appliesTo(s, i, language)) continue;
          list.push({ id: `snippet:${e.id}:${i.name}:${i.prefix}`, title: `Insert Snippet: ${i.prefix}${i.name === i.prefix ? '' : ` (${i.name})`}`, from, searchOnly: true, run: () => { showWindow('findings'); editor.focus(); editor.getContribution('snippetController2').insert(i.body); } });
        }
      }
    }
    // Imports made before commands were read have none until imported again.
    for (const c of e.commands || []) list.push({ id: `vscode:${c.id}`, title: c.title, from: `${from} · only in VS Code`, off: true, run: () => { $('status').textContent = `"${c.title}" is run by ${from}'s own program, which only works inside VS Code.`; } });
  }
  return list;
}

let paletteAll = [];
let paletteShown = [];
let paletteOn = 0;
let paletteBack = null; // what had the focus before

function recentCommands() { try { const r = JSON.parse(localStorage.getItem('recentCommands')); return Array.isArray(r) ? r : []; } catch { return []; } }

function openPalette() {
  if (wb()) { vsFocus(); vsRun('workbench.action.showCommands'); return undefined; }
  if (!$('palette').hidden) return closePalette();
  paletteBack = document.activeElement;
  paletteAll = [...ownCommands(), ...extensionCommands(), ...editorCommands()];
  $('palette').hidden = false;
  $('palette-input').value = '';
  renderPalette();
  $('palette-input').focus();
}
function closePalette() {
  $('palette').hidden = true;
  if (paletteBack && paletteBack.isConnected) paletteBack.focus();
}
function renderPalette() {
  paletteShown = matchCommands(paletteAll, $('palette-input').value, recentCommands(), SHOWN);
  $('palette-list').replaceChildren(...(paletteShown.length ? paletteShown.map((c, i) => {
    const row = el('div', `cmd${c.off ? ' off' : ''}`);
    row.id = `palette-${i}`;
    row.setAttribute('role', 'option');
    row.append(el('span', 'title', c.title), el('span', 'from', c.keys || c.from || ''));
    row.onmousemove = () => { if (paletteOn !== i) highlight(i, false); };
    row.onclick = () => runCommand(c);
    return row;
  }) : [el('p', 'empty', 'No command matches.')]));
  $('palette-list').scrollTop = 0;
  highlight(0);
}
function highlight(i, scroll = true) {
  const rows = document.querySelectorAll('#palette-list .cmd');
  if (!rows.length) return;
  if (rows[paletteOn]) { rows[paletteOn].classList.remove('on'); rows[paletteOn].removeAttribute('aria-selected'); }
  paletteOn = (i + rows.length) % rows.length;
  rows[paletteOn].classList.add('on');
  rows[paletteOn].setAttribute('aria-selected', 'true');
  $('palette-input').setAttribute('aria-activedescendant', rows[paletteOn].id);
  if (scroll) rows[paletteOn].scrollIntoView({ block: 'nearest' });
}
async function runCommand(c) {
  closePalette();
  if (!c.off) localStorage.setItem('recentCommands', JSON.stringify([c.id, ...recentCommands().filter((x) => x !== c.id)].slice(0, 8)));
  try { await c.run(); } catch (err) { $('status').textContent = message(err); }
}

$('palette-input').oninput = renderPalette;
$('palette').onmousedown = (e) => { if (e.target === $('palette')) { e.preventDefault(); closePalette(); } };
$('palette-input').onkeydown = (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
  if (step) { e.preventDefault(); highlight(Math.abs(step) === 1 ? paletteOn + step : Math.max(0, Math.min(paletteShown.length - 1, paletteOn + step))); }
  else if (e.key === 'Enter') { e.preventDefault(); if (paletteShown[paletteOn]) runCommand(paletteShown[paletteOn]); }
  else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closePalette(); }
};
// Before the editor and the terminals see the keys: F1 would open the editor's own, smaller list.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'F1' && !((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p')) return;
  e.preventDefault();
  e.stopPropagation();
  openPalette();
}, true);
$('commands').onclick = openPalette;
api.onCommandPalette(openPalette);
