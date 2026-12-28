'use strict';
// Ghost text: asks the on-device model what comes next at the cursor while the user types.
// The model gets the text around the cursor in the "fill in the middle" form it was trained on,
// not a question, so it answers with just the missing text, and quickly.
const { normalizeEndpoint, isLoopback } = require('./engine/ai');

const BEFORE = 4000; // characters of the file the model sees, before and after the cursor
const AFTER = 1000;
const BEFORE_SLOW = 1500; // on a computer whose processor runs the model: it reads some 50 tokens a second
const AFTER_SLOW = 300;
const MAX_LINES = 8;
const ENOUGH = 900; // ms of writing after which whole lines are shown as they are
const STOP = ['<|endoftext|>', '<|im_end|>', '<|fim_prefix|>', '<|fim_suffix|>', '<|fim_middle|>', '<|fim_pad|>', '<|file_sep|>', '<|repo_name|>'];

/** CodeSec's model and the others of the Qwen family; the rest use their own form, if they have one. */
const isQwen = (model) => /qwen|codeprot|\bvix\b/i.test(model);
/** The ones that were trained to fill in code. */
const isCoder = (model) => /coder|codestral|starcoder|codellama|\bvix\b/i.test(model);

/** Splits the file at the cursor into what the model gets. `space` is what it is not told about: it ends words better itself. */
function around(before, after, slow = false) {
  const most = slow ? BEFORE_SLOW : BEFORE;
  // The start moves in big steps, so that the model can reuse what it already read.
  const from = Math.max(0, Math.ceil((before.length - most) / 1000) * 1000);
  const space = /[ \t]*$/.exec(before)[0];
  return { prefix: before.slice(from, before.length - space.length), suffix: after.slice(0, slow ? AFTER_SLOW : AFTER), space };
}

const OPENS = /(?:[{([:,]|=>|\bthen|\bdo)\s*$/;
const LEAVES = /^\s*(?:return|throw|raise|break|continue)\b(?:.*[;\w)\]'"`])?$/;

/** `text` up to the bracket that is there already, after the cursor. */
function withinBrackets(text, closer) {
  if (!/[\])}]/.test(closer)) return text;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; } else if (/["'`]/.test(c)) quote = c;
    else if (/[([{]/.test(c)) depth++;
    else if (/[\])}]/.test(c) && --depth < 0) return c === closer ? text.slice(0, i) : text;
  }
  return text;
}

/** Without a remark the model put behind the code by itself. */
function withoutRemark(line, from = 0) { // `from`: where the model's part starts
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; } else if (/["'`]/.test(c)) quote = c;
    else if (i >= from && /^(?:\/\/|# )/.test(line.slice(i, i + 2)) && /\s/.test(line[i - 1] || '') && line.slice(0, i).trim()) return line.slice(0, i).trimEnd();
  }
  return line;
}

/** What the model wrote, cut down to what is worth showing at the cursor. '' for nothing. */
function clean(text, { before, after, space }) {
  let out = text.replace(/\r\n?/g, '\n');
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const blank = !line.trim();
  if (blank) out = out.replace(/^(?:[ \t]*\n)+/, ''); // the cursor is on a line of its own already
  else if (out[0] === '\n' && (space || !/[{([:,;>]$/.test(line))) return ''; // it would leave a half-written line
  const lead = /^[ \t]*/.exec(out)[0].length;
  if (blank && space && lead) { // the cursor says how far in this line goes; the ones after it keep their distance to it
    const extra = lead - space.length;
    out = out.slice(lead);
    if (extra > 0) out = out.split('\n').map((l, i) => (i ? l.slice(Math.min(extra, /^[ \t]*/.exec(l)[0].length)) : l)).join('\n');
  } else out = out.slice(Math.min(lead, space.length));
  const rest = after.slice(0, (after.indexOf('\n') + 1 || after.length + 1) - 1);
  if (rest.trim()) { // in the middle of a line: stay on it
    out = withinBrackets(out.split('\n')[0], rest.trim()[0]);
    for (let n = Math.min(rest.length, out.length); n > 0; n--) if (out.endsWith(rest.slice(0, n))) { out = out.slice(0, -n); break; }
    return out.trim() ? out : '';
  }
  const next = after.split('\n').slice(1).find((l) => l.trim());
  const lines = [];
  const remark = /^\s*(?:\/\/|#|\/?\*|--|<!--)|\s(?:\/\/|#)\s/.test(line); // a comment is being written
  const indent = (l) => /^[ \t]*/.exec(l)[0].length;
  const base = indent(line);
  const above = before.slice(0, before.length - line.length).trimEnd().split('\n').pop().trim();
  for (const l of out.split('\n')) {
    const same = remark ? l.trimEnd() : lines.length ? withoutRemark(l.trimEnd()) : withoutRemark(line + l.trimEnd(), line.length).slice(line.length);
    if (lines.length && !same) break;
    if (!blank && lines.length === 1 && !OPENS.test(line + lines[0])) break; // that line is finished; more only if it opened something
    const closes = /^[\])};,\s]*$/.test(same);
    if (lines.length && indent(l) < base && !(closes && !next)) break; // it has left the block
    if (blank && !lines.length && !closes && same.trim() === above) break; // the line above once more
    const last = lines.length ? lines[lines.length - 1] : '';
    if (lines.length && !closes && LEAVES.test(lines.length > 1 ? last : line + last) && indent(l) === (lines.length > 1 ? indent(last) : base) && !/^\s*(?:case|default|else|elif|except|finally|when)\b/.test(l)) break; // never reached
    if (next !== undefined && (lines.length ? same : (line + same).trimEnd()) === next.trimEnd()) break; // it goes on with what is there already
    if (lines.length && same.trim() === lines[lines.length - 1].trim() && !/^[\])};,\s]*$/.test(same)) break; // stuck in a loop
    lines.push(same);
    if (lines.length === MAX_LINES) break;
  }
  out = lines.join('\n').trimEnd();
  return out.trim() ? out : '';
}

/** Splits off what the model is told besides this file. */
const others = (files) => files.map((f) => `<|file_sep|>${f.path}\n${f.text}\n`).join('');

function requestFor({ provider, endpoint, model, options = {} }, { prefix, suffix, space = '', file = '', files = [] }, maxTokens) {
  const qwen = isQwen(model);
  let prompt = prefix;
  if (qwen) {
    // A model that was not made for this loses its place inside a line, so its answer is started for it.
    const start = isCoder(model) ? prefix.length : prefix.lastIndexOf('\n') + 1;
    prompt = `${file ? `<|repo_name|>project\n${others(files)}<|file_sep|>${file}\n` : ''}<|fim_prefix|>${prefix.slice(0, start)}<|fim_suffix|>${suffix}<|fim_middle|>${prefix.slice(start)}`;
  }
  if (provider === 'openai') return { url: `${endpoint}/completions`, body: { model, prompt, ...(qwen ? {} : { suffix }), temperature: 0, max_tokens: maxTokens, stop: STOP.slice(0, 4), stream: false } };
  return { url: `${endpoint}/api/generate`, body: { model, prompt, ...(qwen ? { raw: true } : { suffix }), stream: true, options: { temperature: 0, num_predict: maxTokens, stop: STOP, ...options } } };
}

let known = null; // { endpoint, at, names }: what Ollama has installed
/** The model to ask: the one chosen for this, or an installed one that is made to fill in code, or the one for chat. */
async function pick({ provider, endpoint, model, ghostModel, chatting = false }, { fetchImpl = fetch } = {}) {
  if (ghostModel) return ghostModel;
  if (provider !== 'ollama' || isCoder(model)) return model;
  if (!known || known.endpoint !== endpoint || Date.now() - known.at > 60000) {
    let names = [];
    try {
      const res = await fetchImpl(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(2000) });
      names = (await res.json()).models.map((m) => m.name);
    } catch { /* the request itself says what is wrong */ }
    known = { endpoint, at: Date.now(), names };
  }
  const better = ['vix', 'vix-codesec'].map((n) => known.names.find((m) => m.split(':')[0] === n)).find(Boolean) || known.names.find((m) => isQwen(m) && isCoder(m)) || model;
  if (!chatting || better === model) return better;
  // Few graphics cards hold two models, and changing between them takes seconds, so chat's stays while it is in use.
  try {
    const res = await fetchImpl(`${endpoint}/api/ps`, { signal: AbortSignal.timeout(1000) });
    return (await res.json()).models.some((m) => m.name === better) ? better : model;
  } catch { return model; }
}

/** Whether Ollama runs the model mostly on the processor. */
async function isSlow(endpoint, model, fetchImpl) {
  try {
    const res = await fetchImpl(`${endpoint}/api/ps`, { signal: AbortSignal.timeout(1000) });
    const m = (await res.json()).models.find((x) => x.name.replace(/:latest$/, '') === model.replace(/:latest$/, ''));
    return !!m && m.size > 0 && (m.size_vram || 0) < m.size / 2;
  } catch { return false; }
}

/** Whether the lines that are complete already hold all that will be shown. */
function finished(text, place) {
  const whole = text.slice(0, text.lastIndexOf('\n') + 1).replace(/^\s*\n/, '');
  if (!whole.trim()) return false;
  if (place.after.split('\n')[0].trim()) return true;
  const line = place.before.slice(place.before.lastIndexOf('\n') + 1);
  if (line.trim() && !/^\s*\n/.test(text) && !OPENS.test(line + whole.split('\n')[0].trimEnd())) return true;
  return clean(whole, place).split('\n').length < whole.split('\n').length - 1 || whole.split('\n').length > MAX_LINES;
}

/** Reads the answer as it is written, and hangs up as soon as there is enough of it. */
async function readAnswer(res, place) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let rest = '';
  let since = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const part = JSON.parse(line);
      if (part.error) throw new Error(`No ghost text: ${part.error}`);
      text += part.response || '';
    }
    since = since || Date.now();
    if (Date.now() - since > ENOUGH && text.trim().includes('\n')) { reader.cancel().catch(() => {}); return text.slice(0, text.lastIndexOf('\n')); }
    if (finished(text, place)) { reader.cancel().catch(() => {}); return text; }
  }
}

/**
 * Resolves with the text to show, '' for none. Throws when the model cannot be asked.
 * file: the name of the file. context(): more of the project, see ghost-context.js.
 */
async function complete(cfg, { before, after, file = '', context = async () => [] }, { signal, fetchImpl = fetch } = {}) {
  const provider = cfg.provider === 'openai' ? 'openai' : 'ollama';
  const endpoint = normalizeEndpoint(cfg.endpoint, provider);
  if (!isLoopback(endpoint) && !cfg.allowRemote) throw new Error(`Ghost text is off: ${endpoint} is not on this computer.`);
  if (!before.trim()) return '';
  if (/[\w$]$/.test(before) && /^[\w$]/.test(after)) return ''; // inside a word
  const chat = (cfg.model || '').trim() || 'codeprotection:latest';
  const model = await pick({ provider, endpoint, model: chat, ghostModel: (cfg.ghostModel || '').trim(), chatting: cfg.chatting }, { fetchImpl });
  // Other files only go to a model on this computer.
  const slow = provider === 'ollama' && await isSlow(endpoint, model, fetchImpl);
  const files = !slow && isLoopback(endpoint) && isQwen(model) ? await context().catch(() => []) : [];
  if (signal && signal.aborted) return '';
  const parts = { ...around(before, after, slow), file, files };
  const place = { before, after, space: parts.space };
  const middle = after.split('\n')[0].trim(); // only the rest of a line is wanted
  // Next to another model a smaller memory is enough. The chat model keeps its own, or it would be loaded again each time.
  const { url, body } = requestFor({ provider, endpoint, model, options: model === chat ? {} : { num_ctx: 8192 } }, parts, middle ? 48 : 160);
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    if (res.ok && res.body && provider === 'ollama') return clean(await readAnswer(res, place), place);
  } catch (err) {
    if (signal && signal.aborted) return '';
    if (/^No ghost text/.test(err.message)) throw err;
    throw new Error(`No ghost text: the on-device model at ${endpoint} does not answer. ${provider === 'ollama' ? 'Start Ollama to use it.' : ''}`.trim());
  }
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 404 ? `No ghost text: the model ${model} is not installed.` : /insert|suffix/i.test(JSON.stringify(answer)) ? `No ghost text: ${model} cannot fill in text. Choose the CodeSec model in the settings.` : `No ghost text: the model answered with an error (${res.status}).`);
  const text = provider === 'openai' ? answer.choices && answer.choices[0] && answer.choices[0].text : answer.response;
  return clean(text || '', place);
}

module.exports = { complete, clean, around, requestFor, pick, finished };
