'use strict';

/**
 * Talks to an on-device LLM so a finding can be analysed against the user's
 * actual code without anything leaving the machine. Two local runtimes are
 * supported: Ollama (http://localhost:11434) and any OpenAI-compatible server
 * such as LM Studio or llama.cpp (http://localhost:1234/v1).
 *
 * Pure and dependency-free: it only builds requests, parses responses and runs
 * fetch. The privacy guarantee rests on isLoopback() - the caller must refuse a
 * non-loopback endpoint unless the user has explicitly allowed one.
 */

const agent = require('./agent');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

function normalizeEndpoint(raw, provider) {
  let e = (raw || '').trim();
  if (!e) e = provider === 'openai' ? 'http://localhost:1234/v1' : 'http://localhost:11434';
  if (!/^https?:\/\//i.test(e)) e = `http://${e}`;
  return e.replace(/\/+$/, '');
}

function isLoopback(endpoint) {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || /^127\./.test(host);
  } catch {
    return false;
  }
}

/** A window of the user's code around the finding, with the flagged line marked. */
function codeWindow(lines, line, radius) {
  const from = Math.max(0, line - radius);
  const to = Math.min(lines.length, line + radius + 1);
  let body = '';
  for (let i = from; i < to; i++) {
    const n = String(i + 1).padStart(4, ' ');
    body += `${i === line ? '>>' : '  '}${n}| ${lines[i]}\n`;
  }
  return body.length > 8000 ? `${body.slice(0, 8000)}\n... (truncated)` : body;
}

function buildMessages(finding, ctx) {
  const window = codeWindow(ctx.lines, finding.line, ctx.radius == null ? 40 : ctx.radius);
  const system = [
    'You are a precise application-security reviewer running locally, on-device.',
    "You are given one static-analysis finding and a window of the user's own source code.",
    'Analyse only the code shown; never invent code that is not present. Be concrete and concise.',
    'The person is reviewing software they are authorized to test.',
  ].join(' ');
  const user = [
    `Finding: ${finding.ruleId} ${finding.title} (severity ${finding.severity}, CWE-${finding.cwe})`,
    `Language: ${ctx.language}`,
    `File: ${ctx.fileName}`,
    `Flagged line ${finding.line + 1}: ${(ctx.lines[finding.line] || '').trim()}`,
    '',
    `Why the rule fires: ${finding.why}`,
    `Fix direction: ${finding.advice}`,
    '',
    'Source (the flagged line is marked with ">>"):',
    '```' + ctx.language,
    window.replace(/```/g, "'''"),
    '```',
    '',
    'Reply in GitHub Markdown with exactly these sections:',
    '## Verdict',
    'Is this a real, exploitable issue in THIS code? One of: true positive / likely false positive / needs more context. One or two sentences of why.',
    '## Where the problem is',
    'The exact variable and line, and how data reaches it.',
    '## How it could be exploited',
    "A concrete attack on this code, or why it isn't exploitable here.",
    '## Proof of concept',
    'A short snippet (Python preferred) against a local or placeholder target, or "Not applicable" with the reason.',
    '## Fix',
    'The minimal change, with a corrected snippet.',
    '',
    'Keep it under ~400 words.',
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/**
 * Messages for the interactive security chat: a system turn carrying the security
 * knowledge base, the project, the file's findings and code, the recent history,
 * then the new question. Pure/testable.
 * ctx: { fileName, language, findingsList, code, project, workspace, knowledge,
 *        maxCodeChars (0 = no cap, default 7000), historyTurns (default 16) }
 * history: [{ role: 'user'|'assistant', content }]
 */
function buildChatMessages(ctx, history, userText) {
  const cap = ctx.maxCodeChars == null ? 7000 : ctx.maxCodeChars;
  const raw = ctx.code || '';
  const code = cap > 0 && raw.length > cap ? `${raw.slice(0, cap)}\n... (truncated)` : raw;
  const system = [
    "You are CodeProtection's security assistant, running on-device. Help the user find, understand, confirm, exploit (for authorized testing) and fix security issues in their own code.",
    'Be concrete and technical, cite line numbers, and only assist with software the user owns or is authorized to test.',
    'When the user asks for a proof of concept or exploit, write a working one: a concrete exploit input, HTTP request, or script (Python preferred) against a local or placeholder instance of their own code. Keep it minimal, say what it proves, and end with the one-line fix.',
    'You may use the security knowledge base below as ground truth for definitions, exploitation and fixes.',
    '',
    ctx.allowActions ? agent.actionInstructions() : '',
    '',
    ctx.knowledge ? ctx.knowledge : '',
    '',
    ctx.project ? `Project:\n${ctx.project}` : '',
    ctx.workspace ? `\n${ctx.workspace}` : '',
    '',
    ctx.fileName ? `Current file: ${ctx.fileName} (${ctx.language}).` : 'No file is currently open.',
    'CodeProtection findings in it:',
    ctx.findingsList || '(none)',
    code ? '\nFile contents:' : '',
    code ? '```' + (ctx.language || '') : '',
    code ? code.replace(/```/g, "'''") : '',
    code ? '```' : '',
  ].filter((l) => l !== '').join('\n');
  const turns = ctx.historyTurns == null ? 16 : ctx.historyTurns;
  const recent = Array.isArray(history) ? history.slice(-turns) : [];
  return [{ role: 'system', content: system }, ...recent, { role: 'user', content: ctx.training ? `${ctx.training}\n\n# Question\n${userText}` : userText }]; // beside the question a small model follows it far more often
}

function chatRequest(provider, endpoint, model, messages, maxTokens = 0) {
  if (provider === 'openai') {
    const body = { model, messages, temperature: 0.2, stream: false };
    if (maxTokens > 0) body.max_tokens = maxTokens;
    return { url: `${endpoint}/chat/completions`, body };
  }
  const options = { temperature: 0.2 };
  if (maxTokens > 0) options.num_predict = maxTokens;
  // Small models that can "think" first may do so without end, or use up maxTokens before they answer.
  return { url: `${endpoint}/api/chat`, body: { model, messages, stream: false, think: false, options } };
}

function parseResponse(provider, json) {
  const text = provider === 'openai'
    ? json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content
    : json && json.message && json.message.content;
  return (text || '').trim();
}

function friendlyError(err, endpoint, model) {
  const msg = String((err && err.message) || err);
  if (/fetch failed|ECONNREFUSED|other side closed|network/i.test(msg)) {
    return `Could not reach an on-device model at ${endpoint}. Start it first — for Ollama: run "ollama serve" and "ollama pull ${model}".`;
  }
  if (/\b404\b|not found/i.test(msg)) return `The model "${model}" is not installed at ${endpoint}. Pull it (e.g. "ollama pull ${model}").`;
  if (/\bmodel\b.*\brequired\b|\b400\b/i.test(msg)) return `The model "${model}" was rejected by ${endpoint}. Check codeprotection.ai.model.`;
  return `On-device AI error: ${msg}`;
}

/**
 * cfg: { provider, endpoint, model, allowRemote, radius, timeoutMs, maxTokens }
 *   timeoutMs: abort automatically after this long (0 or missing = no timeout).
 *   maxTokens: cap the response length (0 or missing = the model's own default).
 * ctx: { lines, language, fileName, radius }
 * Returns the model's Markdown. Throws with a user-facing message.
 */
/**
 * Low-level chat call shared by analysis and fuzzing. Enforces the loopback
 * guard, the timeout and the token cap. Returns { text, provider, endpoint, model }.
 */
async function chat(cfg, messages, { signal, fetchImpl, maxTokens, timeoutMs } = {}) {
  const provider = cfg.provider === 'openai' ? 'openai' : 'ollama';
  const endpoint = normalizeEndpoint(cfg.endpoint, provider);
  const model = (cfg.model || '').trim() || (provider === 'openai' ? 'local-model' : 'codeprotection:latest');
  if (!isLoopback(endpoint) && !cfg.allowRemote) {
    throw new Error(`refusing to send your code to ${endpoint}: it is not a local address. Set a loopback endpoint, or enable codeprotection.ai.allowRemoteEndpoint if you really mean to.`);
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (!doFetch) throw new Error('fetch is not available in this runtime');
  const cap = Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : 0;
  const toMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const { url, body } = chatRequest(provider, endpoint, model, messages, cap);

  // Combine the caller's cancellation with our own timeout into one signal.
  const controller = new AbortController();
  let timedOut = false;
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay);
  }
  const timer = toMs ? setTimeout(() => { timedOut = true; controller.abort(); }, toMs) : null;

  let res;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(`The on-device model did not respond within ${Math.round(toMs / 1000)}s. Try a smaller model, or raise codeprotection.ai.timeoutSeconds (0 disables the timeout).`);
    }
    if (err && err.name === 'AbortError') throw err;
    throw new Error(friendlyError(err, endpoint, model));
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
  if (!res.ok) throw new Error(friendlyError(new Error(`HTTP ${res.status}`), endpoint, model));
  const text = parseResponse(provider, await res.json());
  if (!text) throw new Error('The on-device model returned an empty response.');
  return { text, provider, endpoint, model };
}

/**
 * cfg: { provider, endpoint, model, allowRemote, radius, timeoutMs, maxTokens }
 * ctx: { lines, language, fileName, radius }
 * Returns the model's Markdown analysis of the finding.
 */
async function analyze(cfg, finding, ctx, opts = {}) {
  const messages = buildMessages(finding, { ...ctx, radius: cfg.radius == null ? ctx.radius : cfg.radius });
  return chat(cfg, messages, { ...opts, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs || opts.timeoutMs });
}

const { buildGenerateMessages, extractCode, buildScaffoldMessages, extractFiles } = require('./codegen');

/**
 * cfg: { provider, endpoint, model, allowRemote, timeoutMs, maxTokens }
 * ctx: { prompt, lang, fileName, currentCode }
 * Returns { code, lang, notes, text } — the generated code, its reported
 * language, the model's notes/explanation, and the raw Markdown reply.
 */
async function generateCode(cfg, ctx, opts = {}) {
  const messages = buildGenerateMessages(ctx);
  const { text } = await chat(cfg, messages, { ...opts, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs || opts.timeoutMs });
  const { code, lang } = extractCode(text);
  // Strips the code fence (first) and, if the model proposed one, the trailing
  // ```action fence too - that's parsed separately by the caller and shown as
  // its own approve/deny card, not dumped into the notes as raw JSON.
  const notes = text.replace(/```[\s\S]*?```/, '').replace(/```action\s*\n[\s\S]*?```/, '').trim();
  return { code, lang, notes, text };
}

/**
 * cfg: { provider, endpoint, model, allowRemote, timeoutMs, maxTokens }
 * ctx: { prompt, lang, maxFiles }
 * Returns { files: [{ path, lang, code }], notes, text } — a multi-file
 * scaffold ("scaffold a small Express API") split into separate files.
 */
async function scaffoldProject(cfg, ctx, opts = {}) {
  const messages = buildScaffoldMessages(ctx);
  const { text } = await chat(cfg, messages, { ...opts, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs || opts.timeoutMs });
  const { files, notes } = extractFiles(text);
  return { files, notes, text };
}

module.exports = {
  normalizeEndpoint, isLoopback, codeWindow, buildMessages, buildChatMessages, chatRequest,
  parseResponse, friendlyError, chat, analyze, generateCode, scaffoldProject,
};
