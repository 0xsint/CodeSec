'use strict';
// Writes data for the C# version: the default settings, and the rules with their text, patterns, examples and `when`. The tests that are code are in Rules.cs.
const fs = require('fs');
const path = require('path');
const { RULES } = require('../engine/rules');
const EXPLOITS = require('../engine/exploits.json');

const to = path.join(__dirname, '..', 'csharp', 'CodeSec.Core', 'Data');
const re = (r) => r && { source: r.source, flags: r.flags };
const at = (list) => list && list.map(([where, r]) => ({ where: where === 'call' ? -1 : where, ...re(r) }));
const rules = RULES.map(({ id, title, severity, cwe, langs, calls, methods, statement, pattern, view, redact, why, fix, exploit, bad, good, more, when }) => ({
  id, title, severity, cwe, langs, calls, methods, statement: re(statement), pattern: re(pattern), view, redact, why, fix, exploit: exploit || EXPLOITS[id], bad, good, more,
  when: when && { ...when, arg: when.arg === undefined ? undefined : when.arg === 'all' ? [] : [].concat(when.arg), has: at(when.has), lacks: at(when.lacks), file: re(when.file), without: re(when.without), line: re(when.line) },
}));
fs.writeFileSync(path.join(to, 'rules.json'), `${JSON.stringify(rules, null, 1)}\n`);

// Vix: her prompts, one for each mix of what she may do. "{notes}" stands for her notes.
const { texts } = require('../vix');
const tools = require('../vix-tools');
const check = require('../vix-check');
const { workWith, patterns, EXAMPLE, ...plain } = texts;
const prompts = {};
for (const sound of [false, true]) for (const web of [false, true]) for (const notes of [false, true]) prompts[[sound && 'sound', web && 'web', notes && 'notes'].filter(Boolean).join(' ')] = workWith({ sound, web, notes: notes ? ['{notes}'] : [] });
fs.writeFileSync(path.join(to, 'vix.json'), `${JSON.stringify({
  texts: plain, prompts, example: EXAMPLE, how: tools.HOW, sounds: tools.SOUNDS, needed: Object.fromEntries(Object.entries(tools.TOOLS).map(([name, [args]]) => [name, args])),
  python: check.PY, globals: [...new Set([...check.GLOBALS, ...Object.getOwnPropertyNames(globalThis), ...Object.getOwnPropertyNames(Object.prototype)])].sort(),
  patterns: Object.fromEntries(Object.entries({ ...patterns, LEFT_OUT: tools.LEFT_OUT }).map(([name, r]) => [name, re(r)])),
}, null, 1)}\n`);
const web = require('../web').webInstructions(new Date(0)).replace('1970-01-01', '{today}');
fs.writeFileSync(path.join(to, 'texts.json'), `${JSON.stringify({ techniques: require('../engine/knowledge').techniques(), actions: require('../engine/agent').actionInstructions(), web }, null, 1)}\n`);
// Some are only in the C# version. Those stay as they are.
const { DEFAULTS } = require('../settings');
const now = JSON.parse(fs.readFileSync(path.join(to, 'settings.json'), 'utf8'));
const own = (all, known) => Object.fromEntries(Object.entries(all).map(([k, v]) => (!(k in known) ? [k, v] : v && typeof v === 'object' && !Array.isArray(v) ? [k, own(v, known[k])] : null)).filter((e) => e && !(e[1] && typeof e[1] === 'object' && !Array.isArray(e[1]) && !Object.keys(e[1]).length)));
const merge = (a, b) => { const r = { ...a }; for (const [k, v] of Object.entries(b)) r[k] = k in r && r[k] && typeof r[k] === 'object' && !Array.isArray(r[k]) ? merge(r[k], v) : v; return r; };
fs.writeFileSync(path.join(to, 'settings.json'), `${JSON.stringify(merge(DEFAULTS, own(now, DEFAULTS)), null, 1)}\n`);
console.log(`${rules.length} rules, ${rules.reduce((n, r) => n + 1 + r.more.length, 0)} pairs of examples`);
