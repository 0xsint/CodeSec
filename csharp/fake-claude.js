'use strict';
// A stand-in for the Claude Code program, for claude-parity.js: it writes down how it was started and
// all it was told, and what the message says decides what it does. It has no model and uses no network.
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const log = (x) => fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(x)}\n`);
const say = (x) => process.stdout.write(`${JSON.stringify(x)}\n`);
const ID = '11111111-2222-4333-8444-555555555555';
if (process.argv.includes('--no-session-persistence')) { // only asked which commands there are
  rl.on('line', (l) => { const m = JSON.parse(l); log({ listed: process.argv.slice(2) }); say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [
    ...(process.argv.includes('--setting-sources=') ? [] : [{ name: 'team:deploy', description: 'Put it <b>online</b>. Then more (project)', argumentHint: '<where>' }]),
    { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>' }, { name: 'clear', description: 'Start a new session', argumentHint: '[name]', aliases: ['reset', 'new'] },
    { name: 'code-review', description: 'x'.repeat(300), menuDescription: 'Review the diff' }, { name: 'agents', description: '(removed) Not there' }, { name: '__inside', description: 'Not for people' }, { name: 'model', description: 'Set the AI model', argumentHint: '<model>' }] } } }); });
  return;
}
log({ args: process.argv.slice(2), cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY || null });

const keep = (id) => { // as Claude Code keeps its conversations
  if (!process.env.CLAUDE_CONFIG_DIR) return;
  const dir = `${process.env.CLAUDE_CONFIG_DIR}/projects/p`;
  fs.mkdirSync(`${dir}/${id}`, { recursive: true });
  fs.writeFileSync(`${dir}/${id}.jsonl`, '{}');
};
const at = process.argv.findIndex((a) => a === '--session-id' || a === '--resume');
if (at > 0 && process.env.FAKE_TUI) { // the same with a screen, menus and a record, for chats-gui-test.js
  const dir = `${process.env.CLAUDE_CONFIG_DIR}/projects/p`;
  let session = process.argv[at + 1];
  let file = `${dir}/${session}.jsonl`;
  fs.mkdirSync(dir, { recursive: true });
  const record = (type, content, more = {}) => fs.appendFileSync(file, `${JSON.stringify({ type, message: { role: type, content }, ...more })}\n`);
  const show = (lines) => process.stdout.write(`\x1b[2J\x1b[H${lines.join('\r\n')}`);
  let input = '';
  let answered = null; // what a digit does, while a menu is open
  const rule = '\u2500'.repeat(40);
  const box = () => { answered = null; show(['Claude Code', '', rule, `\u276f ${input}`, rule, '  ? for shortcuts']); };
  // As Claude Code 2.1.358 was seen to do it: the arrows move a pointer, Enter takes, and only some menus have numbers. Of a long one it shows what fits.
  const menu = (title, options, then, { numbers = true, at = 0, about = [] } = {}) => {
    const draw = () => {
      const fit = process.stdout.rows > 40 ? options.length : Math.min(3, options.length);
      const from = Math.max(0, at - fit + 1);
      show([rule, ` ${title}`, ...about.map((l) => ` ${l}`), '', ...(from ? [`    \u2191 ${from} more`] : []),
        ...options.slice(from, from + fit).map((o, i) => ` ${from + i === at ? '\u276f' : ' '} ${numbers ? `${from + i + 1}. ` : ''}${o}`),
        ...(from + fit < options.length ? [`    \u2193 ${options.length - from - fit} more`] : []), '', ' enter to confirm \u00b7 esc to cancel']);
    };
    answered = (key) => {
      if (key === '\x1b[A' || key === '\x1b[B') { at = Math.min(options.length - 1, Math.max(0, at + (key === '\x1b[B' ? 1 : -1))); draw(); } else if (key === '\r') then(String(at + 1)); else if (key === '\x1b') then(null); else log({ unexpected: key });
    };
    answered.draw = draw;
    draw();
  };
  process.stdout.on('resize', () => { if (answered) answered.draw?.(); else box(); });
  const command = (name) => { record('user', '<local-command-caveat>Not for you.</local-command-caveat>', { isMeta: true }); record('user', `<command-name>${name}</command-name>\n            <command-message>${name.slice(1)}</command-message>\n            <command-args></command-args>`); };
  const enter = () => {
    log({ said: input });
    const text = input; input = '';
    if (text === '/model') {
      const models = ['Default (recommended) \u2714  Use the default model', 'Opus                     Opus 5.6', 'Fable                    Fable 5.2', 'Sonnet                   Sonnet 5.6', 'Haiku                    Haiku 5.5'];
      menu('Select model', models, (n) => { log({ model: n }); command('/model'); record('user', `<local-command-stdout>${n ? 'Set model to `Opus 5.6`' : 'Kept model as `Opus 5.6`'}</local-command-stdout>`); box(); }, { about: ['Your pick is the default for new sessions. For other', 'models, use --model.'] });
      return;
    }
    if (text === '/compact') {
      answered = () => {};
      show(['\u2736 Compacting conversation\u2026 (0s)', '', rule, '\u276f ', rule, '  esc to interrupt']);
      setTimeout(() => {
        fs.appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' })}\n`);
        record('user', 'This session is being continued: a summary not to be seen', { isCompactSummary: true });
        command('/compact');
        fs.appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>\x1b[2mCompacted (ctrl+o to see full summary)\x1b[22m</local-command-stdout>' })}\n`);
        box();
      }, 1500);
      return;
    }
    if (text === '/clear') { session = require('crypto').randomUUID(); file = `${dir}/${session}.jsonl`; command('/clear'); status({}); box(); return; }
    if (text === '/cost') { answered = (key) => { if (key === '\x1b') box(); }; show([rule, ' Settings  Status  Usage', '', ' Estimated cost: $0.01']); return; }
    record('user', text);
    record('user', 'not to be seen', { isMeta: true });
    record('assistant', [{ type: 'text', text: 'I will **change** it.' }]);
    const edit = { file_path: require('path').join(process.cwd(), 'app.js'), old_string: 'eval(location.hash);', new_string: 'show(location.hash);' };
    record('assistant', [{ type: 'tool_use', id: 'e1', name: 'Edit', input: edit }]);
    menu('Do you want to make this edit to app.js?', ['Yes', 'Yes, allow all edits', 'No'], (n) => {
      log({ answer: n });
      record('user', [{ type: 'tool_result', tool_use_id: 'e1', content: n === '3' ? 'Declined' : 'Updated.', is_error: n === '3' }]);
      record('assistant', [{ type: 'text', text: 'Finished.' }]);
      answers();
      box();
    });
  };
  // What Claude Code gives its status line, by the command it was started with.
  const set = process.argv.indexOf('--settings');
  const status = (more) => { const p = require('child_process').spawn(JSON.parse(process.argv[set + 1]).statusLine.command, { shell: process.platform === 'win32' ? 'powershell.exe' : true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }); p.stdin.on('error', () => {}); p.stdin.end(JSON.stringify({ version: '2.1.358', session_id: session, ...more })); };
  const soon = Math.floor(Date.now() / 1000) + 7500;
  if (set > 0) setTimeout(() => status({ cost: { total_cost_usd: 0 }, context_window: { used_percentage: null, context_window_size: 200000 } }), 200);
  const answers = () => { if (set > 0) status({ cost: { total_cost_usd: 0.5 }, context_window: { used_percentage: 31, total_input_tokens: 48200, context_window_size: 200000 }, rate_limits: { five_hour: { used_percentage: 42.7, resets_at: soon }, seven_day: { used_percentage: 83, resets_at: soon + 300000 } } }); };
  process.stdin.setRawMode(true);
  rl.close();
  process.stdin.on('data', (d) => {
    const s = String(d);
    if (answered) { answered(s); return; }
    if (s === '\r') { enter(); return; }
    input += s.replace(/\x1b\[20[01]~/g, '');
    if (s.startsWith('\x1b[200~@')) for (const end = Date.now() + 700; Date.now() < end;); // busy: what is typed meanwhile comes in one piece, where Enter is no Enter
    box();
  });
  process.stdin.resume(); // closing the other reader paused it, and the program would end
  menu('Trust this folder?', ['No, exit', 'Yes, I trust this folder'], (n) => { log({ trust: n }); if (n === '2') box(); else process.exit(1); }, { numbers: false });
  return;
}
if (at > 0) { // in a terminal
  keep(process.argv[at + 1]);
  const size = () => console.log(`tty=${process.stdout.isTTY} size=${process.stdout.columns}x${process.stdout.rows}`);
  size();
  process.stdout.on('resize', size);
  process.stdin.setRawMode(true);
  rl.close();
  process.stdin.on('data', (d) => { if (String(d) === 'q') { console.log('bye ü'); process.exit(3); } console.log(`got ${JSON.stringify(String(d))}`); });
  process.stdin.resume();
  setInterval(() => {}, 1000);
  return;
}

const waiting = new Map();
let next = 0;
const ask = (request) => new Promise((r) => { const id = `r${++next}`; waiting.set(id, r); say({ type: 'control_request', request_id: id, request }); });
const text = (t, more = {}) => say({ type: 'assistant', session_id: ID, parent_tool_use_id: null, message: { content: [{ type: 'text', text: t }] }, ...more });
const use = (name, input) => say({ type: 'assistant', session_id: ID, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name, input }] } });
const can = (tool_name, input, more = {}) => ask({ subtype: 'can_use_tool', tool_name, input, tool_use_id: 't1', ...more });
const mcp = (message) => ask({ subtype: 'mcp_message', server_name: 'codesec', message: { jsonrpc: '2.0', ...message } });
const rule = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'dir' }], behavior: 'allow', destination: 'localSettings' };

let said = '';
const acts = {
  hello: () => { text('Hello **there**'); text('  '); text('from a subagent', { parent_tool_use_id: 'x' }); },
  async scan() {
    await mcp({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } } });
    await mcp({ method: 'notifications/initialized' });
    await mcp({ id: 2, method: 'tools/list' });
    use('mcp__codesec__scan_project', {});
    await mcp({ id: 3, method: 'tools/call', params: { name: 'scan_project', arguments: {} } });
    text('Scanned.');
  },
  async run() { use('Bash', { command: 'dir\nmore', description: 'List' }); await can('Bash', { command: 'dir\nmore' }, { permission_suggestions: [rule], decision_reason: 'It runs a program' }); text('Ran.'); },
  async edit() { await can('Edit', { file_path: 'a.js', old_string: 'x\ny', new_string: 'z', replace_all: true }); await can('Write', { file_path: 'b.js', content: 'l1\nl2' }); await can('WebFetch', { url: 'https://example.com/ü', prompt: 'read' }, { permission_suggestions: [] }); text('Edited.'); },
  async question() { await can('AskUserQuestion', { questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }] }] }); text('Thanks.'); },
  async cancel() { const wait = can('Bash', { command: 'slow' }); setTimeout(() => say({ type: 'control_cancel_request', request_id: `r${next}` }), 100); await Promise.race([wait, new Promise((r) => setTimeout(r, 400))]); text('Went on.'); },
  // What the C# version's own screen shows, for claude-gui-test.js.
  async show() {
    const event = (e) => say({ type: 'stream_event', session_id: ID, parent_tool_use_id: null, event: e });
    const call = (id, name, input, parent = null) => say({ type: 'assistant', session_id: ID, parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, content, more = {}) => say({ type: 'user', session_id: ID, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...more }] } });
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const here = (f) => require('path').join(process.cwd(), f);
    event({ type: 'message_start' });
    event({ type: 'content_block_start', content_block: { type: 'text', text: '' } });
    const words = 'I will look at **app.js** first <img src=x onerror=alert(1)>.';
    for (const w of words.split(/(?= )/)) { event({ type: 'content_block_delta', delta: { type: 'text_delta', text: w } }); await pause(90); }
    text(words);
    event({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'Read' } });
    call('c1', 'Read', { file_path: here('app.js') });
    result('c1', [{ type: 'text', text: '1\teval(location.hash);' }]);
    call('c2', 'Agent', { description: 'Look for other places', prompt: 'Search' });
    call('c3', 'Grep', { pattern: 'eval\\(' }, 'c2');
    result('c3', 'app.js:1'); result('c2', 'Only one place.');
    call('c4', 'Edit', { file_path: here('app.js'), old_string: 'start\neval(location.hash);\nend', new_string: 'start\nconst page = location.hash.slice(1);\nshow(page);\nend' });
    const edit = await can('Edit', { file_path: here('app.js'), old_string: 'start\neval(location.hash);\nend', new_string: 'start\nconst page = location.hash.slice(1);\nshow(page);\nend' }, { tool_use_id: 'c4' });
    if (edit.response.behavior === 'allow') result('c4', 'The file was updated.'); else result('c4', 'The user declined this.', { is_error: true });
    call('c5', 'Bash', { command: 'node --test' });
    await can('Bash', { command: 'node --test' }, { tool_use_id: 'c5', permission_suggestions: [rule], decision_reason: 'It runs a program' });
    result('c5', 'Error: 1 test failed', { is_error: true });
    const questions = [{ question: 'Fix the test too?', header: 'Test', multiSelect: false, options: [{ label: 'Yes', description: 'Change what it expects' }, { label: 'No', description: 'Leave it' }] }];
    call('c6', 'AskUserQuestion', { questions });
    await can('AskUserQuestion', { questions }, { tool_use_id: 'c6' });
    result('c6', 'Answered.');
    text('The hash is no longer run as code.\n\n```js\nshow(page);\n```');
    say({ type: 'assistant', session_id: ID, parent_tool_use_id: null, message: { model: 'claude-opus-5-6', content: [], usage: { input_tokens: 10, cache_read_input_tokens: 49990, output_tokens: 1 } } });
    return { duration_ms: 4200, modelUsage: { 'claude-opus-5-6': { inputTokens: 10, outputTokens: 1200, cacheReadInputTokens: 49990, cacheCreationInputTokens: 0, contextWindow: 200000 }, 'claude-haiku-5-5': { inputTokens: 100, outputTokens: 5, contextWindow: 100000 } } };
  },
  odd: async () => { await ask({ subtype: 'something_new' }); say({ type: 'keep_alive' }); say({ type: 'system', subtype: 'whatever', session_id: ID }); text('Fine.'); },
  wait: () => { use('Read', { file_path: 'a.js' }); return new Promise(() => {}); },
  hold: () => can('Bash', { command: 'slow' }).then(() => new Promise(() => {})),
  login: () => { text('Not logged in', { error: 'authentication_failed' }); return { is_error: true, result: 'Not logged in' }; },
  limit: () => ({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['too many turns'] }),
  cost: () => { text('ok'); return { total_cost_usd: Number(said.split(' ')[1]) }; },
  crash: () => { process.stderr.write('something broke\n'); process.exit(3); },
};
rl.on('line', async (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.type === 'control_request') { say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request.subtype === 'initialize' ? { commands: [], models: [], account: {} } : {} } }); return; }
  if (m.type === 'control_response') { const f = waiting.get(m.response.request_id); if (f) f(m.response); return; }
  if (m.type !== 'user') return;
  said = typeof m.message.content === 'string' ? m.message.content : m.message.content.at(-1).text;
  keep(ID);
  say({ type: 'system', subtype: 'init', claude_code_version: process.env.FAKE_VERSION, session_id: ID, tools: [], mcp_servers: [] });
  const end = await acts[said.split(' ')[0]]();
  say({ type: 'result', subtype: 'success', is_error: false, session_id: ID, total_cost_usd: 0.125, result: 'done', ...end });
});
rl.on('close', () => { log({ closed: true }); process.exit(0); });
