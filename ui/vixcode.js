'use strict';
// The VixCode screen: the user's account on vixcode.demoness.site (see vixcode.js in the main process).
// "Projects" and "Check" send code there, each only at a click. "Tasks" need no account: a model on this
// computer does them (see tasks.js), and only sharing one sends anything.
let vcAccount = null; // { signedIn, ready, user, premium, page }
let vcTask = null; // the task on screen
let vcOut = null; // where its answer is being written
let vcTab = 'share'; // 'share', 'tasks' or 'check'
const vc = (what, arg) => api.vixcode(what, arg);
const vcSay = (text) => { $('vc-status').textContent = text; };
const vcWhen = (seconds) => new Date(seconds * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const VC_STATUS = { queued: 'waiting', waiting: 'waiting', running: 'working', done: 'done', failed: 'failed', stopped: 'stopped' };
const VC_VERDICT = { blocked: 'Blocked: serious problems found', serious: 'Serious problems found', review: 'Needs a look', passed: 'Passed: nothing found', partial: 'Partly checked', unchecked: 'Not checked' };
const vcBusy = (task) => !['done', 'failed', 'stopped'].includes(task.status);

/** A button that is off while it works, and says what went wrong. */
function vcButton(label, run, title) {
  const b = el('button', '', label);
  b.type = 'button';
  if (title) b.title = title;
  b.onclick = () => vcDo(run, b);
  return b;
}
async function vcDo(run, button) {
  if (button) button.disabled = true;
  try { await run(); } catch (err) {
    vcSay(message(err));
    if (/Sign in/i.test(message(err))) { vcAccount = null; await loadVixcode().catch(() => {}); }
  } finally { if (button) button.disabled = false; }
}

/* ---------------- the account ---------------- */
async function loadVixcode() {
  const before = vcAccount && vcAccount.user;
  if (vcPicked !== projectRoot) vcPickerShow(false); // the list is of another project
  vcAccount = await vc('status');
  const { signedIn, ready, user, premium } = vcAccount;
  vcShow();
  $('vc-sign-in').disabled = !ready;
  $('vc-sign-out').hidden = !signedIn;
  $('vc-who').textContent = signedIn ? (user ? `${user}${premium ? ' · Premium' : ' · free account'}` : 'signed in') : 'not signed in';
  if (vcAccount.problem) vcSay(vcAccount.problem);
  if (!signedIn) { $('vc-links').replaceChildren(); $('vc-found').replaceChildren(); return; }
  if (user && user !== before) await vcLoadLinks();
}
$('vc-sign-in').onclick = () => vcDo(async () => {
  vcSay('');
  $('vc-code').value = '';
  $('vc-code-form').hidden = false;
  try { await vc('signIn'); vcSay('signed in.'); } catch (err) { if (!/cancelled/.test(message(err))) throw err; } finally { $('vc-code-form').hidden = true; }
  await loadVixcode();
}, $('vc-sign-in')).then(() => { $('vc-sign-in').disabled = !(vcAccount && vcAccount.ready); });
$('vc-code-form').onsubmit = (e) => { e.preventDefault(); vcDo(() => vc('code', $('vc-code').value)); };
$('vc-code').onpaste = () => setTimeout(() => { if (/^\s*[\w-]{43}\s*$/.test($('vc-code').value)) $('vc-code-form').requestSubmit(); });
$('vc-cancel').onclick = () => vc('cancel');
$('vc-sign-out').onclick = () => vcDo(async () => {
  const ended = await vc('signOut');
  vcSay(ended ? 'signed out.' : 'signed out here. The site could not be reached, so also disconnect CodeSec there, under Apps.');
  await loadVixcode();
}, $('vc-sign-out'));

/** After AI was turned on or off: tasks are AI, the rest of this screen is not. */
function vcAi() {
  if (settings.noAi) { $('vc-model').replaceChildren(); if (vcTab === 'tasks') { vcTab = 'share'; vcShow(); } } else if (vcTab === 'tasks') vcShow();
}
/** Shows the part that was chosen. All but the tasks need an account. */
function vcShow() {
  const signedIn = !!(vcAccount && vcAccount.signedIn);
  document.querySelectorAll('#vc-tabs button').forEach((x) => x.classList.toggle('on', x.dataset.vc === vcTab));
  $('vc-tasks').hidden = vcTab !== 'tasks';
  $('vc-out').hidden = signedIn || vcTab === 'tasks';
  for (const p of ['share', 'check']) $(`vc-${p}`).hidden = !signedIn || vcTab !== p;
  if (vcTab === 'tasks') vcDo(() => Promise.all([vcLoadTasks(), $('vc-model').options.length ? null : vcLoadModels()]));
}

/* ---------------- the three parts ---------------- */
$('vc-tabs').onclick = (e) => {
  const b = e.target.closest('button[data-vc]');
  if (!b) return;
  vcSay('');
  vcTab = b.dataset.vc;
  vcShow();
};

/* ---------------- tasks ---------------- */
async function vcLoadModels() {
  const select = $('vc-model');
  await loadModels(select);
  // Ollama also lists models that run on its own servers. Tasks stay on this computer.
  for (const o of [...select.options]) if (/[:-]cloud$/.test(o.value)) o.remove();
  if (![...select.options].some((o) => o.value && !o.dataset.offer)) vcSay('No model on this computer yet. Choose one under "download" in the list; it runs in Ollama.');
}
async function vcLoadTasks() {
  const list = await vc('tasks');
  $('vc-list').replaceChildren(...(list.length ? list.map((t) => {
    const b = vcButton('', () => vcOpen(t.id));
    b.className = 'vc-row';
    b.append(el('span', '', t.title || 'Task'), el('small', '', `${VC_STATUS[t.status] || t.status} · ${t.model || ''} · ${vcWhen(t.created)}`));
    return b;
  }) : [el('p', 'empty', 'No tasks yet.')]));
}
async function vcOpen(key) {
  vcDraw(await vc('task', key));
  $('vc-task').scrollIntoView({ block: 'start' });
}
/** The findings of a check, each with its explanation at a click. */
function vcGate(gate, open) {
  const box = el('div', 'vc-gate');
  box.append(el('p', `vc-${gate.verdict}`, VC_VERDICT[gate.verdict] || String(gate.verdict)));
  for (const f of gate.findings || []) {
    const row = el('div', 'vc-finding');
    row.append(el('strong', '', f.title), el('small', '', ` ${f.severity} · ${f.path}, line ${f.line + 1}`), el('p', '', `${f.why || ''} ${f.advice || ''}`));
    if (open) row.append(vcButton('go to it', () => openFile(open, f.line)));
    row.append(vcButton('explain', async () => { const md = el('div', 'md'); md.innerHTML = await vc('rule', f.ruleId); row.append(md); row.querySelectorAll('button').forEach((b) => { if (b.textContent === 'explain') b.remove(); }); })); // escaped by the Markdown renderer
    box.append(row);
  }
  if ((gate.unchecked || []).length) box.append(el('p', 'empty', `Not checked: ${gate.unchecked.join(', ')}`));
  return box;
}
function vcDraw(task) {
  const same = vcTask && vcTask.id === task.id;
  const typed = same && $('vc-more') ? $('vc-more').value : '';
  vcTask = task;
  vcOut = null;
  const busy = vcBusy(task);
  const body = [el('h3', '', task.title || 'Task'), el('p', 'empty', `${VC_STATUS[task.status] || task.status} · ${task.model || ''}${task.language ? ` · ${task.language}` : ''}`)];
  for (const turn of task.turns || []) {
    const out = el('div', 'md');
    out.innerHTML = turn.html || ''; // escaped by the Markdown renderer
    body.push(el('div', 'you', turn.prompt || ''), out);
    if ((turn.changes || []).length) body.push(el('p', 'empty', `Changed: ${turn.changes.map((c) => c.path).join(', ')}`));
    if (turn.gate) body.push(vcGate(turn.gate));
    vcOut = out;
  }
  const buttons = el('div', 'win-bar');
  const files = task.contents || [];
  if (busy) buttons.append(vcButton('stop', async () => { await vc('stop', task.id); vcDraw(await vc('task', task.id)); }));
  if (files.length && !busy) {
    buttons.append(vcButton(`put ${files.length === 1 ? 'the file' : `the ${files.length} files`} in my project`, async () => {
      if ([...openTabs.values()].some((t) => t.dirty) || vsDirty.size) { vcSay('save your open files first.'); return; }
      const saved = await vc('save', task.id);
      if (!saved) return;
      vcSay(`${saved.length} file${saved.length === 1 ? '' : 's'} saved in your project.`);
      await refreshOpenTabsFromDisk();
      await openFile(saved[0]);
    }));
  }
  const gate = (task.turns || []).map((t) => t.gate).filter(Boolean).pop();
  if (!busy && gate && (gate.findings || []).length) buttons.append(vcButton('fix what was found', async () => { await vc('fix', { key: task.id, model: $('vc-model').value }); await vcOpen(task.id); }));
  if (!busy) {
    if (files.length) buttons.append(vcButton('share by link', async () => {
      const r = await vc('upload', { task: task.id, keep: $('vc-keep').checked });
      if (!r) return;
      await navigator.clipboard.writeText(r.links.join('\n'));
      vcSay(`${r.links.length > 1 ? 'links' : 'link'} copied. Whoever has it can read these files. You can delete it under Projects.`);
      vcLoadLinks().catch(() => {});
    }, 'Uploads the files to your VixCode account'));
    buttons.append(vcButton('delete', async () => { if (!await vc('remove', task.id)) return; vcTask = null; $('vc-task').replaceChildren(); await vcLoadTasks(); }));
  }
  body.push(buttons);
  for (const f of files) {
    const d = el('details', 'vc-file');
    d.append(el('summary', '', f.path), el('pre', '', f.code));
    body.push(d);
  }
  if (!busy) {
    const form = el('form', 'vc-form');
    const more = el('textarea'); more.id = 'vc-more'; more.rows = 2; more.maxLength = 8000; more.placeholder = 'ask for a change, or a question'; more.value = typed;
    const row = el('div', 'vix-row');
    const send = el('button', '', 'send');
    row.append(vcMode('vc-more-mode'), el('span', 'spacer'), send);
    form.append(more, row);
    form.onsubmit = (e) => { e.preventDefault(); if (more.value.trim()) vcDo(async () => { await vc('message', { key: task.id, prompt: more.value.trim(), model: $('vc-model').value, mode: $('vc-more-mode').value }); more.value = ''; await vcOpen(task.id); }, send); };
    body.push(form);
  }
  $('vc-task').replaceChildren(...body);
}
function vcMode(id) {
  const s = el('select'); s.id = id; s.setAttribute('aria-label', 'What it should do');
  for (const [value, label] of [['code', 'write code'], ['ask', 'only answer']]) { const o = el('option', '', label); o.value = value; s.append(o); }
  return s;
}
$('vc-mode-place').replaceWith(vcMode('vc-mode'));
$('vc-new').onsubmit = (e) => {
  e.preventDefault();
  const prompt = $('vc-prompt').value.trim();
  if (!prompt) return;
  vcDo(async () => {
    vcSay('');
    const t = await vc('start', { prompt, model: $('vc-model').value, mode: $('vc-mode').value, language: $('vc-language').value.trim() });
    $('vc-prompt').value = '';
    vcLoadTasks().catch(() => {});
    await vcOpen(t.id);
  }, $('vc-start'));
};
$('vc-refresh').onclick = () => vcDo(async () => { await Promise.all([vcLoadTasks(), vcLoadModels()]); if (vcTask) vcDraw(await vc('task', vcTask.id)); }, $('vc-refresh'));
api.onVixcode((e) => {
  if (e.type === 'upload') { vcSay(e.text); return; }
  if (!vcTask || e.key !== vcTask.id) return;
  if (e.type === 'task') { vcDraw(e.task); if (!vcBusy(e.task)) { vcSay(''); vcLoadTasks().catch(() => {}); } } else if (e.type === 'step') vcSay(e.step);
  else if (e.type === 'text' && vcOut) vcOut.innerHTML = e.html; // escaped by the Markdown renderer
  else if (e.type === 'problem') vcSay(e.text);
});

/* ---------------- uploads ---------------- */
async function vcLoadLinks() {
  const list = await vc('links');
  $('vc-links').replaceChildren(...(list.length ? list.map((l) => {
    const row = el('div', 'vc-row');
    const about = [`${l.files} file${l.files === 1 ? '' : 's'}`, l.keys.length > 1 && `${l.keys.length} links`, l.expires ? `until ${vcWhen(l.expires)}` : 'until the server restarts', l.missing && `${l.missing} part${l.missing === 1 ? ' is' : 's are'} gone`].filter(Boolean).join(' · ');
    row.append(el('span', '', l.title || 'Shared code'), el('small', '', about),
      vcButton(l.keys.length > 1 ? 'copy links' : 'copy link', async () => { await navigator.clipboard.writeText(l.links.join('\n')); vcSay(l.links.length > 1 ? `${l.links.length} links copied, one for each part.` : 'link copied.'); }),
      vcButton('download', async () => { vcSay('downloading…'); const to = await vc('download', { title: l.title, keys: l.keys, missing: l.missing }); vcSay(to ? `saved in ${to}` : ''); }, 'Saves the files in a new folder'),
      vcButton('delete', async () => { if (await vc('unlink', { title: l.title, keys: l.keys })) { vcSay('deleted.'); await vcLoadLinks(); } }));
    return row;
  }) : [el('p', 'empty', 'Nothing yet.')]));
}
/* Choosing the files. The main process keeps the rules and says what they do. */
let vcPicked = null; // the project whose files are listed
let vcFiles = []; // [path, whether it is uploaded]
let vcRules = '';
const vcOpenDirs = new Set();
function vcPickerShow(on) { $('vc-picker').hidden = !on; $('vc-pick').setAttribute('aria-expanded', on); if (!on) { vcPicked = null; vcOpenDirs.clear(); } }
function vcShowFiles({ rules, files }) {
  vcFiles = files;
  vcRules = rules.join('\n');
  $('vc-rules').value = vcRules;
  const n = files.filter(([, on]) => on).length;
  $('vc-count').textContent = `${n} of ${files.length} file${files.length === 1 ? '' : 's'} will be uploaded. Files that cannot be uploaded are not listed.`;
  $('vc-files').replaceChildren(vcBranch(''));
}
/** The files and folders in `dir` ('' or 'a/b/'). What is in a folder is drawn once it is opened. */
function vcBranch(dir) {
  const dirs = new Map();
  const rows = [];
  for (const [name, on] of vcFiles) {
    if (!name.startsWith(dir)) continue;
    const rest = name.slice(dir.length);
    const at = rest.indexOf('/');
    if (at < 0) { rows.push(vcTick(name, rest, on, false)); continue; }
    const sub = rest.slice(0, at);
    if (!dirs.has(sub)) dirs.set(sub, []);
    dirs.get(sub).push(on);
  }
  const box = el('div', 'vc-branch');
  for (const [sub, on] of dirs) {
    const rel = dir + sub;
    const details = el('details');
    const head = el('summary');
    head.append(vcTick(rel, `${sub}/`, on.some(Boolean), on.some(Boolean) && !on.every(Boolean)));
    details.append(head);
    details.ontoggle = () => {
      if (details.open) { vcOpenDirs.add(rel); if (details.children.length < 2) details.append(vcBranch(`${rel}/`)); } else vcOpenDirs.delete(rel);
    };
    if (vcOpenDirs.has(rel)) { details.append(vcBranch(`${rel}/`)); details.open = true; }
    box.append(details);
  }
  box.append(...rows);
  return box;
}
function vcTick(rel, name, on, some) {
  const label = el('label', 'vc-tick');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = on;
  box.indeterminate = some;
  box.dataset.rel = rel;
  box.onchange = () => vcDo(async () => {
    const top = $('vc-share').scrollTop;
    try { await vcSaveRules(); vcShowFiles(await vc('exclude', { root: vcPicked, rel, on: box.checked })); } catch (err) { box.checked = !box.checked; throw err; }
    $('vc-share').scrollTop = top;
    const again = [...$('vc-files').querySelectorAll('input')].find((b) => b.dataset.rel === rel);
    if (again) again.focus({ preventScroll: true });
  });
  label.append(box, el('span', '', name));
  return label;
}
/** Saves what was typed, if anything. An upload waits for it. */
async function vcSaveRules() {
  if ($('vc-picker').hidden || $('vc-rules').value === vcRules) return;
  vcShowFiles(await vc('exclude', { root: vcPicked, rules: $('vc-rules').value }));
}
$('vc-rules').onchange = () => vcDo(vcSaveRules);
$('vc-pick').onclick = () => vcDo(async () => {
  if (!$('vc-picker').hidden) { await vcSaveRules(); vcPickerShow(false); return; }
  const root = projectRoot;
  vcShowFiles(await vc('files'));
  vcPicked = root;
  vcPickerShow(true);
}, $('vc-pick'));
const vcUpload = (whole) => async () => {
  if (whole) await vcSaveRules();
  if (!whole && !activeRel) { vcSay('open a file first.'); return; }
  if ([...openTabs.values()].some((t) => t.dirty) || vsDirty.size) { vcSay('save your open files first, so that your changes are uploaded too.'); return; }
  $('vc-upload-stop').hidden = false;
  vcSay('looking at the files…');
  let r;
  try { r = await vc('upload', { rel: whole ? null : activeRel, keep: $('vc-keep').checked }); } finally { $('vc-upload-stop').hidden = true; await vcLoadLinks().catch(() => {}); }
  if (!r) { vcSay('nothing was uploaded.'); return; }
  await navigator.clipboard.writeText(r.links.join('\n'));
  vcSay(`${r.files} file${r.files === 1 ? '' : 's'} uploaded, and ${r.links.length > 1 ? `${r.links.length} links` : 'the link'} copied.`);
};
$('vc-upload-stop').onclick = () => vc('uploadStop');
$('vc-share-file').onclick = () => vcDo(vcUpload(false), $('vc-share-file'));
$('vc-share-project').onclick = () => vcDo(vcUpload(true), $('vc-share-project'));

/* ---------------- CodeProtection ---------------- */
$('vc-scan').onclick = () => vcDo(async () => {
  const rel = activeRel;
  if (!rel) { vcSay('open a file first.'); return; }
  vcSay('checking…');
  const gate = await vc('scan', rel);
  vcSay('');
  $('vc-found').replaceChildren(el('p', 'empty', rel), vcGate(gate, rel));
}, $('vc-scan'));
