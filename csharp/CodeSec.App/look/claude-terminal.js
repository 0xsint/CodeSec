'use strict';
// Claude Code in the C# version's chat screen. It is the program as Anthropic ships it, in the terminal of ui/app.js, with its
// own sign-in and approvals. Around it: what was said, as cards, from the record it keeps (CodeSec.Core/Ai/ClaudeTranscript.cs),
// and a field to write in. The menu of a command such as /model is a card too. When it asks for a permission, that is not drawn
// anew: the terminal itself comes into view then, with buttons that move its pointer and press Enter.
(() => {
  const { button } = CG;
  const view = $('claude-view-terminal');
  const start = $('claude-term-start');
  const stop = $('claude-term-stop');
  const status = $('claude-term-status');
  const problem = (err) => { status.textContent = message(err); };
  const ABOUT = 'Sign in on first start. Your messages and the files Claude reads go to Anthropic. The conversation of each project goes on next time.';

  view.classList.add('cg');
  const log = el('div', 'md scroll cg-log');
  log.setAttribute('role', 'log');
  const talk = CG.conversation(log, problem);
  const screen = el('div', 'cg-screen');
  const choices = el('div', 'cg-buttons cg-choices');
  screen.append($('claude-term'), choices);
  const swap = button('', 'show terminal', () => { whole = !whole; layout(); if (whole && claudeXterm) claudeXterm.focus(); });
  start.textContent = 'start Claude Code';
  view.querySelector('.win-bar').replaceChildren(start, stop, el('span', 'spacer'), swap);

  const usage = CG.meter({ nothing: 'shown after the first answer', note: 'As Claude Code reports it. The limits are those of your Claude plan, which other Claude apps use too. With an API key there are none, and the cost is an estimate.' });
  const state = el('div', 'cg-state');
  status.setAttribute('role', 'status');
  status.textContent = '';
  state.append(el('span', 'cg-dot'), status);
  const form = el('form', 'cg-form');
  form.id = 'claude-term-ask';
  const field = el('textarea');
  field.id = 'claude-term-text';
  field.rows = 2;
  field.placeholder = 'Write to Claude Code. / starts one of its commands, @ names a file';
  field.setAttribute('aria-label', 'Message to Claude Code');
  const attached = CG.attachments({ area: view, field, problem, pasteOn: view }); // also when pasted into the terminal
  const send = el('button', 'cg-main', 'send');
  let ready = false;
  const interrupt = button('', 'interrupt', () => api.claudeTermWrite('\x1b').catch(problem));
  interrupt.title = 'Stops what Claude is doing (Esc)';
  // What it says it has, with the commands that only its terminal has, which it does not name.
  const SCREENS = [
    ['resume', 'Go on with an earlier conversation', '[session]', ['continue']], ['rewind', 'Go back to an earlier point of the conversation or the code', '', ['undo', 'checkpoint']], ['branch', 'Try another direction from here', '[name]'],
    ['plan', 'Plan before anything is changed', '[what]'], ['permissions', 'What Claude may do without asking', '', ['allowed-tools']], ['memory', 'Edit CLAUDE.md and what Claude remembers'], ['diff', 'Look at your uncommitted changes'],
    ['add-dir', 'Let Claude work in another folder too', '<path>'], ['btw', 'Ask something beside the conversation', '[question]'], ['skills', 'List the skills'], ['hooks', 'Show the hooks'], ['plugin', 'Manage plugins'], ['tasks', 'Show what runs in the background', '', ['bashes']],
    ['copy', 'Copy the last answer', '[N]'], ['export', 'Save the conversation as text', '[file]'], ['status', 'Show version, account and model'], ['statusline', 'Set up a status line'], ['theme', 'Change the colours of the terminal'], ['ide', 'Connect an editor'],
    ['login', 'Sign in, or change the account'], ['logout', 'Sign out'], ['help', 'Show help'], ['exit', 'End Claude Code', '', ['quit']],
  ].map(([name, about, hint = '', aliases = []]) => ({ name, about, hint, aliases }));
  let commands = null;
  const names = CG.mentions(field, problem, { commands: () => (commands ||= (ready ? api.claudeCommands({ terminal: true }).catch(() => null) : Promise.resolve(null)).then((all) => {
    if (!all) commands = null; // asked again next time
    const has = new Set((all || []).flatMap((c) => [c.name, ...c.aliases]));
    const usual = [['clear', 'Start a new conversation'], ['compact', 'Sum up the conversation, to make room', '[instructions]'], ['model', 'Choose the model', '[model]'], ['usage', 'Show what is used of your plan'], ['init', 'Write a CLAUDE.md about this project']].map(([name, about, hint = '']) => ({ name, about, hint, aliases: [] }));
    return [...(all || usual), ...SCREENS.filter((c) => !has.has(c.name)), { name: 'forget', about: 'CodeSec: delete this conversation, and start a new one' }];
  })) });
  const shortcut = (text) => button('cg-quiet', text, () => { field.value = text; form.requestSubmit(); });
  const tools = el('div', 'cg-tools');
  tools.append(attached.button, names.button, shortcut('/model'), shortcut('/compact'), el('span', 'spacer'), interrupt, send);
  form.append(names.list, attached.chips, field, tools);
  view.append(usage.node, log, talk.changed, screen, state, form);

  /* ---------------- what is shown ---------------- */
  let whole = false;   // the user wants to see the terminal
  let clean = true;    // whether there is a record to follow: not for projects on a server
  let said = false;    // whether anything is in the conversation
  let late = false;    // what was sent does not show up in the record, so the terminal has more to say
  // (ready is above, as the commands need it.) Whether it got as far as its field to write in; before, it may ask to sign in
  let options = null;  // the menu on its screen
  let works = false;
  let pending = null;  // the message that is on its way
  let lateTimer = null;
  const running = () => start.hidden;
  const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

  function layout() {
    const on = running();
    const full = on && (whole || !clean || !(said || ready));
    const open = full || (on && ((!!options && !card) || late));
    screen.hidden = !open;
    screen.classList.toggle('cg-full', full);
    log.hidden = full;
    swap.hidden = !on || !clean || !(said || ready);
    swap.textContent = whole ? 'show conversation' : 'show terminal';
    swap.setAttribute('aria-pressed', whole);
    form.hidden = !on;
    interrupt.hidden = !works;
    state.className = `cg-state${on && options ? ' cg-asks' : on && works ? ' cg-works' : ''}`;
    if (!on) welcome(); else if (ready && !said && (!log.children.length || log.querySelector('.cg-start'))) greet();
  }
  function greet() {
    if (log.querySelector('.cg-ready')) return;
    const box = el('div', 'cg-welcome cg-ready');
    box.append(el('h2', '', 'Claude Code is ready'), el('p', '', 'Tell it what to change, or ask about this project.'));
    log.replaceChildren(box);
  }
  function welcome() {
    if (log.querySelector('.cg-ready')) log.replaceChildren();
    if (log.children.length) return;
    const box = el('div', 'cg-welcome cg-start');
    const row = el('div', 'cg-buttons');
    row.append(button('cg-main', 'Start Claude Code', () => start.onclick()));
    box.append(el('h2', '', 'Claude Code'), el('p', '', 'Works with your Claude account or an API key.'), row, el('p', 'cg-hint', ABOUT));
    log.append(box);
  }

  /** The lines on its screen. */
  function rows() {
    const b = claudeXterm.buffer.active;
    return Array.from({ length: claudeXterm.rows }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) || '');
  }
  /** Whether its field to write in is there: a line with the pointer, below a rule. It is not while a menu or a screen of its own is open. */
  const RULE = /^\s*[─▔━]{8,}/;
  const hasField = (lines) => lines.some((l, i) => i && /^\s*[❯>](\s|$)/.test(l) && RULE.test(lines[i - 1]));
  /**
   * The menu that waits for an answer, or null: { options: [{ label, about, now }], at: which has the pointer, more, title, text }.
   * Its choices are in one column, numbered or not. Without numbers there has to be a line below that says which keys it takes.
   */
  function menu(lines = rows()) {
    const all = lines.map((l) => l.replace(/^(\s*)[│|]/, '$1 ').replace(/[│|]\s*$/, '').trimEnd());
    const from = all.findLastIndex((l) => /^\s*[❯>]\s+\S/.test(l));
    if (from < 0 || (from && RULE.test(all[from - 1]) && all[from + 1] !== undefined && RULE.test(all[from + 1]))) return null;
    const column = /^\s*[❯>]\s+/.exec(all[from])[0].length;
    const numbered = /^\d+\.\s/.test(all[from].slice(column));
    const indent = (l) => /^\s*/.exec(l)[0].length;
    const scrolls = (l) => /^\s*[↑↓]\s/.test(l);
    /** What a line is to the menu: a choice, more about the one before, or none of it. */
    const kind = (l) => (scrolls(l) ? 'more' : l === '' ? 'gap' : indent(l) > column ? 'about' : indent(l) === column && (!numbered || /^\d+\.\s/.test(l.slice(column))) ? 'choice' : 'end');
    let first = from;
    for (let i = from - 1; i >= 0; i--) {
      const k = kind(all[i]);
      if (k === 'end' || (k === 'gap' && !numbered)) break;
      if (k === 'choice') first = i;
    }
    const options = [];
    let at = 0;
    let more = all.slice(0, first).slice(-2).some(scrolls);
    let i = first;
    for (; i < all.length; i++) {
      const k = i === from ? 'choice' : kind(all[i]);
      if (k === 'end' || (k === 'gap' && !numbered)) break;
      if (k === 'more') more = true;
      if (k === 'about' && all[i - 1] !== '') options.at(-1).about += ` ${all[i].trim()}`;
      if (k !== 'choice') continue;
      if (i === from) at = options.length;
      const [label, ...about] = all[i].slice(column).replace(/^\d+\.\s+/, '').split(/\s{2,}/);
      options.push({ label: label.replace(/\s*[✔✓]$/, ''), about: about.join(' '), now: /[✔✓]$/.test(label) });
    }
    if (options.length < 2 && !more) return null;
    if (!numbered && !/\b(enter|esc) to \w/i.test(all.slice(i).join(' '))) return null;
    // What it says above the choices, from the last rule on.
    const top = all.slice(0, first).findLastIndex((l) => RULE.test(l));
    const said = all.slice(top + 1, first).filter((l) => !scrolls(l)).join('\n').split(/\n\s*\n/).map((p) => p.split('\n').map((l) => l.trim()).filter(Boolean)).filter((p) => p.length);
    const title = top >= 0 && said.length ? said[0].shift() : '';
    return { options, at, more, title, text: said.map((p) => p.join(' ')).filter(Boolean) };
  }
  const same = (a, b) => JSON.stringify(a && a.options.map((o) => o.label)) === JSON.stringify(b && b.options.map((o) => o.label));
  let picking = false;
  /** Moves its pointer to a choice, as the arrow keys do, and takes it. Nothing is taken unless the pointer is seen to be there. */
  async function pick(asked, i) {
    if (picking) return;
    picking = true;
    try {
      for (let tries = 0; tries < asked.options.length + 5; tries++) {
        let now = menu();
        for (let n = 0; n < 30 && !now; n++) { await pause(40); now = menu(); } // it is being drawn anew
        if (!same(now, asked)) { look(); return; } // another question took its place
        if (now.at === i) { await api.claudeTermWrite('\r'); return; }
        await api.claudeTermWrite(now.at < i ? '\x1b[B' : '\x1b[A');
        for (let n = 0; n < 20 && menu()?.at === now.at; n++) await pause(30);
      }
      status.textContent = 'that did not work. Answer in the terminal.';
      whole = true;
      layout();
    } catch (err) { problem(err); } finally { picking = false; }
  }

  /* A command of the user's: its menu is a card, and its answer comes from the record. The terminal opens only for one that has a screen of its own. */
  let command = null;  // { text, since } while its answer is not there
  let card = null;     // its menu, in the conversation
  function dropCard() { if (card) { card.remove(); card = null; } }
  function showCard() {
    dropCard();
    card = el('div', 'cg-tool cg-wants cg-menu');
    const box = el('div', 'cg-ask');
    box.append(el('strong', '', options.title), ...options.text.map((t) => el('p', 'cg-hint', t)));
    const list = el('div', 'cg-options');
    const mine = options;
    mine.options.forEach((o, i) => {
      const b = button(o.now ? 'cg-now' : '', '', () => pick(mine, i));
      b.append(el('strong', '', o.label));
      if (o.now) b.append(el('span', 'cg-tick', '✓ now'));
      if (o.about) b.append(el('small', '', o.about));
      list.append(b);
    });
    const row = el('div', 'cg-buttons');
    row.append(button('', 'cancel', () => api.claudeTermWrite('\x1b').catch(problem)));
    if (mine.more) row.append(button('', 'more in the terminal', () => { whole = true; layout(); }));
    box.append(list, row);
    card.append(box);
    talk.add(card);
    log.scrollTop = log.scrollHeight;
  }
  function endCommand() { command = null; clearInterval(commandTimer); }
  let commandTimer = null;
  function follow(text) {
    endCommand();
    command = { text, since: Date.now() };
    commandTimer = setInterval(() => {
      if (!command) return;
      if (works || options) { command.since = Date.now(); return; }
      if (Date.now() - command.since < (hasField(rows()) ? 6000 : 1500)) return;
      endCommand();
      late = true;
      look();
      layout();
    }, 300);
  }

  function tell() {
    status.textContent = options ? (card ? 'choose one' : 'Claude Code asks you something')
      : command?.text.startsWith('/compact') ? 'compacting the conversation…' : works ? 'working…' : '';
  }
  let gone = 0; // since when the menu cannot be seen
  function look() {
    if (!claudeXterm || !running()) return;
    const lines = rows();
    let now = menu(lines);
    if (!ready && !now && hasField(lines)) { ready = true; layout(); if (!screen.contains(document.activeElement)) return; field.focus(); }
    // The buttons make the terminal smaller, and it is drawn anew then: a menu that is away for a moment is still there.
    if (now || !options) gone = 0;
    else {
      gone ||= Date.now();
      if (Date.now() - gone < 400) { now = options; clearTimeout(looking); looking = setTimeout(look, 120); }
    }
    const busy = lines.some((l) => /esc to interrupt/i.test(l));
    if (same(now, options) && (!now || now.title === options.title) && busy === works) return;
    const fresh = !same(now, options) || (now && now.title !== options.title);
    options = now;
    works = busy;
    if (fresh) {
      dropCard();
      choices.replaceChildren();
      // Only what a command of the user's opened: what gives a permission is seen as Claude Code itself shows it.
      if (options && command && clean && ready && !whole && options.title) showCard();
      else if (options) { const mine = options; choices.append(...mine.options.map((o, i) => button(i === mine.at ? 'cg-main' : '', o.label, () => pick(mine, i)))); }
    }
    tell();
    layout();
  }
  let hooked = null;
  let looking = null;
  function hook() {
    if (!claudeXterm || hooked === claudeXterm) return;
    hooked = claudeXterm;
    // Not while it is in the middle of drawing.
    claudeXterm.onWriteParsed(() => { clearTimeout(looking); looking = setTimeout(look, 80); });
  }

  /* ---------------- starting and stopping ---------------- */
  const begin = start.onclick;
  start.onclick = async () => {
    if (view.hidden) showWindow('claude-code'); // from the command palette
    screen.hidden = false; // it is measured when it starts
    screen.classList.add('cg-full');
    log.hidden = true;
    const started = begin();
    hook();
    await started;
    if (running()) status.textContent = '';
    layout();
  };
  const stopped = claudeTermStopped;
  claudeTermStopped = (text) => { stopped(text); options = null; works = late = ready = false; endCommand(); dropCard(); choices.replaceChildren(); clearTimeout(lateTimer); layout(); }; // eslint-disable-line no-global-assign

  /* ---------------- the conversation ---------------- */
  const name = (text) => text.replace(/@"[^"]*\/attachments\/[0-9a-f]{12}\/\d+-([^"]+)"/g, '📎 $1');
  const tells = {
    you(e) { if (pending) { pending.remove(); pending = null; } late = false; clearTimeout(lateTimer); talk.add(el('div', 'you', name(e.text))); },
    command(e) { if (pending) { pending.remove(); pending = null; } late = false; endCommand(); if (card) { dropCard(); options = null; } tell(); talk.add(el('div', 'you cg-command', e.text)); },
    output(e) { late = false; endCommand(); tell(); talk.add(el('p', 'cg-output', e.text)); },
    text(e) { talk.add(talk.text(e.html)); },
    tool(e) { talk.tool(e); },
    'tool-done'(e) { talk.done(e); },
  };
  api.onClaudeTermGui((e) => {
    if (e.type === 'switched') { talk.forget(); said = late = false; pending = null; clearTimeout(lateTimer); endCommand(); dropCard(); tell(); layout(); return; }
    if (e.type === 'usage') { usage.show(e); return; }
    if (e.type === 'start') { talk.forget(); clean = e.clean; said = late = whole = ready = false; commands = null; pending = null; endCommand(); dropCard(); usage.node.hidden = !clean; usage.show({ limits: usage.data.limits }); layout(); return; }
    for (const x of e.events) if (Object.hasOwn(tells, x.type)) tells[x.type](x);
    said = true;
    layout();
    if (e.first) log.scrollTop = log.scrollHeight;
  });

  const type = async (text) => { if (await api.claudeTermWrite(text)) await start.onclick(); }; // true: it was /forget, and starts anew
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = field.value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
    if (send.disabled || attached.busy() || !(text || attached.list().length)) return;
    // Enter would answer the question that is on its screen.
    if (menu()) { status.textContent = 'answer the question first.'; return; }
    send.disabled = true;
    const files = attached.take();
    try {
      const paths = files.list.length ? await api.claudeTermAttach(files.list) : [];
      field.value = '';
      const isCommand = text.startsWith('/') && !paths.length && !text.includes('\n');
      // A menu shows only as many choices as fit, so there is room for all while the terminal is not seen.
      if (isCommand && screen.hidden && claudeXterm.rows < 50) { claudeXterm.resize(100, 50); await pause(250); }
      if (isCommand) await type(text);
      else for (const part of [paths.map((p) => `@"${p}" `).join(''), text]) if (part) { await type(`\x1b[200~${part}\x1b[201~`); await pause(60); }
      await pause(150);
      if (menu()) { status.textContent = 'not sent, as Claude Code asks something. Your message waits in its field.'; return; }
      await type('\r');
      late = false;
      if (isCommand) follow(text);
      pending = el('div', `you cg-pending${isCommand ? ' cg-command' : ''}`, text);
      pending.append(files.row());
      talk.add(pending);
      log.scrollTop = log.scrollHeight;
      clearTimeout(lateTimer);
      layout();
      if (isCommand) { tell(); return; }
      lateTimer = setTimeout(() => { if (!works) { late = true; layout(); } }, 4000);
    } catch (err) { if (!field.value) field.value = text; files.back(); problem(err); } finally { send.disabled = false; }
  };
  CG.contexts['claude-code'] = { names, attached };
  field.onkeydown = (e) => { if (e.isComposing || names.key(e)) return; if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };
  layout();
})();
