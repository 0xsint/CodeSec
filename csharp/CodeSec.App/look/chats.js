'use strict';
// One screen for all chats of the C# version: the assistants of several companies, the model on this computer, and generating code. The page
// (ui/) and the first CodeSec have a screen for each; here the others are put into the chat screen, with a row of tabs.
(() => {
  const KINDS = [
    ['claude', 'Claude', 'Anthropic, with an API key'],
    ['claude-code', 'Claude Code', 'Anthropic, with your Claude account or an API key'],
    ['codex', 'Codex', 'OpenAI, with your ChatGPT account or an API key'],
    ['opencode', 'opencode', 'An open program for models of many companies, also free ones'],
    ['copilot', 'Copilot', 'GitHub Copilot, with your GitHub account'],
    ['local', 'Local model', 'A model on this computer. Nothing is sent anywhere'],
    ['generate', 'Generate', 'New code or files, from a model on this computer'],
  ];
  const { button } = CG;
  const chat = $('win-chat');

  /* ---------------- one screen from three ---------------- */
  const local = el('div', 'win');
  local.id = 'chat-local';
  local.append(...chat.childNodes);
  const tabs = el('div', 'bottom-tabs cg-kinds');
  tabs.setAttribute('role', 'tablist');
  const parts = { local, claude: $('win-claude'), ...Object.fromEntries(Object.entries(CG.assistants).map(([id, a]) => [id, a.view])), generate: $('win-generate') };
  chat.classList.add('cg');
  chat.append(tabs, ...Object.values(parts));
  for (const p of Object.values(parts)) p.classList.add('kind');
  $('claude-views').hidden = true;
  for (const id of ['claude', 'generate']) {
    for (const list of [WINDOWS, PLACED]) if (list.includes(id)) list.splice(list.indexOf(id), 1);
    document.querySelector(`#windows [data-win=${id}]`).remove();
  }
  labelTabs();

  // Those that the user turned off in Settings are not shown.
  const has = (id) => !(settings && settings.chats) || settings.chats[id === 'claude-code' ? 'claudeCode' : id] !== false;
  const none = el('p', 'empty', 'All chats are turned off. Turn one on in Settings, under "Chats".');
  none.hidden = true;
  chat.append(none);
  let kind = 'claude';
  try { const last = localStorage.getItem('chat-kind'); if (KINDS.some(([k]) => k === last)) kind = last; } catch { /* the first */ }
  const entered = enteredWindow;
  /** Fills the part that is shown, as its own screen would have been. */
  const enter = () => { if (!has(kind)) return; if (CG.assistants[kind]) CG.assistants[kind].enter(); else entered({ local: 'chat', generate: 'generate' }[kind] || 'claude'); };
  function choose(next) {
    kind = has(next) ? next : (KINDS.find(([k]) => has(k)) || [next])[0];
    if (kind === next) try { localStorage.setItem('chat-kind', kind); } catch { /* not remembered */ }
    none.hidden = has(kind);
    for (const b of tabs.children) { b.hidden = !has(b.dataset.kind); const on = b.dataset.kind === kind; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); }
    for (const [name, p] of Object.entries(parts)) p.hidden = !has(kind) || name !== (kind === 'claude-code' ? 'claude' : kind);
    if (parts.claude.hidden === false) showClaudeView(kind === 'claude-code' ? 'terminal' : 'panel');
  }
  for (const [id, label, title] of KINDS) {
    const b = button('', label, () => { choose(id); enter(); });
    b.dataset.kind = id;
    b.title = title;
    b.setAttribute('role', 'tab');
    tabs.append(b);
  }
  tabs.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...tabs.children].filter((b) => !b.hidden);
    const next = all[(all.indexOf(document.activeElement) + step + all.length) % all.length];
    next.click(); next.focus();
  };
  choose(kind);
  // Each change of the settings ends here.
  const applied = applyNoAi;
  applyNoAi = () => { // eslint-disable-line no-global-assign
    applied();
    const before = kind;
    choose(kind);
    if (kind !== before && !chat.hidden && !settings.noAi) enter();
  };

  // The rest of the page still names the screens there were.
  const show = showWindow;
  const NAMED = { chat: () => 'local', generate: () => 'generate', codex: () => 'codex', opencode: () => 'opencode', copilot: () => 'copilot', 'claude-code': () => 'claude-code', claude: () => (claudeView === 'terminal' ? 'claude-code' : 'claude') };
  showWindow = (name) => { // eslint-disable-line no-global-assign
    if (!Object.hasOwn(NAMED, name)) { show(name); return; }
    if (!(settings && settings.noAi)) choose(NAMED[name]());
    const seen = !chat.hidden;
    show('chat');
    if (seen) enter();
  };
  enteredWindow = (name) => { if (name === 'chat') enter(); else entered(name); }; // eslint-disable-line no-global-assign
  document.querySelector('#windows [data-win=chat]').addEventListener('click', (e) => { e.stopPropagation(); show('chat'); }); // as it was left

  /* ---------------- the local model and generate, like the others ---------------- */
  const spacer = () => el('span', 'spacer');
  function dress(form, field, controls, label) {
    form.classList.add('cg-form');
    const tools = el('div', 'cg-tools');
    tools.append(...controls);
    field.setAttribute('aria-label', label);
    form.append(field, tools);
    return tools;
  }
  const quiet = (id, label) => { const s = $(id); s.classList.add('cg-quiet'); s.setAttribute('aria-label', label); s.title = label; return s; };
  const more = el('details', 'cg-more');
  const bars = [...local.querySelectorAll(':scope > .win-bar')].filter((b) => b.id !== 'model-bar');
  const picks = [quiet('chat-file', 'What the question is about'), quiet('model', 'Model')];
  const web = $('chat-web').closest('label');
  bars[0].replaceChildren($('model-remove'));
  more.append(el('summary', '', 'Models and training'), ...bars);
  local.prepend(more);
  dress($('ask'), $('text'), [...picks, web, spacer(), $('stop'), $('send')], 'Message to the local model');

  const generate = parts.generate;
  const choice = [quiet('gen-lang', 'Language'), quiet('gen-model', 'Model'), $('gen-scaffold').closest('label')];
  generate.querySelector('.win-bar').remove();
  generate.querySelector('.note').remove();
  dress($('gen-ask'), $('gen-text'), [...choice, spacer(), $('gen-stop'), $('gen-send')], 'What to generate');
  generate.append($('gen-ask')); // below what was made
  $('claude-ask').classList.add('cg-form');

  /* ---------------- attached files, for those that ask through ui/app.js and ui/vix.js ---------------- */
  /** Sends the files along. keep: also with the questions after it, as these models are told everything anew each time. */
  function attach({ area, form, field, log, row, say, calls, keep, as }) {
    const files = CG.attachments({ area, field, problem: (err) => say(message(err)) });
    row.prepend(files.button);
    if (as) CG.contexts[as] = { attached: files };
    form.prepend(files.chips);
    let kept = [];
    for (const call of calls) {
      const ask = api[call];
      api[call] = async (q) => {
        if (!keep || !q.history.length) kept = [];
        const mine = files.take();
        const said = [...log.querySelectorAll('.you')].at(-1);
        if (said) said.append(mine.row());
        const all = [...kept, ...mine.list].slice(-10);
        try { const r = await ask({ ...q, files: all }); if (keep) kept = all; return r; } catch (err) { mine.back(); throw err; }
      };
    }
  }
  attach({ as: 'local', area: local, form: $('ask'), field: $('text'), log: $('log'), row: $('ask').querySelector('.cg-tools'), calls: ['chat'], keep: true, say: (t) => { $('log').append(el('p', 'empty', t)); } });
  attach({ as: 'generate', area: generate, form: $('gen-ask'), field: $('gen-text'), log: $('gen-log'), row: $('gen-ask').querySelector('.cg-tools'), calls: ['generateCode', 'generateScaffold'], say: (t) => { $('gen-log').append(el('p', 'empty', t)); } });
  attach({ as: 'vix', area: $('vix-pane'), form: $('vix-ask'), field: $('vix-text'), log: $('vix-log'), row: $('vix-ask').querySelector('.vix-row'), calls: ['vixAsk'], say: (t) => { $('vix-status').textContent = t; } });

  /* ---------------- commands, for those that have none of their own ---------------- */
  const stopFirst = () => { throw new Error('wait until the answer is there, or stop it.'); };
  function commands({ field, form, say, mine }) {
    const list = CG.mentions(field, (err) => say(message(err)), { files: false, own: mine, commands: async () => mine });
    form.classList.add('cg-lists');
    form.prepend(list.list);
    field.addEventListener('keydown', (e) => { if (!e.isComposing && list.key(e)) e.stopImmediatePropagation(); }, true); // before the field's own, where Enter sends
    form.addEventListener('submit', () => list.close(), true);
  }
  const fresh = (send, run) => ({ name: 'new', aliases: ['clear', 'reset'], about: 'Start a new conversation', run: () => { if (send.disabled) stopFirst(); return run(); } });
  const pickModel = (select) => ({ name: 'model', hint: '[name]', about: 'Choose the model', run: (words) => { CG.useModel(select, words); } });
  commands({ field: $('text'), form: $('ask'), say: (t) => { $('log').append(el('p', 'empty', t)); }, mine: [fresh($('send'), () => $('chat-file').onchange()), pickModel($('model')), ...CG.ASKS] });
  commands({ field: $('vix-text'), form: $('vix-ask'), say: (t) => { $('vix-status').textContent = t; }, mine: [fresh($('vix-send'), () => $('vix-new').onclick()), pickModel($('vix-model')), ...CG.ASKS] });

  /* ---------------- "Include in Context", in the right-click menus of files and of the editor ---------------- */
  // Vix is beside the chat screen, not in it.
  let last = 'chat';
  try { if (localStorage.getItem('chat-last') === 'vix') last = 'vix'; } catch { /* the chat screen */ }
  const use = (who) => { if (who === last) return; last = who; try { localStorage.setItem('chat-last', who); } catch { /* not remembered */ } };
  for (const [who, area] of [['vix', $('vix-pane')], ['chat', chat]]) for (const used of ['focusin', 'pointerdown', 'drop']) area.addEventListener(used, () => use(who), true);
  /** Adds to the message of the chat that was used last; the user still sends it. selection: { file, from, to, text }. */
  async function include({ files = [], selection }) {
    if (settings.noAi) return;
    const toVix = last === 'vix' && vixSeen();
    if (!toVix) show('chat');
    if (!toVix && !has(kind)) return;
    const { names, attached } = CG.contexts[toVix ? 'vix' : kind];
    const lines = selection && (selection.from === selection.to ? `line ${selection.from}` : `lines ${selection.from}-${selection.to}`);
    if (selection) { await attached.addText(`${basename(selection.file)} ${lines}`, `${selection.file}, ${lines}:\n${selection.text}`); return; }
    for (const file of files) if (names) names.add(file); else await attached.addText(file, await api.read(file)); // those with names read files themselves
  }
  const say = (err) => { $('status').textContent = message(err); };
  api.onContextInclude((what) => include(what).catch(say));
  vsSays.include = ({ files, selection }) => { // from the editor's frame, where extensions draw: only text, for the user to look at
    const s = selection && { file: String(selection.file), from: Number(selection.from), to: Number(selection.to), text: String(selection.text) };
    include({ files: Array.isArray(files) ? files.slice(0, 10).map(String) : [], selection: s }).catch(say);
  };
})();
