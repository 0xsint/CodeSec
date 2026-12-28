'use strict';
// The Terminal panel: a tab for each terminal, and the tasks that can run in one. The shells
// are in terminals.js. Uses $, el, api, message, settings and appendLog from app.js.

const terms = new Map(); // id -> { id, name, task, command, running, log, tab, draft }
const early = new Map(); // id -> output of one that is not known here yet
let termOn = null;       // the one that is shown

function addTerminal(about) {
  let t = terms.get(about.id);
  if (!t) {
    t = { log: el('pre', 'term-log'), tab: el('div', 'term-tab'), draft: '' };
    t.log.tabIndex = -1;
    t.log.hidden = true;
    const select = el('button', 'pick');
    const close = el('button', 'x', '×');
    close.title = 'end it and close';
    select.onclick = () => { showTerminal(about.id); $('terminal-input').focus(); };
    close.onclick = () => closeTerminal(about.id);
    t.tab.onauxclick = (e) => { if (e.button === 1) closeTerminal(about.id); };
    t.tab.append(select, close);
    $('term-tabs').append(t.tab);
    $('terminal-logs').append(t.log);
    terms.set(about.id, t);
    if (early.has(about.id)) { appendLog(t.log, early.get(about.id)); early.delete(about.id); }
  }
  Object.assign(t, about);
  const label = t.task || !t.running ? t.name : t.command;
  const pick = t.tab.firstChild;
  pick.replaceChildren(el('span', t.running ? 'dot on' : 'dot'), el('span', 'label', label));
  pick.title = `${t.name}${t.command ? `: ${t.command}` : ''} (${t.running ? 'running' : 'not running anything'})`;
  countRunning();
  return t;
}
function dropTerminal(id) {
  const t = terms.get(id);
  if (!t) return;
  const order = [...terms.keys()];
  t.tab.remove();
  t.log.remove();
  terms.delete(id);
  if (termOn === id) { termOn = null; closeSuggestions(); $('terminal-input').value = ''; showTerminal(order[order.indexOf(id) + 1] || order[order.indexOf(id) - 1]); }
  countRunning();
}
function countRunning() {
  const n = [...terms.values()].filter((t) => t.running).length;
  $('terminal-tab').textContent = n ? `Terminal (${n} running)` : 'Terminal';
}
function showTerminal(id) {
  const next = terms.get(id);
  if (!next) return;
  const input = $('terminal-input');
  if (termOn !== id) {
    if (terms.has(termOn)) terms.get(termOn).draft = input.value;
    input.value = next.draft;
    closeSuggestions();
  }
  termOn = id;
  for (const t of terms.values()) { t.log.hidden = t !== next; t.tab.classList.toggle('on', t === next); }
  next.log.scrollTop = next.log.scrollHeight;
  next.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
/** Shows what the project's backend has; it opens one if there is none. */
async function syncTerminals() {
  try {
    const list = await api.terminalStart();
    for (const id of [...terms.keys()]) if (!list.some((t) => t.id === id)) dropTerminal(id);
    list.forEach(addTerminal);
    showTerminal(terms.has(termOn) ? termOn : list[0].id);
  } catch (err) { $('status').textContent = message(err); }
}
/** A new terminal; with `task`, { name, command, cwd }, one that runs it. */
async function newTerminal(task) {
  try {
    showWindow('findings');
    for (const p of PANELS) $(`panel-${p}`).hidden = p !== 'terminal';
    document.querySelectorAll('#bottom-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.panel === 'terminal'));
    const t = await api.terminalOpen(task && { name: task.name, command: task.command, cwd: task.cwd });
    addTerminal(t);
    showTerminal(t.id);
    $('terminal-input').focus();
  } catch (err) { $('status').textContent = message(err); }
}
function closeTerminal(id) { dropTerminal(id); api.terminalClose(id).catch((err) => { $('status').textContent = message(err); }); }

api.onTerminalData(({ id, text }) => {
  const t = terms.get(id);
  if (t) appendLog(t.log, text.replace(/\n$/, '')); else early.set(id, ((early.get(id) || '') + text).slice(-20000));
});
api.onTerminalState((about) => { if (about.closed) { dropTerminal(about.id); early.delete(about.id); } else if (terms.has(about.id)) addTerminal(about); });
let terminalsRoot = null;
api.onScanning(({ root }) => { // another project has its own terminals
  if (root === terminalsRoot) return;
  terminalsRoot = root;
  $('term-tasks').hidden = true;
  if (terms.size && !$('panel-terminal').hidden) syncTerminals(); else for (const id of [...terms.keys()]) dropTerminal(id);
});
$('term-new').onclick = () => newTerminal();
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.shiftKey && e.code === 'Backquote') { e.preventDefault(); newTerminal(); } });

/* ---------------- tasks ---------------- */
const ownTasks = () => settings.tasks.filter((t) => t.project === (projectRoot || ''));
async function saveTasks(change) {
  const now = await api.settingsGet();
  settings = await api.settingsSet({ ...now, tasks: change(now.tasks) });
}
/** Runs it in a terminal of its own. One that is running already is shown instead. */
function runTask(task) {
  $('term-tasks').hidden = true;
  const old = [...terms.values()].find((t) => t.task && t.name === task.name && (t.running ? t.command === task.command : true));
  if (old && old.running) { showTerminal(old.id); return undefined; }
  if (old) closeTerminal(old.id);
  return newTerminal(task);
}
async function listTasks() {
  const found = await api.terminalTasks().catch(() => []);
  const rows = [...ownTasks().map((t) => ({ ...t, own: true })), ...found].map((task) => {
    const row = el('div', 'task');
    const run = el('button', 'run');
    const running = [...terms.values()].some((t) => t.task && t.running && t.name === task.name && t.command === task.command);
    run.append(el('span', running ? 'dot on' : 'dot'), el('span', 'label', task.name), el('span', 'what', task.command), el('span', 'from', task.own ? 'yours' : task.from));
    run.title = running ? 'running: show it' : `run "${task.command}" in its own terminal`;
    run.onclick = () => runTask(task);
    row.append(run);
    if (task.own) {
      const remove = el('button', 'x', '×');
      remove.title = 'remove this task';
      remove.onclick = async () => { await saveTasks((all) => all.filter((t) => !(t.project === task.project && t.name === task.name))); listTasks(); };
      row.append(remove);
    }
    return row;
  });
  $('task-list').replaceChildren(...(rows.length ? rows : [el('p', 'empty', 'This project defines no tasks. Add one below.')]));
}
async function openTasks() { $('term-tasks').hidden = false; await listTasks(); const first = $('task-list').querySelector('button'); (first || $('task-command')).focus(); }
$('term-tasks-btn').onclick = () => { if ($('term-tasks').hidden) openTasks(); else $('term-tasks').hidden = true; };
$('task-form').onsubmit = async (e) => {
  e.preventDefault();
  const command = $('task-command').value.trim();
  if (!command) return;
  const task = { project: projectRoot || '', name: $('task-name').value.trim() || command, command };
  await saveTasks((all) => [...all.filter((t) => !(t.project === task.project && t.name === task.name)), task]);
  $('task-name').value = $('task-command').value = '';
  listTasks();
};
$('term-tasks').addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('term-tasks').hidden = true; $('terminal-input').focus(); } });
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#term-tasks, #term-tasks-btn')) $('term-tasks').hidden = true; });

/* ---------------- the input line, for the terminal that is shown ---------------- */
const termHistory = [];
let termRecall = 0;     // position in termHistory while stepping through it with the arrow keys
let suggestions = [];
let suggestionOn = -1;  // the highlighted one
let suggestionPicked = false; // highlighted by the user, so Enter takes it
let suggestAsk = 0;
function closeSuggestions() {
  suggestAsk++; // an answer still on its way comes too late
  suggestions = [];
  suggestionPicked = false;
  $('terminal-suggest').hidden = true;
  $('terminal-input').setAttribute('aria-expanded', 'false');
}
function highlightSuggestion(i) {
  suggestionOn = (i + suggestions.length) % suggestions.length;
  [...$('terminal-suggest').children].forEach((row, n) => { row.classList.toggle('on', n === suggestionOn); row.setAttribute('aria-selected', n === suggestionOn); });
  $('terminal-suggest').children[suggestionOn].scrollIntoView({ block: 'nearest' });
}
async function suggest() {
  const input = $('terminal-input');
  const mine = ++suggestAsk;
  const { items } = await api.terminalComplete({ id: termOn, line: input.value, cursor: input.selectionStart, history: termHistory });
  if (mine !== suggestAsk) return false;
  if (!items.length) { closeSuggestions(); return false; }
  suggestions = items;
  suggestionPicked = false;
  $('terminal-suggest').replaceChildren(...items.map((item, i) => {
    const row = el('div');
    row.setAttribute('role', 'option');
    row.append(el('span', '', item.label), el('span', 'kind', item.detail || item.kind));
    row.onmousedown = (e) => { e.preventDefault(); takeSuggestion(i); }; // before the input loses focus
    return row;
  }));
  $('terminal-suggest').hidden = false;
  input.setAttribute('aria-expanded', 'true');
  highlightSuggestion(0);
  return true;
}
function takeSuggestion(i) {
  const input = $('terminal-input');
  const item = suggestions[i];
  const after = input.value.slice(input.selectionStart);
  const folder = item.kind === 'folder';
  const text = folder && item.text.endsWith('"') ? item.text.slice(0, -1) : item.text; // leave the quote open to go on into the folder
  const head = input.value.slice(0, item.from) + text + (folder || after || item.kind === 'history' ? '' : ' ');
  input.value = head + after;
  input.setSelectionRange(head.length, head.length);
  closeSuggestions();
  if (folder) suggest();
}
$('terminal-input').addEventListener('input', () => { termRecall = termHistory.length; if ($('terminal-input').value.trim()) suggest(); else closeSuggestions(); });
$('terminal-input').addEventListener('blur', closeSuggestions);
$('terminal-input').addEventListener('keydown', async (e) => {
  const input = $('terminal-input');
  const shown = suggestions.length > 0;
  if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && input.value.trim()) {
    e.preventDefault();
    if (shown || await suggest()) takeSuggestion(suggestionOn);
  } else if (e.key === 'Escape' && shown) { e.preventDefault(); closeSuggestions(); } else if (e.key === ' ' && e.ctrlKey) { e.preventDefault(); suggest(); } else if (e.key === 'Enter' && shown && suggestionPicked) { e.preventDefault(); takeSuggestion(suggestionOn); } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    e.preventDefault();
    if (shown) { highlightSuggestion(!suggestionPicked && step === 1 && suggestions.length > 1 && suggestionOn === 0 ? 1 : suggestionOn + step); suggestionPicked = true; return; }
    termRecall = Math.max(0, Math.min(termHistory.length, termRecall + step));
    input.value = termHistory[termRecall] || '';
    input.setSelectionRange(input.value.length, input.value.length);
  }
});
$('terminal-form').onsubmit = async (e) => {
  e.preventDefault();
  const cmd = $('terminal-input').value;
  $('terminal-input').value = '';
  closeSuggestions();
  if (cmd.trim() && cmd !== termHistory[termHistory.length - 1]) termHistory.push(cmd);
  termRecall = termHistory.length;
  if (!terms.has(termOn)) await syncTerminals();
  const t = terms.get(termOn);
  if (!t) return;
  appendLog(t.log, `$ ${cmd}`);
  api.terminalInput({ id: t.id, line: cmd }).catch((err) => { appendLog(t.log, message(err)); });
};
// Ctrl+C stops the running command, also with output selected: selecting has copied it already.
// Only text selected in the input line is still copied by it.
$('panel-terminal').addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'c' || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
  if (e.target.closest('#term-tasks')) return;
  const input = $('terminal-input');
  if (e.target === input && input.selectionStart !== input.selectionEnd) return;
  e.preventDefault();
  const t = terms.get(termOn);
  if (!t) return;
  appendLog(t.log, `${input.value}^C`);
  input.value = '';
  closeSuggestions();
  api.terminalInterrupt(t.id).catch((err) => appendLog(t.log, message(err)));
});
$('terminal-logs').addEventListener('mousedown', () => {
  document.addEventListener('mouseup', () => setTimeout(() => { // a click on a selection clears it only after this event
    const text = String(getSelection());
    if (text) navigator.clipboard.writeText(text).catch(() => { /* the window is not in front */ });
    else $('terminal-input').focus();
  }), { once: true });
});
