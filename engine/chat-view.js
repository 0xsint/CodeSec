'use strict';

/**
 * The security chat's webview: its HTML, the data it shows and the Markdown
 * renderer for replies. Pure and dependency-free so it can be tested without
 * VS Code. Everything from a file or a model is escaped or set as textContent.
 */

const ORDER = ['critical', 'high', 'medium', 'low'];

/** What the findings panel shows: counts per severity and the findings, worst first. */
function panelData(fileName, language, findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  const items = [...findings]
    .sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || a.line - b.line)
    .map((f) => ({
      ruleId: f.ruleId, title: f.title, severity: f.severity, cwe: f.cwe,
      line: f.line + 1, snippet: f.snippet || '', why: f.why || '',
    }));
  return { fileName, language, counts, items };
}

/**
 * Markdown to HTML for model replies. Runs in the webview (its source is copied
 * there), so it must not use anything outside its own body.
 */
function renderMarkdown(source) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const inline = (s) => s.split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2) return `<code>${esc(part.slice(1, -1))}</code>`;
    return esc(part)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/\b([Ll]ines? )(\d+)\b/g, '$1<a class="ln" data-line="$2">$2</a>')
      .replace(/\b(critical|high|medium|low)( severity)\b/gi, (m, level, rest) => `<span class="sev ${level.toLowerCase()}">${level}</span>${rest}`);
  }).join('');
  const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

  const lines = String(source).replace(/\r/g, '').split('\n');
  const out = [];
  const startsBlock = (i) => /^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
    || (lines[i].includes('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || ''));
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = /^\s*```\s*([\w+#.-]*)/.exec(line))) {
      const body = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<div class="code"><div class="code-head"><span>${esc(m[1] || 'code')}</span><button class="copy">Copy</button></div><pre>${esc(body.join('\n'))}</pre></div>`);
    } else if ((m = /^\s*(#{1,6})\s+(.*)$/.exec(line))) {
      const level = Math.min(m[1].length + 1, 4);
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
      i++;
    } else if (line.includes('|') && /^\s*\|?\s*:?-{2,}[-:|\s]*$/.test(lines[i + 1] || '')) {
      const head = cells(line).map((c) => `<th>${inline(c)}</th>`).join('');
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
        rows.push(`<tr>${cells(lines[i]).map((c) => `<td>${/^(critical|high|medium|low)$/i.test(c) ? `<span class="sev ${c.toLowerCase()}">${c}</span>` : inline(c)}</td>`).join('')}</tr>`);
      }
      out.push(`<div class="table"><table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`);
    } else if ((m = /^\s*([-*+]|\d+[.)])\s+/.exec(line))) {
      const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
      const marker = tag === 'ol' ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
      const start = tag === 'ol' ? ` start="${parseInt(m[1], 10)}"` : '';
      const items = [];
      for (; i < lines.length && marker.test(lines[i]); i++) items.push(`<li>${inline(lines[i].replace(marker, ''))}</li>`);
      out.push(`<${tag}${start}>${items.join('')}</${tag}>`);
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(inline(lines[i].replace(/^\s*>\s?/, '')));
      out.push(`<blockquote>${quote.join('<br>')}</blockquote>`);
    } else if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      out.push('<hr>');
      i++;
    } else if (!line.trim()) {
      i++;
    } else {
      const para = [inline(line)];
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(i); i++) para.push(inline(lines[i]));
      out.push(`<p>${para.join('<br>')}</p>`);
    }
  }
  return out.join('');
}

const STYLE = `
:root { --critical:#d03b3b; --high:#ec835a; --medium:#fab219; --low:#3987e5;
  --line: var(--vscode-panel-border, rgba(127,127,127,.25));
  --card: var(--vscode-editorWidget-background, rgba(127,127,127,.08));
  --muted: var(--vscode-descriptionForeground, #888);
  --mono: var(--vscode-editor-font-family, monospace); }
* { box-sizing: border-box; }
body { margin:0; padding:0; height:100vh; display:flex; flex-direction:column; font-family:var(--vscode-font-family); font-size:var(--vscode-font-size,13px); color:var(--vscode-foreground); background:var(--vscode-editor-background); }
button { font:inherit; cursor:pointer; color:inherit; background:none; border:1px solid var(--line); border-radius:6px; padding:4px 10px; }
button:hover { background:var(--vscode-toolbar-hoverBackground, rgba(127,127,127,.15)); }
button:focus-visible, textarea:focus-visible, summary:focus-visible { outline:1px solid var(--vscode-focusBorder); outline-offset:1px; }
.column { width:100%; max-width:820px; margin:0 auto; padding:0 16px; }
header { border-bottom:1px solid var(--line); }
header .column { display:flex; align-items:center; gap:10px; padding-top:10px; padding-bottom:10px; }
header h1 { font-size:14px; margin:0; font-weight:600; }
.badge { color:var(--muted); font-size:11px; border:1px solid var(--line); border-radius:20px; padding:2px 9px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
#new { margin-left:auto; }
#scroll { flex:1; overflow-y:auto; }
#panel { margin-top:12px; background:var(--card); border:1px solid var(--line); border-radius:10px; }
#panel > summary { list-style:none; cursor:pointer; padding:10px 12px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
#file { font-weight:600; font-family:var(--mono); }
#total { color:var(--muted); margin-left:auto; }
#tiles { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; padding:0 12px; }
.tile { border:1px solid var(--line); border-radius:8px; padding:6px 10px; background:var(--vscode-editor-background); }
.tile b { display:block; font-size:20px; font-weight:600; line-height:1.2; }
.tile.zero b { color:var(--muted); }
.tile span, .sev { display:inline-flex; align-items:center; gap:5px; }
.tile span { color:var(--muted); font-size:11px; text-transform:capitalize; }
.tile span::before, .sev::before { content:''; width:7px; height:7px; border-radius:50%; background:var(--c); flex:none; }
.critical { --c:var(--critical); } .high { --c:var(--high); } .medium { --c:var(--medium); } .low { --c:var(--low); }
.sev { text-transform:capitalize; white-space:nowrap; }
#meter { display:flex; gap:2px; height:6px; margin:10px 12px 0; border-radius:4px; overflow:hidden; }
#meter i { background:var(--c); min-width:4px; }
#list { list-style:none; margin:8px 0 0; padding:0; max-height:232px; overflow-y:auto; }
#list li { display:grid; grid-template-columns:74px 1fr auto; gap:4px 10px; align-items:center; padding:8px 12px; border-top:1px solid var(--line); }
#list .sev { font-size:11px; color:var(--muted); }
.what { min-width:0; }
.what button { border:0; padding:0; text-align:left; font-weight:600; }
.what button:hover { background:none; text-decoration:underline; }
.meta, .snippet { color:var(--muted); font-size:11px; }
.snippet { font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.actions { display:flex; gap:4px; }
.actions button { font-size:11px; padding:2px 8px; }
#none { padding:4px 12px 12px; color:var(--muted); }
#log { padding-top:4px; padding-bottom:20px; }
#welcome { margin-top:28px; text-align:center; color:var(--muted); }
#welcome strong { display:block; color:var(--vscode-foreground); font-size:16px; margin-bottom:4px; }
.msg { margin-top:18px; line-height:1.55; overflow-wrap:anywhere; }
.msg.user { display:flex; justify-content:flex-end; }
.msg.user div { white-space:pre-wrap; max-width:80%; padding:8px 12px; border-radius:12px 12px 3px 12px; background:var(--vscode-button-background); color:var(--vscode-button-foreground); }
.msg h2, .msg h3, .msg h4 { margin:16px 0 6px; line-height:1.3; }
.msg h2 { font-size:15px; } .msg h3, .msg h4 { font-size:13px; }
.msg p, .msg ul, .msg ol { margin:6px 0; }
.msg ul, .msg ol { padding-left:22px; }
.msg blockquote { margin:8px 0; padding:2px 10px; border-left:3px solid var(--line); color:var(--muted); }
.msg hr { border:0; border-top:1px solid var(--line); }
.msg code { font-family:var(--mono); font-size:.92em; background:var(--vscode-textCodeBlock-background); padding:1px 4px; border-radius:4px; }
.code { margin:10px 0; border:1px solid var(--line); border-radius:8px; overflow:hidden; background:var(--vscode-textCodeBlock-background); }
.code-head { display:flex; justify-content:space-between; align-items:center; padding:3px 6px 3px 10px; border-bottom:1px solid var(--line); color:var(--muted); font-size:11px; }
.code-head button { border:0; font-size:11px; padding:1px 6px; }
.code pre { margin:0; padding:10px; overflow-x:auto; font-family:var(--mono); font-size:12px; }
.table { overflow-x:auto; margin:10px 0; }
table { border-collapse:collapse; width:100%; font-variant-numeric:tabular-nums; }
th, td { text-align:left; padding:6px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.04em; }
a.ln { color:var(--vscode-textLink-foreground); cursor:pointer; text-decoration:underline; }
.foot { display:flex; gap:10px; align-items:center; color:var(--muted); font-size:11px; margin-top:6px; }
.foot button { font-size:11px; padding:1px 7px; }
.error { border:1px solid var(--vscode-inputValidation-errorBorder, var(--critical)); background:var(--vscode-inputValidation-errorBackground, transparent); border-radius:8px; padding:8px 12px; }
.thinking { color:var(--muted); animation:pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 50% { opacity:.4; } }
@media (prefers-reduced-motion: reduce) { .thinking { animation:none; } }
footer { border-top:1px solid var(--line); padding:8px 0 10px; }
#quick { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px; }
#quick button { border-radius:20px; font-size:12px; }
#composer { display:flex; gap:8px; align-items:flex-end; }
textarea { flex:1; resize:none; max-height:160px; font:inherit; line-height:1.45; padding:8px 12px; border-radius:8px; color:var(--vscode-input-foreground); background:var(--vscode-input-background); border:1px solid var(--vscode-input-border, var(--line)); }
#send { background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:0; padding:8px 16px; border-radius:8px; }
.note { color:var(--muted); font-size:11px; margin-top:6px; }
button:disabled { opacity:.45; cursor:default; }
@media (max-width:460px) { #tiles { grid-template-columns:repeat(2,1fr); } #list li { grid-template-columns:1fr auto; } #list li > .sev { grid-column:1 / -1; } }
`;

/** Webview script. Like renderMarkdown, it is copied into the page as source. */
function client() {
  const vs = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const log = $('log'), input = $('in'), send = $('send'), scroll = $('scroll');
  let pending = null;
  let requestId = 0;

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, onClick) => {
    const b = el('button', '', text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const jump = (line) => vs.postMessage({ type: 'open', line });
  const bottom = () => { scroll.scrollTop = scroll.scrollHeight; };

  function setBusy(busy) {
    send.textContent = busy ? 'Stop' : 'Send';
    for (const b of document.querySelectorAll('[data-ask]')) b.disabled = busy;
  }

  function submit(text) {
    if (pending || !text.trim()) return;
    $('welcome').hidden = true;
    const user = el('div', 'msg user');
    user.appendChild(el('div', '', text));
    const reply = el('div', 'msg');
    reply.appendChild(el('span', 'thinking', 'Analysing on your machine…'));
    log.append(user, reply);
    pending = { id: ++requestId, reply };
    setBusy(true);
    bottom();
    vs.postMessage({ type: 'ask', id: pending.id, text });
  }

  const COMMANDS = {
    explain: 'Explain every finding in this file, most severe first, and whether each is really exploitable in this code. Start with a table: severity, line, rule, verdict.',
    poc: 'Write a working proof-of-concept exploit for the most severe finding against a local instance, then give the minimal fix.',
    fix: 'Give the minimal fix for each finding in this file, with corrected snippets.',
    surface: 'Using the project routes and request parameters, map the attack surface as a table and name the endpoints most likely to be vulnerable, with why.',
  };
  function expand(text) {
    const m = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!m || !Object.prototype.hasOwnProperty.call(COMMANDS, m[1])) return text.trim();
    return COMMANDS[m[1]] + (m[2] ? ' Additional: ' + m[2] : '');
  }
  function fromInput() {
    if (pending || !input.value.trim()) return;
    const text = expand(input.value);
    input.value = '';
    input.style.height = '';
    submit(text);
  }

  function showData(data) {
    $('file').textContent = data.fileName || 'No file open';
    const total = data.items.length;
    $('total').textContent = !data.fileName ? '' : total === 1 ? '1 finding' : total + ' findings';
    const tiles = $('tiles'), meter = $('meter'), list = $('list');
    tiles.replaceChildren();
    meter.replaceChildren();
    list.replaceChildren();
    for (const level of Object.keys(data.counts)) {
      const n = data.counts[level];
      const tile = el('div', 'tile ' + level + (n ? '' : ' zero'));
      tile.append(el('b', '', String(n)), el('span', '', level));
      tiles.appendChild(tile);
      if (!n) continue;
      const part = el('i', level);
      part.style.flexGrow = n;
      part.title = n + ' ' + level;
      meter.appendChild(part);
    }
    tiles.hidden = meter.hidden = list.hidden = !total;
    $('none').hidden = !!total;
    $('none').textContent = data.fileName ? 'No findings in this file. You can still ask about its code.' : 'Open a source file to see its findings here.';
    for (const f of data.items) {
      const row = el('li');
      const what = el('div', 'what');
      const title = button(f.title, () => jump(f.line));
      title.title = f.why;
      what.append(title, el('div', 'meta', 'Line ' + f.line + ' · ' + f.ruleId + ' · CWE-' + f.cwe), el('div', 'snippet', f.snippet));
      const actions = el('div', 'actions');
      const about = f.ruleId + ' (' + f.title + ') at line ' + f.line;
      for (const [label, prompt] of [['Explain', 'Explain ' + about + ' and whether it is really exploitable here.'], ['Fix', 'Give the minimal fix for ' + about + ', with the corrected snippet.']]) {
        const b = button(label, () => submit(prompt));
        b.dataset.ask = '';
        b.disabled = !!pending;
        actions.appendChild(b);
      }
      row.append(el('span', 'sev ' + f.severity, f.severity), what, actions);
      list.appendChild(row);
    }
  }

  function finish(message) {
    if (!pending || message.id !== pending.id) return;
    const reply = pending.reply;
    pending = null;
    setBusy(false);
    reply.replaceChildren();
    if (message.type === 'error') reply.appendChild(el('div', 'error', message.text));
    else {
      const body = el('div');
      body.innerHTML = renderMarkdown(message.text);
      const foot = el('div', 'foot');
      const copy = button('Copy reply', async () => { await navigator.clipboard.writeText(message.text); copy.textContent = 'Copied'; });
      foot.append(el('span', '', message.model + ' · ' + message.seconds + 's'), copy);
      reply.append(body, foot);
    }
    // Show the start of a long answer, not its end.
    scroll.scrollTop = Math.max(0, reply.offsetTop - scroll.offsetTop - 40);
  }

  log.addEventListener('click', async (e) => {
    const line = e.target.closest('a.ln');
    if (line) jump(Number(line.dataset.line));
    const copy = e.target.closest('button.copy');
    if (copy) {
      await navigator.clipboard.writeText(copy.closest('.code').querySelector('pre').textContent);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    }
  });
  send.addEventListener('click', () => {
    if (!pending) { fromInput(); return; }
    vs.postMessage({ type: 'stop' });
    finish({ type: 'error', id: pending.id, text: 'Stopped.' });
  });
  for (const b of document.querySelectorAll('#quick button')) b.addEventListener('click', () => submit(expand(b.dataset.q)));
  $('new').addEventListener('click', () => {
    vs.postMessage({ type: 'clear' });
    pending = null;
    setBusy(false);
    for (const node of log.querySelectorAll('.msg')) node.remove();
    $('welcome').hidden = false;
    input.focus();
  });
  input.addEventListener('input', () => { input.style.height = ''; input.style.height = input.scrollHeight + 2 + 'px'; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); fromInput(); }
  });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'data') { showData(m.data); $('model').textContent = m.model; }
    else finish(m);
  });
  vs.postMessage({ type: 'ready' });
  input.focus();
}

function chatHtml(nonce) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${STYLE}</style></head>
<body>
<header><div class="column"><h1>Security chat</h1><span class="badge" id="model"></span><button id="new" type="button">New chat</button></div></header>
<main id="scroll">
  <div class="column">
    <details id="panel" open>
      <summary><span id="file"></span><span id="total"></span></summary>
      <div id="tiles"></div>
      <div id="meter"></div>
      <ul id="list"></ul>
      <div id="none"></div>
    </details>
  </div>
  <div class="column" id="log">
    <div id="welcome"><strong>Ask about this file</strong>Pick Explain or Fix on a finding, use a shortcut below, or type a question.</div>
  </div>
</main>
<footer><div class="column">
  <div id="quick">
    <button type="button" data-ask data-q="/explain">Explain all</button>
    <button type="button" data-ask data-q="/poc">Proof of concept</button>
    <button type="button" data-ask data-q="/fix">Fix all</button>
    <button type="button" data-ask data-q="/surface">Attack surface</button>
  </div>
  <div id="composer"><textarea id="in" rows="1" aria-label="Message" placeholder="Ask a question…"></textarea><button id="send" type="button">Send</button></div>
  <div class="note">Runs on your local model. Test only code you are authorized to test.</div>
</div></footer>
<script nonce="${nonce}">
${renderMarkdown.toString()}
(${client.toString()})();
</script>
</body></html>`;
}

module.exports = { panelData, renderMarkdown, chatHtml };
