'use strict';

/**
 * Code generation grounded by real (problem, solution) examples mined from the
 * semran1/yulan-codegen corpus (src/codegen-examples.json, built by
 * training/build_codegen_examples.py — see codegen_to_lessons.py for the sibling
 * script that mines the same source for vulnerability *lessons* instead).
 *
 * Pure and dependency-free (no VS Code, no network): this only picks examples
 * and builds a message array. The actual model call goes through ai.chat(),
 * same as the security chat and analysis features.
 */

const agent = require('./agent');

let DATASET = null;
try { DATASET = require('./codegen-examples.json'); } catch { DATASET = null; }

const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'with', 'that',
  'this', 'is', 'it', 'as', 'are', 'be', 'by', 'from', 'at', 'you', 'your',
  'i', 'want', 'need', 'please', 'write', 'create', 'make', 'function', 'code',
  'using', 'use', 'should', 'would', 'like', 'can', 'will', 'not', 'into',
]);

function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) || []).filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

/** How many example-prompt tokens also appear in the user's request. */
function overlapScore(requestTokens, example) {
  const exampleTokens = tokenize(example.prompt);
  if (!exampleTokens.length) return 0;
  const set = new Set(exampleTokens);
  let hits = 0;
  for (const t of requestTokens) if (set.has(t)) hits++;
  return hits / Math.sqrt(exampleTokens.length);
}

/**
 * The `k` examples most relevant to `request`, preferring `lang` but falling
 * back to every language if that one has too few (or no dataset is present).
 */
function retrieve(request, lang, k = 3) {
  if (!DATASET || !DATASET.byLang) return [];
  const requestTokens = tokenize(request);
  if (!requestTokens.length) return [];
  const pool = (lang && DATASET.byLang[lang] && DATASET.byLang[lang].length >= k)
    ? DATASET.byLang[lang]
    : Object.values(DATASET.byLang).flat();
  return pool
    .map((ex) => ({ ex, score: overlapScore(requestTokens, ex) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((s) => s.ex);
}

/**
 * ctx: { prompt, lang, fileName, currentCode (optional, for "add to this file"
 *        style requests), maxCodeChars (default 4000), maxExamples (default 3),
 *        allowActions (optional) }
 * Returns a chat `messages` array for ai.chat(). Pure/testable.
 */
function buildGenerateMessages(ctx) {
  const lang = (ctx.lang || '').trim().toLowerCase() || 'the most suitable language for the task';
  const examples = retrieve(ctx.prompt, ctx.lang, ctx.maxExamples == null ? 3 : ctx.maxExamples);
  const cap = ctx.maxCodeChars == null ? 4000 : ctx.maxCodeChars;
  const current = ctx.currentCode && ctx.currentCode.length > cap ? `${ctx.currentCode.slice(0, cap)}\n... (truncated)` : ctx.currentCode;

  const system = [
    "You are CodeSec's code-generation assistant, running on-device.",
    'Write complete, correct, idiomatic, production-quality code for the request below.',
    'Security is part of correctness, not an afterthought: never hardcode secrets, use parameterized queries, avoid shell=True/eval/unsafe deserialization, validate untrusted input, and use a CSPRNG where randomness matters. Prefer the secure option by default even if the request does not mention security.',
    'Reply with exactly one fenced code block containing the complete code, then a short "Notes" section (2-4 bullet points) explaining key decisions or anything the caller must still configure (e.g. "set DATABASE_URL in your environment"). Do not include a fenced block for anything but the final code.',
    ctx.allowActions ? `\n\n${agent.actionInstructions()}` : '',
  ].join(' ');

  const parts = [`Write this in ${lang}:`, '', ctx.prompt.trim()];
  if (ctx.fileName) parts.push('', `Target file: ${ctx.fileName}`);
  if (current) parts.push('', 'The file currently contains (extend/modify it coherently, do not discard unrelated parts unless asked):', '```' + (ctx.lang || ''), current.replace(/```/g, "'''"), '```');
  if (examples.length) {
    parts.push('', `Reference examples of the style/quality expected (from ${DATASET.source}; do not copy verbatim, adapt the ideas to the actual request):`);
    for (const ex of examples) {
      parts.push('', `### Example: ${ex.prompt.slice(0, 200)}`, '```', ex.code.replace(/```/g, "'''"), '```');
    }
  }
  if (ctx.training) parts.push('', ctx.training);
  return [{ role: 'system', content: system }, { role: 'user', content: parts.join('\n') }];
}

/** Pulls the first fenced code block and the language tag out of the model's reply, if present. */
function extractCode(markdown) {
  const m = /```([^\n`]*)\n([\s\S]*?)```/.exec(markdown || '');
  if (!m) return { code: (markdown || '').trim(), lang: '' };
  return { lang: m[1].trim(), code: m[2].replace(/\s+$/, '') };
}

/**
 * ctx: { prompt, lang (optional overall stack/language hint), maxFiles (default 12) }
 * Returns a chat `messages` array for a multi-file scaffold request. Pure/testable.
 */
function buildScaffoldMessages(ctx) {
  const maxFiles = ctx.maxFiles == null ? 12 : ctx.maxFiles;
  const examples = retrieve(ctx.prompt, ctx.lang, ctx.maxExamples == null ? 2 : ctx.maxExamples);

  const system = [
    "You are CodeSec's project-scaffolding assistant, running on-device.",
    `Design a minimal, working set of files for the request below (at most ${maxFiles} files — fewer is fine, prefer the smallest set that actually works).`,
    'Security is part of correctness, not an afterthought: never hardcode secrets, use parameterized queries, avoid shell=True/eval/unsafe deserialization, validate untrusted input, and use a CSPRNG where randomness matters. Prefer the secure option by default even if the request does not mention security.',
    'Reply with one block per file, in exactly this form, and nothing else before, between or after the blocks except the final Notes section:',
    '### FILE: relative/path/to/file.ext',
    '```<language>',
    '<complete file contents>',
    '```',
    'Use relative paths (no leading "/" or drive letter). Every file must be complete and consistent with the others (matching imports, names, ports). After the last file, add "## Notes" with 2-5 bullets on what to install or run to use it.',
  ].join('\n');

  const parts = [ctx.lang ? `Stack/language: ${ctx.lang}` : null, '', ctx.prompt.trim()].filter((l) => l !== null);
  if (examples.length) {
    parts.push('', `Reference examples of the style/quality expected (from ${DATASET.source}; do not copy verbatim, adapt the ideas):`);
    for (const ex of examples) parts.push('', `### Example: ${ex.prompt.slice(0, 200)}`, '```', ex.code.replace(/```/g, "'''"), '```');
  }
  if (ctx.training) parts.push('', ctx.training);
  return [{ role: 'system', content: system }, { role: 'user', content: parts.join('\n') }];
}

/**
 * Pulls repeated "### FILE: path" + fenced-block pairs out of a scaffold reply.
 * Returns { files: [{ path, lang, code }], notes }. Tolerant of a reply with no
 * FILE markers at all (falls back to treating it as a single untitled file).
 */
function extractFiles(markdown) {
  const text = markdown || '';
  const re = /###\s*FILE:\s*([^\n`]+?)\s*\n```([^\n`]*)\n([\s\S]*?)```/g;
  const files = [];
  let m;
  let lastEnd = 0;
  while ((m = re.exec(text))) {
    files.push({ path: m[1].trim().replace(/^\.?\/+/, ''), lang: m[2].trim(), code: m[3].replace(/\s+$/, '') });
    lastEnd = re.lastIndex;
  }
  if (!files.length) {
    if (!/```/.test(text)) return { files: [], notes: '' };
    const only = extractCode(text);
    return { files: only.code ? [{ path: '', lang: only.lang, code: only.code }] : [], notes: '' };
  }
  const notes = text.slice(lastEnd).trim();
  return { files, notes };
}

/**
 * A standalone, bounded reference block for baking code-generation capability
 * into a Modelfile's default SYSTEM prompt — unlike buildGenerateMessages(),
 * which retrieves a few examples per actual request, this takes one short
 * example per language (up to `perLang`, capped at `maxCodeChars` each) so a
 * model used directly (e.g. `ollama run`, no CodeSec in front of it) still has
 * a taste of real examples without ballooning the prompt. '' if no dataset.
 */
function capabilityBrief(perLang = 1, maxCodeChars = 400) {
  const lines = [
    '# Code generation',
    "Beyond finding and fixing vulnerabilities, you also write new code on request, like an IDE's code-generation assistant.",
    'Write complete, correct, idiomatic code for what is asked. Security is part of correctness: never hardcode secrets, use parameterized queries, avoid shell=True/eval/unsafe deserialization, validate untrusted input, and use a CSPRNG where randomness matters — by default, even if the request does not mention security.',
  ];
  if (DATASET && DATASET.byLang) {
    const langs = Object.keys(DATASET.byLang).sort();
    if (langs.length) {
      lines.push('', `Example style and quality expected (from ${DATASET.source}; adapt ideas, do not copy verbatim):`);
      for (const lang of langs) {
        for (const ex of DATASET.byLang[lang].slice(0, perLang)) {
          const code = ex.code.length > maxCodeChars ? `${ex.code.slice(0, maxCodeChars)}\n...` : ex.code;
          lines.push('', `## ${lang}: ${ex.prompt.slice(0, 150)}`, '```' + lang, code, '```');
        }
      }
    }
  }
  return lines.join('\n');
}

module.exports = {
  retrieve, buildGenerateMessages, extractCode, buildScaffoldMessages, extractFiles, capabilityBrief,
  DATASET_LOADED: !!DATASET,
};
