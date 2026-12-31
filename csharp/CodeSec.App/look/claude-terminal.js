'use strict';
// Claude Code in the C# version's chat screen. It is the program as Anthropic ships it, in the terminal of ui/app.js, with its
// own sign-in and approvals. Around it: what was said, as cards, from the record it keeps (CodeSec.Core/Ai/ClaudeTranscript.cs),
// and a field to write in. What it asks is a card too, with all that its screen says about it; a button there moves its pointer
// and presses Enter. The terminal is seen while it starts and has a question, while a screen of its own is open, such as that of
// /config, or as long as the user wants it. Each time, what is on the screen now decides, so it goes away again by itself.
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
  const swap = button('', 'show terminal', () => {
    const seen = !screen.hidden;
    if (seen && own && !whole) { hushed = true; api.claudeTermWrite('\x1b').catch(problem); } // closes that screen
    whole = !seen; once = false;
    asks(); layout();
    if (whole && claudeXterm) claudeXterm.focus();
  });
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
  const modes = el('select', 'cg-quiet');
  modes.id = 'claude-term-mode';
  modes.title = 'How much Claude Code does without asking. Auto: it works by itself, and only asks about what looks dangerous';
  modes.setAttribute('aria-label', 'What Claude Code may do without asking');
  modes.append(new Option('ask first', ''), new Option('edits by itself', 'acceptEdits'), new Option('auto', 'auto'));
  const modeNow = () => { const { codeMode = '', auto } = (settings && settings.claude) || {}; return codeMode === 'auto' && !auto ? '' : codeMode; };
  modes.onchange = async () => {
    try {
      const before = modeNow();
      const now = await api.claudeTermMode(modes.value);
      settings = await api.settingsGet();
      modes.value = modeNow();
      if (now === before || !running()) return;
      if (works || options || pending) { status.textContent = 'this counts from the next start of Claude Code.'; return; }
      await stop.onclick();
      await start.onclick(); // goes on with the conversation
    } catch (err) { modes.value = modeNow(); problem(err); }
  };
  tools.append(attached.button, names.button, shortcut('/model'), shortcut('/compact'), el('span', 'spacer'), modes, interrupt, send);
  form.append(names.list, attached.chips, field, tools);
  view.append(usage.node, log, talk.changed, screen, state, form);

  /* ---------------- what is shown ---------------- */
  let whole = false;   // the user wants to see the terminal
  let clean = true;    // whether there is a record to follow: not for projects on a server
  let said = false;    // whether anything is in the conversation
  let once = false;    // it is only wanted for the question that is open now
  let own = false;     // it shows a screen of its own: neither its field nor a question
  let hushed = false;  // the user closed that
  let began = 0;       // when it was started
  // (ready is above, as the commands need it.) Whether it got as far as its field to write in; before, it may ask to sign in
  let options = null;  // the menu on its screen
  let works = false;
  let pending = null;  // the message that is on its way
  let lateTimer = null;
  const running = () => start.hidden;
  const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

  function layout() {
    const on = running();
    const starting = on && clean && !ready && !options && Date.now() - began < 6000;
    const full = on && !starting && (whole || !clean || !ready);
    const open = full || (on && own && !hushed);
    screen.hidden = !open;
    // A question shows only as much as fits, so there is room for it while the terminal is not seen.
    if (on && !open && ready && claudeXterm && claudeXterm.rows < 50) claudeXterm.resize(100, 50);
    screen.classList.toggle('cg-full', full);
    log.hidden = full;
    swap.hidden = !on || !clean || !ready;
    swap.textContent = open ? 'show conversation' : 'show terminal';
    swap.setAttribute('aria-pressed', open);
    if (starting && !log.children.length) log.append(el('p', 'cg-hint cg-starting', 'Starting Claude Code…'));
    else if (!starting) log.querySelector('.cg-starting')?.remove();
    if (document.activeElement !== modes) modes.value = modeNow();
    form.hidden = !on || starting;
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
    // All of it, for a permission. A rule may also be in the middle of a question; then what is above that belongs to it.
    let from0 = top;
    if (all.slice(top + 1, first).filter(Boolean).length < 2) from0 = Math.max(-1, all.slice(0, Math.max(0, top)).findLastIndex((l) => RULE.test(l)));
    const raw = all.slice((from0 < 0 ? top : from0) + 1, first).join('\n').replace(/^\n+|\s+$/g, '');
    const said = all.slice(top + 1, first).filter((l) => !scrolls(l)).join('\n').split(/\n\s*\n/).map((p) => p.split('\n').map((l) => l.trim()).filter(Boolean)).filter((p) => p.length);
    const title = top >= 0 && said.length ? said[0].shift() : '';
    return { options, at, more, title, text: said.map((p) => p.join(' ')).filter(Boolean), raw, cut: top < 0 };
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
      reveal();
    } catch (err) { problem(err); } finally { picking = false; }
  }

  /** Shows the terminal until its question is answered. */
  function reveal() { if (!whole) once = true; whole = true; asks(); layout(); }

  /* What it asks is a card: the menu of a command, or a permission. */
  let command = null;  // { text, since } while its answer is not there
  let card = null;     // the question, in the conversation
  function dropCard() { if (card) { card.remove(); card = null; } }
  /** Puts the question that is open where the user can answer it: in a card, or below the terminal while that is seen. */
  function asks() {
    dropCard();
    choices.replaceChildren();
    if (!options) return;
    const mine = options;
    if (!clean || !ready || whole) { choices.append(...mine.options.map((o, i) => button(i === mine.at ? 'cg-main' : '', o.label, () => pick(mine, i)))); return; }
    card = el('div', 'cg-tool cg-wants cg-menu');
    const box = el('div', 'cg-ask');
    const row = el('div', 'cg-buttons');
    if (command) box.append(el('strong', '', mine.title), ...mine.text.map((t) => el('p', 'cg-hint', t)));
    else box.append(el('strong', '', 'Claude Code asks'), el('pre', 'cg-screen-text', mine.raw));
    // Nothing is allowed here that cannot be read here.
    if (mine.cut && !command) { box.append(el('p', 'cg-hint', 'There is more of it than fits here. Read it in the terminal, and answer there.')); row.append(button('cg-main', 'answer in the terminal', reveal)); } else {
      const list = el('div', 'cg-options');
      mine.options.forEach((o, i) => {
        const b = button(o.now ? 'cg-now' : '', '', () => pick(mine, i));
        b.append(el('strong', '', o.label));
        if (o.now) b.append(el('span', 'cg-tick', '✓ now'));
        if (o.about) b.append(el('small', '', o.about));
        list.append(b);
      });
      box.append(list);
      if (mine.more) row.append(button('', 'more in the terminal', reveal));
    }
    row.prepend(button('', 'cancel', () => api.claudeTermWrite('\x1b').catch(problem)));
    box.append(row);
    card.append(box);
    talk.add(card);
    log.scrollTop = log.scrollHeight;
  }
  function endCommand() { command = null; clearInterval(commandTimer); }
  let commandTimer = null;
  /** The last message got there, though the record does not say so. */
  function arrived() { if (!pending) return false; pending.classList.remove('cg-pending'); pending = null; return true; }
  function follow(text) {
    endCommand();
    command = { text, since: Date.now() };
    commandTimer = setInterval(() => {
      if (!command) return;
      if (works || options) { command.since = Date.now(); return; }
      if (!hasField(rows()) || Date.now() - command.since < 6000) return;
      // It is done, and wrote nothing down.
      endCommand();
      if (arrived()) talk.add(el('p', 'cg-output', 'Done. What it said, if anything, is in the terminal.'));
      tell();
    }, 300);
  }

  function tell() {
    status.textContent = options ? (card && command ? 'choose one' : 'Claude Code asks you something') : own && !hushed ? 'press Esc to close this screen'
      : command?.text.startsWith('/compact') ? 'compacting the conversation…' : works ? 'working…' : '';
  }
  let gone = 0; // since when the menu cannot be seen
  let away = 0; // since when neither its field nor a menu can be seen
  function look() {
    if (!claudeXterm || !running()) return;
    const lines = rows();
    let now = menu(lines);
    const atField = !now && hasField(lines);
    if (!ready && atField) { ready = true; const there = screen.contains(document.activeElement); layout(); if (there) field.focus(); }
    if (once && atField) { whole = once = false; layout(); }
    // The buttons make the terminal smaller, and it is drawn anew then: a menu that is away for a moment is still there.
    if (now || !options) gone = 0;
    else {
      gone ||= Date.now();
      if (Date.now() - gone < 400) { now = options; clearTimeout(looking); looking = setTimeout(look, 120); }
    }
    const busy = lines.some((l) => /esc to interrupt/i.test(l));
    if (!ready || now || busy || atField) away = 0; else away ||= Date.now();
    const alone = away > 0 && Date.now() - away > 1200; // not while it is only drawn anew
    if (!alone) hushed = false;
    const differs = (a, b) => !same(a, b) || (!!a && (a.title !== b.title || a.raw !== b.raw || a.cut !== b.cut));
    const fresh = differs(now, options);
    if (!fresh && busy === works && alone === own) return;
    options = now;
    works = busy;
    own = alone;
    if (own && command) { endCommand(); arrived(); } // that screen is its answer
    if (fresh) asks();
    tell();
    layout();
  }
  let hooked = null;
  let looking = null;
  let drawn = 0;       // how often its screen changed
  function hook() {
    if (!claudeXterm || hooked === claudeXterm) return;
    hooked = claudeXterm;
    // Not while it is in the middle of drawing.
    claudeXterm.onWriteParsed(() => { drawn += 1; clearTimeout(looking); looking = setTimeout(look, 80); });
  }

  /* ---------------- starting and stopping ---------------- */
  let watching = null;
  const begin = start.onclick;
  start.onclick = async () => {
    if (view.hidden) showWindow('claude-code'); // from the command palette
    began = Date.now();
    clearInterval(watching);
    watching = setInterval(() => { if (!running()) return; if (!ready && Date.now() - began < 7000) layout(); look(); }, 400); // it may also stay as it is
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
  claudeTermStopped = (text) => { stopped(text); clearInterval(watching); options = null; works = own = hushed = ready = whole = once = false; away = gone = 0; endCommand(); dropCard(); choices.replaceChildren(); clearTimeout(lateTimer); layout(); }; // eslint-disable-line no-global-assign

  /* ---------------- the conversation ---------------- */
  const name = (text) => text.replace(/@"[^"]*\/attachments\/[0-9a-f]{12}\/\d+-([^"]+)"/g, '📎 $1');
  const tells = {
    you(e) { if (pending) { pending.remove(); pending = null; } clearTimeout(lateTimer); talk.add(el('div', 'you', name(e.text))); },
    command(e) { if (pending) { pending.remove(); pending = null; } endCommand(); if (card) { dropCard(); options = null; } tell(); talk.add(el('div', 'you cg-command', e.text)); },
    output(e) { endCommand(); tell(); talk.add(el('p', 'cg-output', e.text)); },
    text(e) { talk.add(talk.text(e.html)); },
    tool(e) { talk.tool(e); },
    'tool-done'(e) { talk.done(e); },
  };
  api.onClaudeTermGui((e) => {
    if (e.type === 'switched') { talk.forget(); said = false; pending = null; clearTimeout(lateTimer); endCommand(); dropCard(); tell(); layout(); return; }
    if (e.type === 'usage') { usage.show(e); return; }
    if (e.type === 'start') { talk.forget(); clean = e.clean; said = own = hushed = whole = once = ready = false; commands = null; pending = null; endCommand(); dropCard(); usage.node.hidden = !clean; usage.show({ limits: usage.data.limits }); layout(); return; }
    for (const x of e.events) if (Object.hasOwn(tells, x.type)) tells[x.type](x);
    said = true;
    if (card) talk.add(card); // a question stays below what it is about
    layout();
    if (e.first) log.scrollTop = log.scrollHeight;
  });

  const type = async (text) => { if (await api.claudeTermWrite(text)) await start.onclick(); }; // true: it was /forget, and starts anew
  // Until it shows what was typed: what a busy Claude Code finds waiting it takes as one piece, and an Enter in it sends nothing.
  const typeSeen = async (text) => { const before = drawn; await type(text); for (const end = Date.now() + 5000; drawn === before && Date.now() < end;) await pause(30); };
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
      if (isCommand) await typeSeen(text);
      else for (const part of [paths.map((p) => `@"${p}" `).join(''), text]) if (part) { await typeSeen(`\x1b[200~${part}\x1b[201~`); await pause(60); }
      await pause(150);
      if (menu()) { status.textContent = 'not sent, as Claude Code asks something. Your message waits in its field.'; return; }
      await type('\r');
      if (isCommand) follow(text);
      arrived();
      pending = el('div', `you cg-pending${isCommand ? ' cg-command' : ''}`, text);
      pending.append(files.row());
      talk.add(pending);
      log.scrollTop = log.scrollHeight;
      clearTimeout(lateTimer);
      layout();
      if (isCommand) { tell(); return; }
      lateTimer = setTimeout(() => { if (pending && !works && !options) status.textContent = 'no answer yet. "show terminal" shows what Claude Code says.'; }, 8000);
    } catch (err) { if (!field.value) field.value = text; files.back(); problem(err); } finally { send.disabled = false; }
  };
  CG.contexts['claude-code'] = { names, attached };
  field.onkeydown = (e) => { if (e.isComposing || names.key(e)) return; if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };
  layout();
})();
