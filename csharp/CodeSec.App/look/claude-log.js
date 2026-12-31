'use strict';
// What the chats of the C# version share: a conversation as cards, approvals, files named with @, and files attached to a message.
// Uses names from ui/app.js and ui/workbench.js.
const CG = (() => {
  const NAMES = {
    Read: 'Read', Delete: 'Delete', Permissions: 'More access', Edit: 'Edit', Write: 'Write', NotebookEdit: 'Edit', Bash: 'Run', PowerShell: 'Run', Grep: 'Search', Glob: 'Find files',
    WebFetch: 'Read page', WebSearch: 'Search web', Task: 'Subagent', Agent: 'Subagent', TodoWrite: 'Plan', AskUserQuestion: 'Question', mcp__codesec__scan_project: 'CodeSec scan',
  };
  const nameOf = (tool) => NAMES[tool] || tool.replace(/^mcp__/, '').replace(/__/g, ': ');
  const button = (className, text, onclick) => { const b = el('button', className, text); b.type = 'button'; b.onclick = onclick; return b; };

  const spacer = () => el('span', 'spacer');

  /**
   * How much is used: a line with meters, which opens. What it shows is in CodeSec.Core/Ai/Usage.cs.
   * nothing: what it says before anything is known. note: where the numbers come from.
   */
  function meter({ nothing, note }) {
    const node = el('details', 'cg-usage');
    const head = el('summary');
    const rows = el('dl');
    node.append(head, rows, el('p', 'cg-hint', note));
    let data = {};
    const money = (n) => `$${n.toFixed(2)}`;
    const count = (n) => (n < 1000 ? String(n) : n < 999500 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`);
    const percent = (n) => (n > 0 && n < 1 ? '<1%' : `${Math.floor(n)}%`); // never 100% before it is
    const LONG = { '5 h': '5-hour limit', week: 'Weekly limit', day: 'Daily limit', month: 'Monthly limit' };
    const over = (l) => l.resets && l.resets * 1000 <= Date.now();
    function resets(l) {
      if (!l.resets) return '';
      const at = new Date(l.resets * 1000);
      const left = Math.max(1, Math.round((at - Date.now()) / 60000));
      const when = at.toLocaleString([], left < 1440 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      return `, resets ${when} (in ${left < 60 ? `${left} min` : left < 1440 ? `${Math.floor(left / 60)} h ${left % 60} min` : `${Math.floor(left / 1440)} d ${Math.floor((left % 1440) / 60)} h`})`;
    }
    function gauge(label, value) {
      const g = el('span', `cg-gauge${value >= 95 ? ' cg-full-up' : value >= 80 ? ' cg-high' : ''}`);
      const bar = el('i');
      bar.style.setProperty('--used', `${value}%`);
      g.append(label, bar, el('b', '', percent(value)));
      return g;
    }
    function draw() {
      const { limits = [], context, tokens, costs, credits, own } = data;
      const parts = [];
      const lines = [];
      for (const l of limits) {
        if (!l.extra) { if (over(l)) { const g = el('span', 'cg-gauge', l.name); g.append(el('b', '', 'reset')); parts.push(g); } else parts.push(gauge(l.name, l.used)); }
        lines.push([LONG[l.name] || l.name, over(l) ? 'has reset since. The new value comes with the next answer.' : `${percent(l.used)} used${resets(l)}`]);
      }
      if (costs && costs.today !== undefined) { const g = el('span', 'cg-gauge', 'today'); g.append(el('b', '', money(costs.today))); parts.push(g); }
      if (costs && costs.conversation) lines.push(['This conversation', `about ${money(costs.conversation)}`]);
      if (costs && costs.today !== undefined) lines.push(['Today', `about ${money(costs.today)}`], ['Last 30 days', `about ${money(costs.month)}`]);
      if (credits) lines.push(['Credits', credits]);
      if (context) { parts.push(gauge('context', context.percent)); lines.push(['Context', `${percent(context.percent)} full${context.used && context.window ? `, ${count(context.used)} tokens in a window of ${count(context.window)}` : ''}`]); }
      if (tokens && (tokens.in || tokens.out)) lines.push(['Tokens, this conversation', `${count(tokens.in)} read, ${count(tokens.out)} written`]);
      if (own) lines.push(['Not shown', 'Claude Code has a status line of your own, and tells its use only there.']);
      head.replaceChildren(el('span', 'cg-usage-name', 'Usage'), ...(parts.length ? parts : [el('span', '', own ? 'in your own status line' : nothing)]));
      rows.replaceChildren(...lines.flatMap(([a, b]) => [el('dt', '', a), el('dd', '', b)]));
    }
    draw();
    setInterval(draw, 60000);
    node.addEventListener('toggle', draw);
    return { node, show(e) { data = e; draw(); }, get data() { return data; } };
  }

  /** A conversation in `log`, with the program named `who`. Its events are those of CodeSec.Core/Ai/ClaudeLive.cs. */
  function conversation(log, problem, who = 'Claude') {
    const cards = new Map(); // a tool call's id -> its card
    const edited = new Map(); // path -> [lines added, lines removed]
    const changed = el('details', 'cg-changed');
    changed.hidden = true;
    const changedHead = el('summary');
    const changedList = el('div');
    changed.append(changedHead, changedList);

    /** Changes the log, and keeps its end in view unless the user scrolled up. */
    function change(what) {
      const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      what();
      if (atEnd) log.scrollTop = log.scrollHeight;
    }
    const add = (node, where = log) => { const w = log.querySelector('.cg-welcome'); if (w) w.remove(); change(() => where.append(node)); };
    const text = (html) => { const out = el('div', 'cg-text'); out.innerHTML = html; return out; }; // escaped by Explain.Html
    function forget() { cards.clear(); edited.clear(); log.replaceChildren(); showChanged(); }

    function pathLink(path) {
      const b = button('cg-path', path, (e) => { e.preventDefault(); e.stopPropagation(); open(path); });
      b.title = 'Open in the editor';
      return b;
    }
    function open(path) {
      if (!wb()) showWindow('findings'); // the classic editor is a screen of its own
      Promise.resolve(openFile(path)).catch(problem);
    }

    function diff(lines) {
      const box = el('pre', 'cg-diff');
      box.tabIndex = 0;
      for (const line of lines) box.append(el('span', { '+': 'plus', '-': 'minus' }[line[0]] || '', `${line}\n`));
      return box;
    }
    const count = (lines) => [lines.filter((l) => l[0] === '+').length, lines.filter((l) => l[0] === '-').length];
    function counts([plus, minus]) {
      const n = el('span', 'cg-count');
      if (plus) n.append(el('span', 'plus', `+${plus}`));
      if (minus) n.append(el('span', 'minus', `−${minus}`));
      return n;
    }
    /** What a tool is about to do, all of it. */
    function what(e) {
      if (e.lines) {
        const box = el('div');
        if (e.everywhere) box.append(el('p', 'cg-hint', 'In every place where the old text occurs:'));
        box.append(diff(e.lines));
        return box;
      }
      const pre = el('pre', '', e.detail);
      pre.tabIndex = 0;
      return pre;
    }

    function tool(e) {
      const node = el('details', 'cg-tool');
      const head = el('summary');
      const sign = el('span', 'cg-mark');
      head.append(sign, el('strong', '', nameOf(e.tool)), e.path ? pathLink(e.path) : el('span', 'cg-what', e.what));
      if (e.lines) head.append(counts(count(e.lines)));
      const body = el('div', 'cg-body');
      const card = { node, sign, body, event: e, kids: null };
      // A scan has nothing to say before its result, and a question is asked below.
      if (e.tool !== 'AskUserQuestion' && (e.lines || (e.detail && e.detail !== '{}'))) body.append(what(e));
      node.append(head, body);
      node.open = !!e.lines;
      mark(card, 'runs', 'running');
      if (e.id) cards.set(e.id, card);
      const parent = cards.get(e.parent);
      if (parent && !parent.kids) { parent.kids = el('div', 'cg-kids'); parent.body.append(parent.kids); }
      add(node, parent ? parent.kids : log);
      return card;
    }
    function mark(card, kind, label) { card.sign.className = `cg-mark ${kind}`; card.sign.title = label; card.sign.setAttribute('role', 'img'); card.sign.setAttribute('aria-label', label); }

    function done(e) {
      const card = cards.get(e.id);
      if (!card) return;
      mark(card, e.error ? 'failed' : 'done', e.error ? 'failed' : 'done');
      change(() => {
        // The diff, or the answer, says it all already, unless it failed.
        if (e.output && (e.error || !(card.event.lines || card.event.tool === 'AskUserQuestion'))) { const out = el('pre', e.error ? 'cg-out cg-error' : 'cg-out', e.output); out.tabIndex = 0; card.body.append(out); }
        if (e.error) card.node.open = true;
      });
      if (e.error || !card.event.path || !/^(Edit|Write|Delete|NotebookEdit)$/.test(card.event.tool)) return;
      const [plus, minus] = card.event.lines ? count(card.event.lines) : [0, 0];
      const before = edited.get(card.event.path) || [0, 0];
      edited.set(card.event.path, [before[0] + plus, before[1] + minus]);
      showChanged();
    }
    function showChanged() {
      changed.hidden = !edited.size;
      changedHead.textContent = `${edited.size} ${edited.size === 1 ? 'file' : 'files'} edited by ${who}`;
      changedList.replaceChildren(...[...edited].map(([path, n]) => { const row = el('div'); row.append(pathLink(path), counts(n)); return row; }));
    }
    return { add, change, text, tool, done, mark, cards, changed, forget };
  }

  /* ---------------- approvals and questions ---------------- */
  /** answer: tells the program what the user chose. changed: after one came or went. */
  function approvals({ talk, log, who, answer: send, changed }) {
    const { cards } = talk;
    const asks = new Map(); // an approval's id -> { box, note, card }
    function open(e) {
      // Usually about a call that is on screen already; its card then shows what it would do.
      const card = cards.get(e.call) || talk.tool({ ...e, id: e.call, lines: e.lines || null, detail: e.detail || '', what: e.what || '', tool: e.tool });
      const box = el('div', 'cg-ask');
      const entry = { box, card, note: 'stopped' };
      const answer = (decision, note, answers) => { entry.note = note; send(e.id, { decision, answers }); };
      const row = el('div', 'cg-buttons');
      entry.row = row;
      if (e.questions) {
        const parts = e.questions.map((q, i) => {
          const group = el('fieldset');
          group.append(el('legend', '', q.question));
          const boxes = q.options.map((o) => {
            const label = el('label');
            const tick = el('input'); tick.type = q.multiSelect ? 'checkbox' : 'radio'; tick.name = `cg-q-${e.id}-${i}`; tick.value = o.label;
            const words = el('span', '', o.label);
            if (o.description) words.append(el('small', '', o.description));
            label.append(tick, words);
            group.append(label);
            return tick;
          });
          const other = el('input'); other.type = 'text'; other.placeholder = 'or type your own answer'; other.setAttribute('aria-label', `Your own answer: ${q.question}`);
          group.append(other);
          box.append(group);
          return { q, boxes, other };
        });
        row.append(button('cg-main', 'Answer', () => {
          const answers = {};
          for (const { q, boxes, other } of parts) {
            const value = other.value.trim() || boxes.filter((b) => b.checked).map((b) => b.value).join(', ');
            if (!value) { other.focus(); return; }
            answers[q.question] = value;
          }
          answer('allow', Object.values(answers).join(' · '), answers);
        }), button('', 'Skip', () => answer('deny', 'skipped')));
      } else {
        box.append(el('p', '', `${who} wants to ${e.files > 1 ? `change these ${e.files} files` : { Permissions: 'have more access', Delete: 'delete this file', Edit: 'change this file', Write: 'write this file', NotebookEdit: 'change this notebook', Bash: 'run this command', PowerShell: 'run this command' }[e.tool] || `use ${nameOf(e.tool)}`}${e.reason ? `: ${e.reason}` : ''}`));
        if (e.show && !card.body.textContent.includes(e.detail)) { const pre = el('pre', '', e.detail); pre.tabIndex = 0; box.append(pre); } // not quite what the card says
        row.append(button('cg-main', 'Allow once', () => answer('allow', 'allowed')));
        if (e.canRemember) row.append(button('', 'Allow similar in this conversation', () => answer('session', 'allowed for this conversation')));
        row.append(button('', 'Deny', () => answer('deny', 'denied')));
      }
      box.append(row);
      asks.set(e.id, entry);
      card.body.append(box);
      card.node.classList.add('cg-wants');
      for (let n = card.node; n && n !== log; n = n.parentElement) if (n.tagName === 'DETAILS') n.open = true;
      box.scrollIntoView({ block: 'nearest' });
      changed();
    }
    function closed({ id }) {
      const entry = asks.get(id);
      if (!entry) return;
      asks.delete(id);
      entry.row.replaceChildren(el('span', 'cg-hint', entry.note));
      entry.box.querySelectorAll('input').forEach((i) => { i.disabled = true; if (i.type === 'text') i.hidden = true; }); // the answer is in the note
      entry.card.node.classList.remove('cg-wants');
      changed();
    }
    return { open, closed, waiting: () => asks.size > 0, clear: () => asks.clear() };
  }

  /* ---------------- naming files with @ ---------------- */
  /**
   * The list above a field: files after @ (unless files is false), and commands after a / that the message starts with.
   * commands: () => a promise of [{ name, about, hint, aliases, insert, text, run }]. insert: what is written in place of /name.
   * own: those that are known at once. text: what is sent in its place. run(words): what is done in place of sending. Those with neither are sent as they are.
   */
  function mentions(field, problem, { commands = null, own = [], files: withFiles = true } = {}) {
    const files = el('div', 'cg-files');
    files.id = `${field.id.replace(/-text$/, '')}-files`;
    files.setAttribute('role', 'listbox');
    files.hidden = true;
    field.setAttribute('aria-controls', files.id);
    let known = [];  // the project's files
    let shown = [];  // what each row does
    let asking = 0;
    let chosen = 0;
    const mention = (path) => (/\s/.test(path) ? `@"${path}" ` : `@${path} `);
    function insert(words, from = field.selectionStart) {
      const gap = from > 0 && !/\s/.test(field.value[from - 1]) ? ' ' : '';
      field.setRangeText(gap + words, from, field.selectionEnd, 'end');
      field.focus();
    }
    const typed = () => /(?:^|\s)@([^\s@"]*)$/.exec(field.value.slice(0, field.selectionStart));
    function closeFiles() { asking++; files.hidden = true; field.removeAttribute('aria-activedescendant'); }
    function pick(path) { const m = typed(); if (m) insert(mention(path), field.selectionStart - m[1].length - 1); closeFiles(); }
    const slash = () => (commands ? /^\/([^\s/]*)$/.exec(field.value.slice(0, field.selectionStart)) : null);
    const named = (c, name) => c.name.toLowerCase() === name || (c.aliases || []).includes(name);
    function pickCommand(c) { field.setRangeText(`${c.insert || `/${c.name}`} `, 0, field.selectionStart, 'end'); field.focus(); closeFiles(); }
    function fill(rows) {
      shown = rows.map((r) => r.pick);
      files.replaceChildren(...rows.map((r, i) => {
        const row = el('div');
        row.append(...r.parts);
        row.id = `${files.id}-${i}`;
        row.setAttribute('role', 'option');
        row.onmousedown = (e) => { e.preventDefault(); r.pick(); };
        return row;
      }));
      files.hidden = !rows.length;
      if (rows.length) choose(0);
    }
    async function showCommands(q) {
      const mine = ++asking;
      const all = await commands();
      if (mine !== asking) return;
      const rank = (c) => { const n = c.name.toLowerCase(); return named(c, q) ? 0 : n.startsWith(q) ? 1 : (c.aliases || []).some((a) => a.startsWith(q)) ? 2 : n.includes(q) ? 3 : 4; };
      const found = all.filter((c) => rank(c) < 4).sort((a, b) => rank(a) - rank(b)).slice(0, 80);
      files.classList.add('cg-commands');
      fill(found.map((c) => ({ pick: () => pickCommand(c), parts: [el('strong', '', c.insert || `/${c.name}`), ...(c.hint ? [el('span', '', c.hint)] : []), el('small', '', c.about || '')] })));
    }
    function choose(i) {
      const rows = [...files.children];
      chosen = (i + rows.length) % rows.length;
      rows.forEach((r, n) => r.setAttribute('aria-selected', n === chosen));
      rows[chosen].scrollIntoView({ block: 'nearest' });
      field.setAttribute('aria-activedescendant', rows[chosen].id);
    }
    async function showFiles() {
      const s = slash();
      if (s) { await showCommands(s[1].toLowerCase()); return; }
      const m = withFiles && typed();
      if (!m) { closeFiles(); return; }
      if (files.classList.contains('cg-commands')) { files.hidden = true; files.classList.remove('cg-commands'); }
      const mine = ++asking;
      if (files.hidden) {
        const all = [];
        const walk = (n) => { if (n.type === 'file') all.push(n.path); else for (const c of n.children || []) walk(c); };
        const tree = await api.fileTree();
        if (mine !== asking) return;
        if (tree) walk(tree);
        known = all;
      }
      const q = m[1].toLowerCase();
      const rank = (p) => { const l = p.toLowerCase(); return basename(l).startsWith(q) ? 0 : basename(l).includes(q) ? 1 : 2; };
      const found = known.filter((p) => p.toLowerCase().includes(q)).sort((a, b) => rank(a) - rank(b) || a.length - b.length).slice(0, 30);
      fill(found.map((p) => ({ pick: () => pick(p), parts: [p] })));
    }
    field.addEventListener('input', () => showFiles().catch(closeFiles));
    field.addEventListener('blur', closeFiles);
    /** Whether the list took the key. */
    function key(e) {
      if (files.hidden) return false;
      const s = slash();
      // A command that is there in full is sent, and not completed once more.
      if (s && e.key === 'Enter' && s[1] && files.children[chosen].firstChild.textContent === `/${s[1]}`) { closeFiles(); return false; }
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) choose(chosen + step);
      else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') shown[chosen]();
      else if (e.key === 'Escape') closeFiles();
      else return false;
      e.preventDefault();
      return true;
    }
    if (commands) {
      let all = own;
      const ask = commands;
      commands = async () => { all = await ask(); return all; };
      // Before the form's own handler, which sends. The field is put into its form after this.
      queueMicrotask(() => field.closest('form').addEventListener('submit', (e) => {
        const m = /^\/([^\s/]+)(?:\s+([^]*))?$/.exec(field.value.trim());
        const c = m && all.find((x) => named(x, m[1].toLowerCase()));
        if (!c) return;
        const words = (m[2] || '').trim();
        if (c.text) { field.value = `${c.text}${words ? ` ${words}` : ''}`; return; }
        if (!c.run) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        closeFiles();
        const said = field.value;
        field.value = '';
        Promise.resolve().then(() => c.run(words)).catch((err) => { if (!field.value) field.value = said; problem(err); });
      }, true));
      field.addEventListener('focus', () => { commands().catch(() => {}); }); // so that the list is there at the first /
    }
    const thisFile = button('cg-quiet', '@ this file', () => { if (activeRel) insert(mention(activeRel)); else problem(new Error('open a file first.')); });
    thisFile.title = 'Name the file that is open in the editor';
    return { list: files, button: thisFile, key, close: closeFiles, add: (path) => insert(mention(path)) };
  }

  /** Chooses in a list of models what the words after /model name; without any, goes to the list. */
  function useModel(select, words) {
    if (select.disabled) throw new Error('wait until the answer is there.');
    if (!words) { select.focus(); try { select.showPicker(); } catch { /* it is only looked at */ } return null; }
    const q = words.toLowerCase();
    const options = [...select.options];
    const o = options.find((x) => x.value.toLowerCase() === q || x.text.toLowerCase() === q) || options.find((x) => x.value.toLowerCase().includes(q) || x.text.toLowerCase().includes(q));
    if (!o) throw new Error(`there is no model "${words}". There are: ${options.map((x) => x.text).join(', ')}.`);
    select.value = o.value;
    select.onchange?.();
    return o.text;
  }
  /** How much an assistant may do by itself. */
  const MODES = [['ask', 'ask first'], ['auto', 'auto'], ['read', 'read only']];
  /** Remembers what was chosen in a list of modes. */
  function keepMode(select, id) {
    try { const last = localStorage.getItem(`mode-${id}`); if ([...select.options].some((o) => o.value === last)) select.value = last; } catch { /* the first */ }
    select.addEventListener('change', () => { try { localStorage.setItem(`mode-${id}`, select.value); } catch { /* not remembered */ } });
  }
  /** What every chat can be asked to do with the open file or the project. */
  const ASKS = [
    { name: 'explain', about: 'Explain what the code does', text: 'Explain what this code does, step by step.' },
    { name: 'review', about: 'Look for bugs and security problems', text: 'Review this code for bugs and security problems. Say how each can go wrong and how to fix it.' },
    { name: 'fix', about: 'Fix what is wrong', hint: '[what]', text: 'Find what is wrong in this code and fix it.' },
    { name: 'tests', about: 'Write tests', text: 'Write tests for this code, with the edge cases.' },
    { name: 'docs', about: 'Write comments and documentation', text: 'Document this code: what each part is for, briefly.' },
  ];

  /* ---------------- files attached to a message ---------------- */
  const MOST = 10;
  const MOST_BYTES = 20e6; // as in CodeSec.Core/Ai/Attachment.cs
  const size = (n) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} kB` : `${(n / 1e6).toFixed(1)} MB`);
  const read = (blob) => new Promise((yes, no) => { const r = new FileReader(); r.onload = () => yes(r.result.slice(r.result.indexOf(',') + 1)); r.onerror = () => no(r.error); r.readAsDataURL(blob); });
  /** Large pictures are made smaller: models see no more of them, and Anthropic refuses them. */
  async function fitting(file) {
    if (!/^image\/(png|jpeg|webp|bmp)$/.test(file.type) || (file.size < 3.5e6 && file.type !== 'image/bmp')) return file;
    const picture = await createImageBitmap(file);
    const by = Math.min(1, 2000 / Math.max(picture.width, picture.height));
    const canvas = el('canvas');
    canvas.width = Math.round(picture.width * by); canvas.height = Math.round(picture.height * by);
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height); // JPEG has nothing see-through
    c.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return new Promise((r) => { canvas.toBlob(r, 'image/jpeg', .9); });
  }
  function chip(f, remove) {
    const c = el('span', 'cg-chip');
    if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { const i = el('img'); i.alt = ''; i.src = `data:${f.type};base64,${f.data}`; c.append(i); }
    c.append(el('span', '', f.name), el('small', '', size(f.size)));
    if (remove) { const x = button('', '✕', remove); x.setAttribute('aria-label', `Remove ${f.name}`); c.append(x); }
    return c;
  }
  /** Files for the message in `field`: chosen with the button, pasted into it, or dropped on `area`. */
  function attachments({ area, field, problem, pasteOn = field }) {
    let files = [];
    let reading = 0;
    const chips = el('div', 'cg-chips');
    const show = () => { chips.replaceChildren(...files.map((f) => chip(f, () => { files = files.filter((x) => x !== f); show(); field.focus(); }))); };
    async function put(list) {
      reading++;
      try {
        for (const file of list) {
          if (files.length >= MOST) throw new Error(`attach at most ${MOST} files to a message.`);
          if (file.size > MOST_BYTES && !file.type.startsWith('image/')) throw new Error(`${file.name} is too large to attach.`);
          const blob = await fitting(file).catch(() => file);
          if (files.reduce((n, f) => n + f.size, blob.size) > MOST_BYTES) throw new Error('the attached files are larger than 20 MB together.');
          files.push({ name: file.name || 'pasted', type: blob.type, size: blob.size, data: await read(blob) });
          show();
        }
        field.focus();
      } catch (err) { problem(err); }
      reading--;
    }
    const choose = el('input');
    choose.type = 'file'; choose.multiple = true; choose.hidden = true;
    choose.onchange = () => { put([...choose.files]); choose.value = ''; };
    const attach = button('cg-quiet cg-attach', '＋', (e) => { if (e.target !== choose) choose.click(); });
    attach.title = 'Attach files. You can also paste or drop them here';
    attach.setAttribute('aria-label', 'Attach files');
    attach.append(choose);
    pasteOn.addEventListener('paste', (e) => {
      const list = [...e.clipboardData.files];
      if (!list.length || e.clipboardData.getData('text/plain')) return; // Word and Excel add a picture of the text
      e.preventDefault();
      e.stopImmediatePropagation();
      put(list);
    }, true);
    // Elsewhere in the window, a dropped folder is opened as the project.
    const has = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    area.addEventListener('dragover', (e) => { if (has(e)) { e.preventDefault(); area.classList.add('cg-drop'); } });
    area.addEventListener('dragleave', (e) => { if (!area.contains(e.relatedTarget)) area.classList.remove('cg-drop'); });
    area.addEventListener('drop', (e) => {
      area.classList.remove('cg-drop');
      if (!has(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const folder = [...e.dataTransfer.items].some((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()?.isDirectory);
      if (folder) problem(new Error('folders cannot be attached. Open it as the project instead.')); else put([...e.dataTransfer.files]);
    });
    return {
      button: attach, chips, put, addText(name, words) { return put([new File([words], name, { type: 'text/plain' })]); },
      busy: () => reading > 0,
      list: () => files,
      /** Takes them for a message that is sent. back: it was not, after all. */
      take() {
        const mine = files;
        files = []; show();
        return { list: mine.map(({ name, data }) => ({ name, data })), row() { const r = el('div', 'cg-chips'); r.append(...mine.map((f) => chip(f))); return r; }, back() { files = [...mine, ...files]; show(); } };
      },
    };
  }
  /** The chats that "Include in Context" can add to: { names } where files are named, { attached } for what is sent along. */
  const contexts = {};
  return { nameOf, button, spacer, meter, useModel, ASKS, MODES, keepMode, conversation, approvals, mentions, attachments, contexts };
})();
