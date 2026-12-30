'use strict';
// Vix (see vix.js in the main process): her pane on the right side, and the settings that hide her.
// Beside VS Code's workbench she has the right-hand bar (#win-vix, placed by workbench.js). In the
// classic editor her pane is a tab of the column that is on the right there already.

/** Which tab of that column is shown in the classic editor: 'explain' or 'vix'. */
function showSide(name) {
  if (!classic) name = 'both'; // each has a place of its own
  $('explain').hidden = name === 'vix';
  $('vix-pane').hidden = name === 'explain';
  document.querySelectorAll('#side-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.side === name));
  if (name === 'vix') showVixBar().catch(() => { /* asking her says what is wrong */ });
  showVixButton();
}
$('side-tabs').onclick = (e) => {
  const b = e.target.closest('button[data-side]');
  if (!b) return;
  showSide(b.dataset.side);
  if (b.dataset.side === 'vix') $('vix-text').focus();
};
/** Puts her pane where the editor on screen has its place for it. */
function placeVix() {
  $(classic ? 'side' : 'win-vix').append($('vix-pane'));
  showSide(vixAllowed() ? 'vix' : 'explain');
}

const vixAllowed = () => !!settings && !settings.noAi && settings.vix.show;
/** Whether she is on screen now. */
const vixSeen = () => vixAllowed() && (classic ? !$('win-findings').hidden && !$('vix-pane').hidden : !$('win-vix').hidden);
function showVixButton() { $('vix-btn').setAttribute('aria-pressed', vixSeen()); }

/** Shows or hides her, as the settings say. */
function applyVix() {
  const on = vixAllowed();
  document.body.classList.toggle('no-vix', !on);
  if (!on) showSide('explain');
  vsSend({ type: 'vix', on });
  $('vix-web').checked = settings.vix.web;
  for (const key of ['vix.show', 'vix.guests']) if ($(key)) $(key).checked = getPath(settings, key); // the Settings form, once built
  showVixButton();
}
async function changeVix(change) {
  const now = await api.settingsGet();
  settings = await api.settingsSet({ ...now, vix: { ...now.vix, ...change } });
  applyVix();
}
async function setVixShown(show) {
  await changeVix({ show });
  if (show && classic) { showWindow('findings'); showSide('vix'); $('vix-text').focus(); }
  if (show && !classic) vsSend({ type: 'vix', on: true, open: true });
  $('status').textContent = show ? '' : 'Vix is hidden. The Vix button at the top right shows her again.';
}
/** For the button and the command: shows her unless she is on screen already. */
const toggleVix = () => setVixShown(!vixSeen());
$('vix-hide').onclick = () => setVixShown(false);
$('vix-btn').onclick = () => toggleVix().catch((err) => { $('status').textContent = message(err); });
$('vix-web').onchange = async () => {
  try { await api.vixWeb($('vix-web').checked); } catch (err) { $('vix-status').textContent = message(err); }
  settings = await api.settingsGet();
  $('vix-web').checked = settings.vix.web;
};

/** Offers her model while it is not there, or not in the size from Settings. */
async function showVixBar() {
  if (!$('vix-get-stop').hidden) return; // it is being downloaded
  const s = await api.vixModel();
  showVixModels(s);
  $('vix-get-bar').hidden = !s.offer;
  if (!s.offer) return;
  $('vix-get').textContent = s.model ? `get ${s.model}` : s.ready ? `change her size (${s.gb} GB)` : `get Vix (${s.gb} GB)`;
  $('vix-get-status').textContent = s.running ? 'Runs on this computer, in Ollama.' : 'She runs in Ollama, a free program. Install or start it first.';
}
/** The model behind her. Only the C# version has a choice. */
function showVixModels({ model, models }) {
  $('vix-model-bar').hidden = !models;
  if (!models) return;
  const there = !model || models.some((m) => m.name === model);
  $('vix-model').replaceChildren(new Option("Vix's own (Qwen2.5-Coder 7B)", ''), ...models.map((m) => new Option(m.info ? `${m.name} (${m.info})` : m.name, m.name)), ...(there ? [] : [new Option(`${model} (not installed)`, model)]));
  $('vix-model').value = model;
}
async function chooseForVix(name) {
  try {
    const chosen = await api.vixChoose(name);
    $('vix-status').textContent = chosen ? `Vix now uses ${chosen}.` : 'Vix uses her own model.';
  } catch (err) { $('vix-status').textContent = message(err); }
  settings = await api.settingsGet();
  await showVixBar();
}
$('vix-model').onchange = () => chooseForVix($('vix-model').value);
$('vix-model-find').onclick = () => openModels('vix');

/** Downloads a model in her tab. name: one to use from now on, or nothing for the one that is chosen already. */
async function getForVix(name) {
  const pick = !!name;
  $('vix-get-bar').hidden = false;
  $('vix-get').hidden = pick;
  $('vix-get').disabled = true;
  $('vix-get-stop').hidden = false;
  $('vix-get-status').textContent = 'looking for Ollama…';
  let end = '';
  try {
    const r = await api.modelDownload(name || settings.vix.model || 'vix:latest', 'vix');
    if (r.ok && pick) await chooseForVix(r.name);
    end = r.ok ? '' : r.cancelled ? 'cancelled. What was downloaded is kept for next time.' : r.error;
  } catch (err) { end = message(err); }
  $('vix-get').disabled = $('vix-get').hidden = false;
  $('vix-get-stop').hidden = true;
  await showVixBar();
  if (end) { if ($('vix-get-bar').hidden) $('vix-status').textContent = end; else $('vix-get-status').textContent = end; } else { if (!pick) $('vix-status').textContent = 'ready.'; loadModels(); loadModels($('gen-model')); if ($('vc-model').options.length) vcLoadModels(); }
}
$('vix-get').onclick = () => getForVix();
$('vix-get-stop').onclick = () => api.modelCancel();

/** For the Cloud tab: whether guests may talk to her. */
function vixGuestsBox(status) {
  const label = el('label', 'ai-part', ' let guests chat with Vix (on this computer; she cannot open, change or run files for them)');
  label.style.display = 'block';
  const box = el('input'); box.type = 'checkbox';
  box.checked = settings.vix.guests;
  if (status && status.vix === false) {
    box.disabled = true; box.checked = false;
    label.textContent = ' guests cannot chat with Vix, because this project is on a server';
  }
  box.onchange = () => changeVix({ guests: box.checked }).catch((err) => { $('cloud-status').textContent = message(err); });
  label.prepend(box);
  return label;
}

/* ---------------- the conversation ---------------- */
const VIX_HELLO = "Hi, I'm Vix. Ask me about the open file, or tell me what to make, change, find or run. I ask before I change or run anything. Check web to let me look things up. I'm an AI on your own computer and make mistakes, so check my work.";
let vixOut = null; // what she is writing now
let vixCard = null; // her open question whether she may do something

function vixAppend(...nodes) {
  const log = $('vix-log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(...nodes);
  if (atEnd) log.scrollTop = log.scrollHeight;
}
function vixHello() { vixOut = vixCard = null; $('vix-log').replaceChildren(el('p', 'empty', VIX_HELLO)); }
vixHello();

function endVixOut() {
  if (vixOut) { if (vixOut.childNodes.length) addSaveButtons(vixOut); else vixOut.remove(); }
  vixOut = null;
}
function closeVixCard(note) {
  if (!vixCard) return;
  vixCard.buttons.replaceChildren(el('span', '', note));
  if (vixCard.input) vixCard.input.disabled = true;
  vixCard = null;
}
function vixQuestion(e) {
  const card = el('div', 'claude-ask');
  card.append(el('p', '', `Vix wants to ${e.label}`));
  if (e.detail) card.append(el('pre', '', e.detail));
  const buttons = el('div');
  for (const [label, allowed, note] of [['allow once', true, 'allowed'], ['deny', false, 'denied']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.onclick = () => { closeVixCard(note); api.vixAnswer(e.id, allowed); };
    buttons.append(b);
  }
  card.append(buttons);
  vixCard = { buttons };
  vixAppend(card);
  card.scrollIntoView({ block: 'nearest' });
}

/** Something she asks the user, who answers in words. */
function vixAskedYou(e) {
  const card = el('form', 'claude-ask');
  const input = el('input'); input.type = 'text'; input.setAttribute('aria-label', 'Your answer to Vix');
  const buttons = el('div');
  buttons.append(el('button', '', 'answer'));
  card.append(el('p', '', e.text), input, buttons);
  card.onsubmit = (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text || !vixCard) return;
    input.disabled = true;
    closeVixCard('answered');
    api.vixAnswer(e.id, text);
  };
  vixCard = { buttons, input };
  vixAppend(card);
  card.scrollIntoView({ block: 'nearest' });
  input.focus();
}

const VIX_STATES = { waiting: 'waiting for her turn…', loading: 'waking up, this can take a minute…', thinking: 'thinking…', working: 'working…', asking: 'waiting for your answer', ready: '' };
api.onVix((e) => {
  if (e.type === 'state') $('vix-status').textContent = VIX_STATES[e.state] || '';
  else if (e.type === 'loaded') $('vix-status').textContent = `running ${e.where}`;
  else if (e.type === 'reply') { endVixOut(); vixOut = el('div'); vixAppend(vixOut); } else if (e.type === 'text') {
    if (!vixOut) { vixOut = el('div'); vixAppend(vixOut); }
    const log = $('vix-log');
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    vixOut.innerHTML = e.html; // escaped by the engine's Markdown renderer
    if (atEnd) log.scrollTop = log.scrollHeight;
  } else if (e.type === 'tool') {
    endVixOut();
    if (e.needs) vixQuestion(e); else vixAppend(el('div', 'claude-tool', `› ${e.label}`));
  } else if (e.type === 'question') { endVixOut(); vixAskedYou(e); } else if (e.type === 'result') {
    const lines = String(e.text).split('\n');
    vixAppend(el('div', 'claude-tool', `${e.error ? '✗' : '✓'} ${lines.slice(0, 12).join('\n')}${lines.length > 12 ? '\n…' : ''}`));
  } else if (e.type === 'note') vixAppend(el('p', 'empty', e.text));
  else if (e.type === 'reset') { vixHello(); $('vix-status').textContent = ''; }
});

$('vix-ask').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('vix-text').value.trim();
  if (!text || $('vix-send').disabled) return;
  if ([...openTabs.values()].some((t) => t.dirty) || vsDirty.size) {
    $('vix-status').textContent = 'save your open files first, so Vix sees your changes.';
    return;
  }
  $('vix-text').value = '';
  $('vix-send').disabled = true;
  $('vix-stop').hidden = false;
  $('vix-status').textContent = 'thinking…';
  vixAppend(el('div', 'you', text));
  $('vix-log').scrollTop = $('vix-log').scrollHeight;
  let end = '';
  try {
    const r = await api.vixAsk({ text, rel: $('vix-file').checked ? activeRel : null, project: $('vix-project').checked });
    if (r.stopped) end = 'stopped.';
    else if (!r.canWork) end = 'she can only talk here: open a folder of this computer to let her work on files.';
  } catch (err) {
    if (/abort/i.test(message(err))) end = 'stopped.';
    else { vixAppend(el('p', 'empty', message(err))); end = 'failed.'; }
  }
  endVixOut();
  closeVixCard('stopped');
  $('vix-status').textContent = end;
  if (end === 'failed.') showVixBar();
  $('vix-send').disabled = false;
  $('vix-stop').hidden = true;
  await refreshOpenTabsFromDisk();
};
$('vix-text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('vix-ask').requestSubmit(); } };
$('vix-stop').onclick = () => api.vixStop();
$('vix-new').onclick = () => api.vixReset();
