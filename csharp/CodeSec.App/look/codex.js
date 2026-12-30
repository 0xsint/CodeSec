'use strict';
// Codex in the C# version's chat screen (chats.js), made like the Claude screen from the parts in claude-log.js. What it shows
// comes from CodeSec.Core/Ai/Codex.cs, which runs OpenAI's Codex program with its own sign-in. Uses names from ui/app.js and ui/workbench.js.
(() => {
  const IDEAS = [
    ['Fix the worst problem', 'Look for vulnerable code in this project and fix the worst problem that is real.'],
    ['Review my changes', 'Review my uncommitted Git changes for bugs and security problems. Do not change anything.'],
    ['Explain this project', 'Explain how this project is built, where its entry points are, and where it handles untrusted input.'],
  ];
  const { button, spacer } = CG;
  const view = el('div', 'win cg');
  view.id = 'win-codex';
  const log = el('div', 'md scroll cg-log');
  log.id = 'codex-log';
  log.setAttribute('role', 'log');
  const status = el('span');
  status.id = 'codex-status';
  status.setAttribute('role', 'status');
  let skills = null; // a promise of them, for the open project
  let known = null; // what codex-state said last
  let began = 0;      // when the turn started; 0 if none runs
  const problem = (err) => { status.textContent = message(err); };

  /* ---------------- the parts ---------------- */
  const talk = CG.conversation(log, problem, 'Codex');
  const { add, change, cards, text } = talk;
  const asks = CG.approvals({ talk, log, who: 'Codex', answer: (id, reply) => api.codexAnswer(id, reply).catch(problem), changed: () => showState() });

  const fresh = button('', '+ new conversation', async () => {
    try { await api.codexReset(); forget(); welcome(); status.textContent = 'new conversation.'; field.focus(); } catch (err) { problem(err); }
  });
  const account = el('span', 'cg-hint cg-account');
  const top = el('div', 'win-bar');
  top.append(fresh, spacer(), account);

  const usage = CG.meter({ nothing: 'shown after the first answer', note: 'As Codex reports it. The limits are those of your ChatGPT plan. With an API key there are none.' });
  const state = el('div', 'cg-state');
  const clock = el('span', 'cg-clock');
  state.append(el('span', 'cg-dot'), status, clock);

  const form = el('form', 'cg-form');
  form.id = 'codex-ask';
  const field = el('textarea');
  field.id = 'codex-text';
  field.rows = 2;
  field.placeholder = 'Ask Codex, or tell it what to change. / for commands, @ names a file';
  field.setAttribute('aria-label', 'Message to Codex');
  const attached = CG.attachments({ area: view, field, problem });
  const MINE = [
    { name: 'new', aliases: ['clear', 'reset'], about: 'Start a new conversation', run: () => { if (began) throw new Error('wait until the answer is there, or stop it.'); fresh.click(); } },
    { name: 'model', hint: '[name]', about: 'Choose the model', run: (words) => { const chose = CG.useModel(model, words); if (chose) status.textContent = `model: ${chose}.`; } },
    { name: 'review', hint: '[what to look at]', about: 'Review your uncommitted changes, or what you name' },
    { name: 'compact', about: 'Sum up the conversation, to make room' },
    { name: 'init', about: 'Write an AGENTS.md that tells Codex about this project', text: 'Write a file named AGENTS.md for this project, as a short guide for contributors: how it is laid out, how to build, run and test it, and its conventions. Look at the project first, and only say what is true of it.' },
    { name: 'usage', aliases: ['status'], about: 'Show what is used of your plan', run: () => { usage.node.open = true; } },
    { name: 'forget', about: 'Delete this conversation' },
  ];
  const names = CG.mentions(field, problem, { own: MINE, commands: async () => {
    if (!(known && known.ready)) return MINE;
    skills ||= api.codexSkills().catch(() => null).then((all) => { if (!all) skills = null; return all || []; });
    const taken = new Set(MINE.map((c) => c.name));
    return [...MINE, ...(await skills).filter((s) => !taken.has(s.name)).map((s) => ({ name: s.name, insert: `$${s.name}`, about: `${s.about} (skill${s.scope === 'repo' ? ' of this project' : ''})` }))];
  } });
  const choice = (id, label, options) => { const s = el('select', 'cg-quiet'); s.id = id; s.title = label; s.setAttribute('aria-label', label); s.append(...options.map(([v, t]) => new Option(t, v))); return s; };
  const modes = choice('codex-mode', 'Mode: with read only, Codex cannot change files', [['ask', 'ask first'], ['read', 'read only']]);
  const model = choice('codex-model', 'Model', [['', 'default model']]);
  const stop = button('', 'stop', () => { say('stopping…'); api.codexStop().catch(problem); });
  stop.hidden = true;
  const send = el('button', 'cg-main', 'send');
  const tools = el('div', 'cg-tools');
  tools.append(attached.button, names.button, modes, model, spacer(), stop, send);
  form.append(names.list, attached.chips, field, tools);
  view.append(top, usage.node, log, talk.changed, state, form);

  /* ---------------- the conversation ---------------- */
  let writing = null; // the text that is still being written
  let plan = null;    // the card with its steps
  let took = null;
  let now = '';       // what it is doing

  const say = (words) => { now = words; showState(); };
  function showState() {
    const waiting = asks.waiting();
    state.className = `cg-state${began ? waiting ? ' cg-asks' : ' cg-works' : ''}`;
    if (!began) { clock.textContent = ''; return; }
    status.textContent = waiting ? 'waiting for your answer' : now;
    const s = Math.floor((Date.now() - began) / 1000);
    clock.textContent = s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }
  setInterval(() => { if (began) showState(); }, 1000);
  function forget() { talk.forget(); asks.clear(); writing = plan = null; }

  const tells = {
    you: (e) => add(el('div', 'you', e.text)),
    stream(e) { if (!writing) { writing = text(''); writing.classList.add('cg-writing'); add(writing); } change(() => { writing.innerHTML = e.html; }); }, // escaped by Explain.Html
    text(e) { if (!writing) { add(text(e.html)); return; } change(() => { writing.innerHTML = e.html; }); writing.classList.remove('cg-writing'); writing = null; },
    state(e) { say({ thinking: 'thinking…', writing: 'writing…', retrying: 'the connection broke, trying again…', reviewing: 'reviewing…', compacting: 'summing up the conversation…' }[e.state] || 'thinking…'); },
    tool(e) { if (!e.tool) { add(el('div', 'claude-tool', e.text)); return; } talk.tool(e); say(`${CG.nameOf(e.tool)}…`); },
    'tool-done'(e) { talk.done(e); say('thinking…'); },
    plan(e) {
      if (!plan) { plan = el('ul', 'cg-plan'); add(plan); }
      change(() => plan.replaceChildren(...e.steps.map((s) => { const row = el('li', { completed: 'done', inProgress: 'now' }[s.status] || '', s.text); if (s.status === 'inProgress') row.setAttribute('aria-current', 'step'); return row; })));
    },
    ask: asks.open,
    'ask-closed': asks.closed,
    result(e) { took = e.ms; },
    usage: usage.show,
    account(e) { if (e.error) problem(new Error(e.error)); else { status.textContent = 'signed in.'; refresh(); } },
    reset(e) {
      skills = null;
      forget();
      for (const old of e.log) tells[old.type](old);
      status.textContent = e.log.length ? 'your earlier conversation about this project.' : '';
      log.scrollTop = log.scrollHeight;
      if (known) refresh(); else welcome();
    },
  };
  api.onCodexGui((e) => { if (Object.hasOwn(tells, e.type)) tells[e.type](e); });

  /* ---------------- the start: the program, an account, and ideas ---------------- */
  let asking = null;
  function refresh() {
    asking ||= (async () => {
      try {
        known = await api.codexState();
        const { models = [], model: chosen = '' } = known;
        const all = [['', 'default model'], ...models.map((m) => [m.id, m.name])];
        if (!all.some(([v]) => v === chosen)) all.push([chosen, chosen]);
        model.replaceChildren(...all.map(([v, t]) => new Option(t, v)));
        model.value = chosen;
        account.textContent = known.account || '';
      } catch (err) { known = { failed: message(err) }; }
      asking = null;
      welcome();
    })();
    return asking;
  }
  function welcome() {
    form.hidden = usage.node.hidden = !(known && known.ready);
    fresh.disabled = !!began;
    const old = log.querySelector('.cg-welcome');
    if (old) old.remove();
    if (began || (log.children.length && known && known.ready)) return;
    const box = el('div', 'cg-welcome');
    const row = el('div', 'cg-buttons');
    const again = button('', 'Look again', () => { known = null; welcome(); refresh(); });
    if (!known) box.append(el('p', 'cg-hint', 'Starting Codex…'));
    else if (known.missing && known.server) {
      row.append(button('cg-main', 'How to install it', () => api.codexSignIn().catch(problem)), again);
      box.append(el('h2', '', 'Get Codex on the server'), el('p', '', `This project is on ${known.server}, so Codex has to be there too, and it was not found. In a terminal there, run:`), el('pre', '', 'npm install -g @openai/codex'), row);
    }
    else if (known.missing) {
      row.append(button('cg-main', 'How to install it', () => api.codexSignIn().catch(problem)), again);
      box.append(el('h2', '', 'Get Codex'), el('p', '', 'This needs the Codex program from OpenAI, which was not found on this computer.'), row);
    } else if (known.failed) { row.append(again); box.append(el('h2', '', 'Codex did not start'), el('p', '', known.failed), row); }
    else if (!known.ready) {
      const key = el('form', 'cg-key');
      const input = el('input');
      input.type = 'password'; input.autocomplete = 'off'; input.placeholder = 'or an OpenAI API key'; input.setAttribute('aria-label', 'OpenAI API key');
      key.append(input, el('button', '', 'use key'));
      key.onsubmit = async (e) => {
        e.preventDefault();
        const value = input.value.trim();
        input.value = '';
        if (!value) return;
        try { await api.codexSignIn(value); status.textContent = 'signed in.'; await refresh(); } catch (err) { problem(err); }
      };
      row.append(button('cg-main', 'Sign in with ChatGPT', async () => {
        status.textContent = 'finish signing in in your browser.';
        try {
          const there = await api.codexSignIn();
          if (!there) return;
          const old = box.querySelector('.cg-code');
          if (old) old.remove();
          const code = el('p', 'cg-code');
          code.append('Enter this code on the page that opened (', there.page, '): ', el('strong', '', there.code));
          row.after(code);
          status.textContent = 'waiting for you to sign in…';
        } catch (err) { problem(err); }
      }));
      box.append(el('h2', '', 'Connect Codex'), el('p', '', 'Use your ChatGPT account, or an API key.'), row, key, el('p', 'cg-hint', known.server ? `Codex on ${known.server} keeps the sign-in. It is not the one of this computer.` : 'Codex itself keeps the sign-in, so it also counts for Codex in a terminal.'));
    } else {
      const list = el('div', 'cg-ideas');
      for (const [title, ask] of IDEAS) { const b = button('', '', () => { field.value = ask; field.focus(); }); b.append(el('strong', '', title), el('span', '', ask)); list.append(b); } // for the user to read and send
      box.append(el('h2', '', 'What should Codex do?'), list, el('p', 'cg-hint', 'Your messages and the files Codex reads go to OpenAI. It asks before it changes a file. For work that must stay on this computer, use the local model.'));
    }
    log.append(box);
  }
  model.onchange = async () => {
    try {
      const all = await api.settingsGet();
      settings = await api.settingsSet({ ...all, codex: { ...all.codex, model: model.value } });
      if ($('codex.model')) $('codex.model').value = model.value; // the Settings form, once built
    } catch (err) { problem(err); }
  };

  /* ---------------- sending ---------------- */
  function busy(on) {
    began = on ? Date.now() : 0;
    send.hidden = send.disabled = modes.disabled = model.disabled = fresh.disabled = on;
    stop.hidden = !on;
    showState();
  }
  const unsaved = () => (wb() ? vsDirty.size > 0 : [...openTabs.values()].some((t) => t.dirty));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const said = field.value.trim();
    if (began || attached.busy() || !(said || attached.list().length)) return;
    if (said === '/forget') {
      try { await api.codexForget(); field.value = ''; forget(); welcome(); status.textContent = 'Codex forgot the conversation.'; } catch (err) { status.textContent = `not forgotten: ${message(err)}`; }
      return;
    }
    const command = /^\/(compact|review)(?:\s+([^]*))?$/.exec(said);
    const mode = modes.value;
    if (mode === 'ask' && unsaved()) { status.textContent = 'save your open files first, so Codex sees your changes and saving later does not undo its edits.'; return; }
    field.value = '';
    names.close();
    took = plan = null;
    now = 'starting…';
    busy(true);
    const files = attached.take();
    const mine = el('div', 'you', said);
    mine.append(files.row());
    add(mine);
    log.scrollTop = log.scrollHeight;
    const back = () => { if (!field.value) { field.value = said; files.back(); } }; // to try again
    let end;
    try {
      const r = await api.codexSend(command ? { text: command[2] || '', mode, files: files.list, command: command[1] } : { text: said, mode, files: files.list });
      if (r.cancelled) { back(); mine.remove(); }
      end = r.cancelled ? 'not sent.' : r.stopped ? 'stopped.' : took ? `done · ${(took / 1000).toFixed(1)} s` : 'done';
    } catch (err) { add(el('p', 'cg-failed', message(err))); back(); end = 'failed.'; }
    if (writing) { writing.classList.remove('cg-writing'); writing = null; }
    for (const card of cards.values()) if (card.sign.classList.contains('runs')) talk.mark(card, 'failed', 'stopped');
    busy(false);
    status.textContent = end;
    const { enable } = settings.codex;
    settings = await api.settingsGet(); // the first message may have turned Codex on
    if (settings.codex.enable !== enable) $('settings-form').replaceChildren(); // built again when next opened
    welcome();
    await refreshOpenTabsFromDisk();
  };
  field.onkeydown = (e) => { if (e.isComposing || names.key(e)) return; if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };

  CG.contexts.codex = { names, attached };
  /** For chats.js: it is asked for its account when it is first looked at, not before. */
  CG.codex = { view, enter() { if (!known || known.failed || known.missing || !known.ready) { welcome(); refresh(); } } };
})();
