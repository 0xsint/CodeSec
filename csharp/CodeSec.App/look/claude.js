'use strict';
// Claude in the C# version's chat screen (chats.js). It takes the place of the plain panel in ui/index.html, whose fields and buttons it
// keeps, so that the rest of the page ("ask Claude", the command palette) finds them. Uses names from ui/app.js and
// ui/workbench.js, and CG from claude-log.js. What it shows comes from CodeSec.Core/Ai/ClaudeLive.cs, on a channel of its own ('claude-gui').
(() => {
  const IDEAS = [
    ['Fix the worst finding', 'Scan this project, check the findings against the code, and fix the worst one that is real. Then scan again.'],
    ['Sort out false alarms', 'Scan this project and check each finding against the code. List which are real and which are false alarms, and why. Do not change anything.'],
    ['Review my changes', 'Review my uncommitted Git changes for bugs and security problems. Do not change anything.'],
    ['Explain this project', 'Explain how this project is built, where its entry points are, and where it handles untrusted input.'],
  ];
  const log = $('claude-log');
  const field = $('claude-text');
  const status = $('claude-status');
  const { nameOf, button, spacer } = CG;
  const problem = (err) => { status.textContent = message(err); };

  /* ---------------- the parts ---------------- */

  const panel = $('claude-view-panel');
  panel.classList.add('cg');
  panel.querySelector('.note').remove();
  const top = panel.querySelector('.win-bar');
  $('claude-new').textContent = '+ new conversation';
  const modes = $('claude-mode'); // held on to, as it is out of the page for a moment
  top.replaceChildren($('claude-new'), spacer(), $('claude-key'));

  const usage = CG.meter({ nothing: 'nothing yet', note: 'Estimates by Claude Code from list prices, counted on this computer. What you are billed is in the Claude Console.' });
  top.after(usage.node);
  const talk = CG.conversation(log, problem);
  const { add, change, cards, text } = talk;
  const attached = CG.attachments({ area: panel, field, problem });

  const state = el('div', 'cg-state');
  const dot = el('span', 'cg-dot');
  status.setAttribute('role', 'status');
  const clock = el('span', 'cg-clock');
  state.append(dot, status, clock);

  const model = el('select');
  model.id = 'claude-model';
  model.title = 'Which Claude model answers';
  model.setAttribute('aria-label', 'Model');
  modes.setAttribute('aria-label', 'Mode');
  modes.title = 'Ask first: Claude asks before it changes files or runs commands. Auto: it works by itself, and only asks about what looks dangerous. Read only: it cannot do either';
  if (![...modes.options].some((o) => o.value === 'auto')) modes.options[0].after(new Option('auto', 'auto'));
  CG.keepMode(modes, 'claude');
  field.placeholder = 'Ask Claude, or tell it what to change. / for commands, @ names a file';
  field.setAttribute('aria-label', 'Message to Claude');
  // Its own, and those of Claude Code's that work without a terminal, if this version has them.
  const MINE = [
    { name: 'new', aliases: ['clear', 'reset'], about: 'Start a new conversation', run: () => { if (began) throw new Error('wait until the answer is there, or stop it.'); $('claude-new').click(); } },
    { name: 'model', hint: '[name]', about: 'Choose the model', run: (words) => { const chose = CG.useModel(model, words); if (chose) status.textContent = `model: ${chose}.`; } },
    { name: 'usage', aliases: ['cost', 'stats'], about: 'Show what is used, and what it cost', run: () => { usage.node.open = true; } },
  ];
  const THEIRS = ['compact', 'context', 'init', 'code-review', 'security-review', 'simplify'];
  const FORGET = { name: 'forget', about: 'Delete this conversation' };
  let commands = null;
  const names = CG.mentions(field, problem, { own: MINE, commands: () => (commands ||= api.claudeCommands({}).catch(() => null).then((all) => {
    if (!all) commands = null; // asked again next time
    return [...MINE, ...(all || []).filter((c) => THEIRS.includes(c.name)), FORGET];
  })) });
  const tools = el('div', 'cg-tools');
  modes.classList.add('cg-quiet');
  model.classList.add('cg-quiet');
  tools.append(attached.button, names.button, modes, model, spacer(), $('claude-stop'), $('claude-send'));
  $('claude-ask').append(names.list, attached.chips, field, tools);
  $('claude-ask').before(talk.changed, state);
  log.setAttribute('role', 'log');

  /* ---------------- the conversation ---------------- */
  const asks = CG.approvals({ talk, log, who: 'Claude', answer: (id, reply) => api.claudeAnswer(id, reply).catch(problem), changed: () => showState() });
  let writing = null;      // the text that is still being written
  let began = 0;           // when the turn started; 0 if none runs
  let took = null;
  let cost = null;         // of this turn
  let now = '';            // what it is doing

  const say = (text) => { now = text; showState(); };
  function showState() {
    const waiting = asks.waiting();
    state.className = `cg-state${began ? waiting ? ' cg-asks' : ' cg-works' : ''}`;
    if (!began) { clock.textContent = ''; return; }
    status.textContent = waiting ? 'waiting for your answer' : now;
    const s = Math.floor((Date.now() - began) / 1000);
    clock.textContent = s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }
  setInterval(() => { if (began) showState(); }, 1000);

  function forget() {
    talk.forget(); asks.clear();
    writing = null;
  }

  /* ---------------- what the program tells ---------------- */
  const tells = {
    you: (e) => add(el('div', 'you', e.text)),
    stream(e) { if (!writing) { writing = text(''); writing.classList.add('cg-writing'); add(writing); } change(() => { writing.innerHTML = e.html; }); },
    text(e) { if (!writing) { add(text(e.html)); return; } change(() => { writing.innerHTML = e.html; }); writing.classList.remove('cg-writing'); writing = null; },
    state(e) {
      if (e.state === 'waiting' && writing) { writing.remove(); writing = null; } // that answer broke off, and is given again
      say({ waiting: 'thinking…', thinking: 'thinking…', writing: 'writing…', compacting: 'summing up the conversation…' }[e.state] || `preparing: ${nameOf(e.tool)}…`);
    },
    // Of an earlier conversation, or a remark, only the line itself is known.
    tool(e) { if (!e.tool) { add(el('div', 'claude-tool', e.text)); return; } talk.tool(e); say(`${nameOf(e.tool)}…`); },
    'tool-done'(e) { talk.done(e); say('thinking…'); },
    ask: asks.open,
    'ask-closed': asks.closed,
    result(e) { took = e.ms; },
    usage(e) { usage.show(e); if (e.costs.turn) cost = e.costs.turn; },
    reset(e) {
      forget();
      for (const old of e.log) tells[old.type](old);
      status.textContent = e.log.length ? 'your earlier conversation about this project.' : '';
      log.scrollTop = log.scrollHeight;
      showKey().catch(problem);
    },
  };
  api.onClaudeGui((e) => { if (Object.hasOwn(tells, e.type)) tells[e.type](e); });

  /* ---------------- the start: a key, and ideas ---------------- */
  let key = '';
  async function showKey() {
    const s = await api.claudeGuiState();
    key = s.key;
    const usual = [['', 'default model'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']];
    if (!usual.some(([v]) => v === s.model)) usual.push([s.model, s.model]); // written in Settings
    model.replaceChildren(...usual.map(([value, label]) => { const o = el('option', '', label); o.value = value; return o; }));
    model.value = s.model;
    welcome();
  }
  function welcome() {
    const old = log.querySelector('.cg-welcome');
    if (old) old.remove();
    if (log.children.length || began) return;
    const box = el('div', 'cg-welcome');
    if (!key) {
      box.append(el('h2', '', 'Connect Claude'), el('p', '', 'This screen needs an Anthropic API key, and its use is billed to that key. Your Claude account works under Claude Code instead.'));
      const row = el('div', 'cg-buttons');
      row.append(button('cg-main', 'Add an API key', () => { $('claude-key-form').hidden = false; $('claude-key-input').focus(); }), button('', 'Use my Claude account in Claude Code', () => showWindow('claude-code')));
      box.append(row);
    } else {
      box.append(el('h2', '', 'What should Claude do?'));
      const list = el('div', 'cg-ideas');
      for (const [title, ask] of IDEAS) { const b = button('', '', () => { field.value = ask; field.focus(); }); b.append(el('strong', '', title), el('span', '', ask)); list.append(b); } // for the user to read and send
      box.append(list);
    }
    box.append(el('p', 'cg-hint', 'Your messages and the files Claude reads go to Anthropic. It asks before it changes a file or runs a command. For work that must stay on this computer, use the local model.'));
    log.append(box);
  }
  model.onchange = async () => {
    try {
      const all = await api.settingsGet();
      settings = await api.settingsSet({ ...all, claude: { ...all.claude, model: model.value } });
      if ($('claude.model')) $('claude.model').value = model.value; // the Settings form, once built
    } catch (err) { problem(err); }
  };
  $('claude-key').onclick = () => {
    $('claude-key-form').hidden = !$('claude-key-form').hidden;
    if ($('claude-key-form').hidden) return;
    $('claude-key-clear').hidden = key !== 'saved';
    if (!began) status.textContent = { saved: 'using your saved API key.', environment: 'using the key in ANTHROPIC_API_KEY.' }[key] || 'no key saved.';
    $('claude-key-input').focus();
  };
  async function saveKey(value) {
    try {
      await api.claudeSetKey(value);
      $('claude-key-form').hidden = true;
      status.textContent = value ? 'key saved, encrypted on this computer.' : 'key removed.';
      await showKey();
    } catch (err) { problem(err); }
    $('claude-key-input').value = '';
  }
  $('claude-key-form').onsubmit = (e) => { e.preventDefault(); const value = $('claude-key-input').value.trim(); if (value) saveKey(value); };
  $('claude-key-clear').onclick = () => saveKey('');

  /* ---------------- sending ---------------- */
  function busy(on) {
    began = on ? Date.now() : 0;
    $('claude-send').hidden = modes.disabled = $('claude-new').disabled = $('claude-send').disabled = on;
    $('claude-stop').hidden = !on;
    showState();
  }
  const unsaved = () => (wb() ? vsDirty.size > 0 : [...openTabs.values()].some((t) => t.dirty));

  $('claude-ask').onsubmit = async (e) => {
    e.preventDefault();
    const said = field.value.trim();
    if (began || attached.busy() || !(said || attached.list().length)) return;
    if (said === '/forget') {
      try { await api.claudeForget(); field.value = ''; forget(); welcome(); status.textContent = 'Claude forgot the conversation.'; } catch (err) { status.textContent = `not forgotten: ${message(err)}`; }
      return;
    }
    const mode = modes.value;
    if (mode !== 'read' && unsaved()) { status.textContent = 'save your open files first, so Claude sees your changes and saving later does not undo its edits.'; return; }
    field.value = '';
    names.close();
    took = cost = null;
    now = 'starting…';
    busy(true);
    const files = attached.take();
    const mine = el('div', 'you', said);
    mine.append(files.row());
    add(mine);
    log.scrollTop = log.scrollHeight;
    let end;
    try {
      const r = await api.claudeSend({ text: said, mode, live: true, files: files.list });
      if (r.cancelled) { field.value = said; files.back(); mine.remove(); }
      end = r.cancelled ? 'not sent.' : r.stopped ? 'stopped.' : ['done', took && `${(took / 1000).toFixed(1)} s`, cost && `about $${cost.toFixed(2)} (estimate)`].filter(Boolean).join(' · ');
    } catch (err) {
      add(el('p', 'cg-failed', message(err)));
      if (!field.value) { field.value = said; files.back(); } // to try again
      end = 'failed.';
    }
    if (writing) { writing.classList.remove('cg-writing'); writing = null; }
    for (const card of cards.values()) if (card.sign.classList.contains('runs')) talk.mark(card, 'failed', 'stopped');
    busy(false);
    status.textContent = end;
    const enabled = settings.claude.enable;
    settings = await api.settingsGet(); // the first message may have turned Claude on
    if (settings.claude.enable !== enabled) $('settings-form').replaceChildren(); // built again when next opened
    welcome();
    await refreshOpenTabsFromDisk();
  };
  $('claude-stop').onclick = () => { say('stopping…'); api.claudeStop().catch(problem); };
  $('claude-new').onclick = async () => {
    try { await api.claudeReset(); forget(); welcome(); status.textContent = 'new conversation.'; field.focus(); } catch (err) { problem(err); }
  };

  field.onkeydown = (e) => {
    if (e.isComposing || names.key(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('claude-ask').requestSubmit(); }
  };

  CG.contexts.claude = { names, attached };
  api.onSettingsChanged(() => { if (!began) showKey().catch(problem); });
  showKey().catch(problem);
})();
