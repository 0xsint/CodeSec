'use strict';
// Codex, opencode and GitHub Copilot in the C# version's chat screen (chats.js), made like the Claude screen from the parts in
// claude-log.js. What they show comes from CodeSec.Core/Ai/Codex.cs and Acp.cs, which run each company's own program with its own
// sign-in. Uses names from ui/app.js and ui/workbench.js.
/** id: as in the settings and requests. what: { name, note, mine, commands, start, about, command }: see below for each. */
CG.assistant = (id, what) => {
  const { name } = what;
  const ask = (request) => (...args) => api[`${id}${request}`](...args);
  const IDEAS = [
    ['Fix the worst problem', 'Look for vulnerable code in this project and fix the worst problem that is real.'],
    ['Review my changes', 'Review my uncommitted Git changes for bugs and security problems. Do not change anything.'],
    ['Explain this project', 'Explain how this project is built, where its entry points are, and where it handles untrusted input.'],
  ];
  const { button, spacer } = CG;
  const view = el('div', 'win cg');
  view.id = `win-${id}`;
  const log = el('div', 'md scroll cg-log');
  log.id = `${id}-log`;
  log.setAttribute('role', 'log');
  const status = el('span');
  status.id = `${id}-status`;
  status.setAttribute('role', 'status');
  let skills = null; // a promise of what else there is after a slash, for the open project
  let known = null; // what codex-state said last
  let began = 0;      // when the turn started; 0 if none runs
  const problem = (err) => { status.textContent = message(err); };

  /* ---------------- the parts ---------------- */
  const talk = CG.conversation(log, problem, name);
  const { add, change, cards, text } = talk;
  const asks = CG.approvals({ talk, log, who: name, answer: (n, reply) => ask('Answer')(n, reply).catch(problem), changed: () => showState() });

  const fresh = button('', '+ new conversation', async () => {
    try { await ask('Reset')(); forget(); welcome(); status.textContent = 'new conversation.'; field.focus(); } catch (err) { problem(err); }
  });
  const account = el('span', 'cg-hint cg-account');
  const top = el('div', 'win-bar');
  top.append(fresh, spacer(), account);

  const usage = CG.meter({ nothing: 'shown after the first answer', note: what.note });
  const state = el('div', 'cg-state');
  const clock = el('span', 'cg-clock');
  state.append(el('span', 'cg-dot'), status, clock);

  const form = el('form', 'cg-form');
  form.id = `${id}-ask`;
  const field = el('textarea');
  field.id = `${id}-text`;
  field.rows = 2;
  field.placeholder = `Ask ${name}, or tell it what to change. / for commands, @ names a file`;
  field.setAttribute('aria-label', `Message to ${name}`);
  const attached = CG.attachments({ area: view, field, problem });
  const MINE = [
    { name: 'new', aliases: ['clear', 'reset'], about: 'Start a new conversation', run: () => { if (began) throw new Error('wait until the answer is there, or stop it.'); fresh.click(); } },
    { name: 'model', hint: '[name]', about: 'Choose the model', run: (words) => { const chose = CG.useModel(model, words); if (chose) status.textContent = `model: ${chose}.`; } },
    ...what.mine,
    { name: 'usage', aliases: ['status'], about: 'Show what is used', run: () => { usage.node.open = true; } },
    { name: 'forget', about: 'Delete this conversation' },
  ];
  const names = CG.mentions(field, problem, { own: MINE, commands: async () => {
    if (!(known && known.ready)) return MINE;
    skills ||= what.commands().catch(() => null).then((all) => { if (!all || !all.length) skills = null; return all || []; });
    const taken = new Set(MINE.map((c) => c.name));
    return [...MINE, ...(await skills).filter((c) => !taken.has(c.name))];
  } });
  const choice = (id, label, options) => { const s = el('select', 'cg-quiet'); s.id = id; s.title = label; s.setAttribute('aria-label', label); s.append(...options.map(([v, t]) => new Option(t, v))); return s; };
  const modes = choice(`${id}-mode`, `Ask first: ${name} asks before it changes files or runs commands. Auto: it works by itself. Read only: it cannot change files`, CG.MODES);
  CG.keepMode(modes, id);
  const model = choice(`${id}-model`, 'Model', [['', 'default model']]);
  const stop = button('', 'stop', () => { say('stopping…'); ask('Stop')().catch(problem); });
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
  api[`on${id[0].toUpperCase()}${id.slice(1)}Gui`]((e) => { if (Object.hasOwn(tells, e.type)) tells[e.type](e); });

  /* ---------------- the start: the program, an account, and ideas ---------------- */
  let asking = null;
  function refresh() {
    asking ||= (async () => {
      try {
        known = await ask('State')();
        const { models = [], model: chosen = '', usual } = known;
        const all = [['', usual ? `default (${(models.find((m) => m.id === usual) || { name: usual }).name})` : 'default model'], ...models.map((m) => [m.id, m.name])];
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
    if (!known) box.append(el('p', 'cg-hint', `Starting ${name}…`));
    else if (known.missing && known.server) {
      row.append(button('cg-main', 'How to install it', () => ask('SignIn')().catch(problem)), again);
      box.append(el('h2', '', `Get ${name} on the server`), el('p', '', `This project is on ${known.server}, so ${name} has to be there too, and it was not found. In a terminal there, run:`), el('pre', '', what.install), row);
    }
    else if (known.missing) {
      row.append(button('cg-main', 'How to install it', () => ask('SignIn')().catch(problem)), again);
      box.append(el('h2', '', `Get ${name}`), el('p', '', what.missing), row);
    } else if (known.failed) { row.append(again); box.append(el('h2', '', `${name} did not start`), el('p', '', known.failed), row); }
    else if (!known.ready) {
      const key = el('form', 'cg-key');
      const input = el('input');
      input.type = 'password'; input.autocomplete = 'off'; input.placeholder = `or an ${what.key}`; input.setAttribute('aria-label', what.key || '');
      key.append(input, el('button', '', 'use key'));
      key.hidden = !what.key;
      key.onsubmit = async (e) => {
        e.preventDefault();
        const value = input.value.trim();
        input.value = '';
        if (!value) return;
        try { await ask('SignIn')(value); status.textContent = 'signed in.'; await refresh(); } catch (err) { problem(err); }
      };
      row.append(button('cg-main', what.signIn, async () => {
        status.textContent = 'finish signing in in your browser.';
        try {
          const there = await ask('SignIn')();
          if (!there) return;
          const old = box.querySelector('.cg-code');
          if (old) old.remove();
          const code = el('p', 'cg-code');
          code.append('Enter this code on the page that opened (', there.page, '): ', el('strong', '', there.code));
          row.after(code);
          status.textContent = 'waiting for you to sign in…';
        } catch (err) { problem(err); }
      }));
      box.append(el('h2', '', `Connect ${name}`), el('p', '', what.account), row, key, el('p', 'cg-hint', known.server ? `${name} on ${known.server} keeps the sign-in. It is not the one of this computer.` : `${name} itself keeps the sign-in, so it also counts for ${name} in a terminal.`));
    } else {
      const list = el('div', 'cg-ideas');
      for (const [title, ask] of IDEAS) { const b = button('', '', () => { field.value = ask; field.focus(); }); b.append(el('strong', '', title), el('span', '', ask)); list.append(b); } // for the user to read and send
      box.append(el('h2', '', `What should ${name} do?`), list, el('p', 'cg-hint', what.about));
    }
    log.append(box);
  }
  model.onchange = async () => {
    try {
      const all = await api.settingsGet();
      settings = await api.settingsSet({ ...all, [id]: { ...all[id], model: model.value } });
      if ($(`${id}.model`)) $(`${id}.model`).value = model.value; // the Settings form, once built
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
      try { const r = await ask('Forget')(); field.value = ''; forget(); welcome(); status.textContent = r && r.gone === false ? `CodeSec forgot the conversation. ${name} keeps its own record, which it cannot delete from here.` : `${name} forgot the conversation.`; } catch (err) { status.textContent = `not forgotten: ${message(err)}`; }
      return;
    }
    const command = what.command && what.command.exec(said);
    const mode = modes.value;
    if (mode !== 'read' && unsaved()) { status.textContent = 'save your open files first, so it sees your changes and saving later does not undo its edits.'; return; }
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
      const r = await ask('Send')(command ? { text: command[2] || '', mode, files: files.list, command: command[1] } : { text: said, mode, files: files.list });
      if (r.cancelled) { back(); mine.remove(); }
      end = r.cancelled ? 'not sent.' : r.stopped ? 'stopped.' : took ? `done · ${(took / 1000).toFixed(1)} s` : 'done';
    } catch (err) { add(el('p', 'cg-failed', message(err))); back(); end = 'failed.'; }
    if (writing) { writing.classList.remove('cg-writing'); writing = null; }
    for (const card of cards.values()) if (card.sign.classList.contains('runs')) talk.mark(card, 'failed', 'stopped');
    busy(false);
    status.textContent = end;
    const { enable, auto } = settings[id];
    settings = await api.settingsGet(); // the first message may have turned it on
    if (settings[id].enable !== enable || settings[id].auto !== auto) $('settings-form').replaceChildren(); // built again when next opened
    welcome();
    await refreshOpenTabsFromDisk();
  };
  field.onkeydown = (e) => { if (e.isComposing || names.key(e)) return; if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };

  CG.contexts[id] = { names, attached };
  /** For chats.js: it is asked for its account when it is first looked at, not before. */
  return { view, enter() { if (!known || known.failed || known.missing || !known.ready) { welcome(); refresh(); } } };
};

CG.assistants = {
  codex: CG.assistant('codex', {
    name: 'Codex', note: 'As Codex reports it. The limits are those of your ChatGPT plan. With an API key there are none.',
    mine: [
      { name: 'review', hint: '[what to look at]', about: 'Review your uncommitted changes, or what you name' },
      { name: 'compact', about: 'Sum up the conversation, to make room' },
      { name: 'init', about: 'Write an AGENTS.md that tells Codex about this project', text: 'Write a file named AGENTS.md for this project, as a short guide for contributors: how it is laid out, how to build, run and test it, and its conventions. Look at the project first, and only say what is true of it.' },
    ],
    command: /^\/(compact|review)(?:\s+([^]*))?$/, // these are requests of their own
    commands: async () => (await api.codexSkills() || []).map((s) => ({ name: s.name, insert: `$${s.name}`, about: `${s.about} (skill${s.scope === 'repo' ? ' of this project' : ''})` })),
    install: 'npm install -g @openai/codex', missing: 'This needs the Codex program from OpenAI, which was not found on this computer.',
    signIn: 'Sign in with ChatGPT', account: 'Use your ChatGPT account, or an API key.', key: 'OpenAI API key',
    about: 'Your messages and the files Codex reads go to OpenAI. It asks before it changes a file. For work that must stay on this computer, use the local model.',
  }),
  opencode: CG.assistant('opencode', {
    name: 'opencode', note: 'As opencode reports it. What a model costs is an estimate.', mine: [], commands: () => api.opencodeCommands(),
    install: 'npm install -g @opencode/cli', missing: 'This needs the opencode program, which was not found on this computer.',
    signIn: 'How to connect a model', account: 'opencode has no model to use yet. Run "opencode auth login" in a terminal, then look again.', key: '',
    about: 'It works with the free models of its list, with models on this computer, and with any company you connect: run "opencode auth login" in a terminal. Your messages and the files it reads go to the company whose model you choose. A free one may learn from them.',
  }),
  copilot: CG.assistant('copilot', {
    name: 'GitHub Copilot', note: 'As Copilot reports it. What is left of your plan is on github.com, under Settings, Copilot.', mine: [], commands: () => api.copilotCommands(),
    install: 'npm install -g @github/copilot', missing: 'This needs the GitHub Copilot CLI, which was not found on this computer.',
    signIn: 'Sign in with GitHub', account: 'Use a GitHub account that has Copilot. There is a free plan too.', key: '',
    about: 'Your messages and the files Copilot reads go to GitHub, and to the company whose model you choose. It asks before it changes a file. For work that must stay on this computer, use the local model.',
  }),
};
