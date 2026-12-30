'use strict';

/**
 * A compact security knowledge base assembled from CodeProtection's own rule
 * catalogue (src/rules.js) and exploitation notes (src/exploits.json). It grounds
 * the on-device security chat in the same corpus the scanner uses, so the model
 * reasons from concrete, consistent definitions rather than its own recall.
 *
 * This is the realistic, on-device meaning of "train the AI on security": not
 * re-weighting the model, but giving it a reliable security reference as context.
 * Pure and dependency-free (no VS Code, no network).
 */

const { RULES } = require('./rules');
const EXPLOITS = require('./exploits.json');

// Distilled from the CyberNative/Code_Vulnerability_Security_DPO dataset (secure vs
// insecure code preference pairs). Optional: absent is fine.
let DATASET = null;
try { DATASET = require('./dataset-lessons.json'); } catch { DATASET = null; }

const byId = new Map(RULES.map((r) => [r.id, r]));

/** One line per rule: id, title, CWE, severity. The whole taxonomy, cheaply. */
function catalog() {
  return RULES.map((r) => `- ${r.id} ${r.title} (CWE-${r.cwe}, ${r.severity})`).join('\n');
}

/** Full knowledge for specific rule ids: definition, fix direction, exploitation. */
function knowledgeFor(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids || []) {
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    const r = byId.get(id);
    const parts = [`### ${r.id} — ${r.title} (CWE-${r.cwe}, ${r.severity})`];
    if (r.why) parts.push(`Why it is a risk: ${r.why}`);
    if (r.fix) parts.push(`How to fix: ${r.fix}`);
    const exploit = EXPLOITS[id] || (byId.get(id) || {}).exploit;
    if (exploit) parts.push(`How it is exploited: ${exploit}`);
    out.push(parts.join('\n'));
  }
  return out.join('\n\n');
}

/**
 * How the covered vulnerability classes are actually exploited and how common
 * input filters / WAF rules are bypassed to PROVE a flaw exists. Scoped to
 * authorized testing: finding and fixing bugs on systems the user owns or may
 * test — not evading defenders and not attacking third parties.
 */
const TECHNIQUES = `# Exploitation & input-filter bypass techniques (authorized testing only)
These confirm and demonstrate the classes above against systems you own or are explicitly authorized to test. The "bypass" notes are for getting a benign proof past naive input filters/WAFs so the bug is provable, then fixed — not for hiding activity from defenders.

## SQL injection (CWE-89)
Confirm with a boolean pair (' AND '1'='1 vs '1'='2) or time-based (SLEEP/pg_sleep) when there is no visible output; extract with UNION SELECT matched to the column count/types; enumerate from information_schema. Filter/WAF bypass: inline comments /**/ for spaces, case toggling, URL / double-URL / hex encoding, whitespace variants (%0a, %09), keyword splitting. sqlmap automates this (--technique, --tamper). Fix: parameterized queries / prepared statements.

## Cross-site scripting (CWE-79)
Reflected/stored: a context-appropriate payload (<script>, or break out of an attribute with "><svg onload=...>). DOM: trace a source (location.hash) to a sink (innerHTML). Bypass: event handlers instead of <script>, SVG/MathML vectors, HTML-entity/JS encoding, mixed case, alternate contexts when < > or quotes are stripped. Fix: contextual output encoding plus a strict CSP.

## Command injection (CWE-78)
Chain with ; | & && newline or $()/backticks; blind-confirm with a timing delay or an out-of-band DNS/HTTP callback. Bypass when spaces/words are filtered: \${IFS}, quoting (w'h'o'ami), concatenation, globbing. Fix: avoid the shell; pass an argv array.

## Path traversal / file inclusion (CWE-22/98)
Climb with ../ and prove with a known file; bypass with URL/double encoding (%2e%2f, %252e), nested ....//, or PHP wrappers (php://filter/convert.base64-encode to read source). Fix: resolve the path and confine it to a base directory; allow-list.

## SSRF (CWE-918)
Aim the server at internal hosts (127.0.0.1, cloud metadata 169.254.169.254, private ranges). Bypass allow-lists via alternate IP encodings (decimal/octal/IPv6-mapped), open redirects, or DNS rebinding. Fix: allow-list egress and resolve-then-validate the final address.

## Insecure deserialization (CWE-502)
Supply crafted serialized data that reaches a gadget chain (PHP object injection; tools like phpggc build chains). Fix: never deserialize untrusted input; use signed, typed formats.

## Unsafe file upload (CWE-434)
Get an executable file past checks with double extensions (.php.jpg), content-type spoofing, magic-byte prefixes, or a dropped .htaccess handler, then request it. Fix: validate server-side, store outside the webroot, randomize names, disable execution.

## Broken access control / auth (CWE-285/639)
IDOR by changing an object id to another user's; forced browsing to undisclosed endpoints; tampering with privilege fields (role=admin); JWT alg=none or weak-secret forgery. Fix: enforce per-object authorization server-side and verify tokens correctly.`;

/** The exploitation/bypass techniques reference. */
function techniques() {
  return TECHNIQUES;
}

// Together with the rest, a file and some history this fits the model's 32768 tokens.
// All lessons would be over 250,000, which some models refuse and others silently cut.
const LESSONS_CHARS = 24000;
const LONGEST_LESSON = 700; // longer ones are whole programs

/** As many lessons as fit, taking turns between the languages (and codegen) so that each has some. */
function fitLessons(groups, maxChars) {
  const queues = groups.map((items) => items.filter((v) => v.length <= LONGEST_LESSON));
  const kept = groups.map(() => []);
  let left = maxChars;
  for (let turn = 0, some = true; some; turn++) {
    some = false;
    queues.forEach((items, i) => {
      if (turn >= items.length) return;
      some = true;
      if (items[turn].length + 3 > left) return;
      kept[i].push(items[turn]);
      left -= items[turn].length + 3;
    });
  }
  return kept;
}

/** Real-world vulnerability and coding lessons distilled from the training corpora (or '' if absent); all, or up to maxChars of them. */
function datasetLessons(maxChars = Infinity) {
  if (!DATASET) return '';
  const lines = [
    `# Real-world vulnerability patterns (from ${DATASET.source}, ${DATASET.count} patterns)`,
    'Each is a known-bad pattern seen in real code. Recognise it, flag it, and prefer the secure alternative.',
  ];
  let codegen = Array.isArray(DATASET.codegen) ? DATASET.codegen : [];
  let byLang = Object.entries(DATASET.byLang || {});
  if (maxChars !== Infinity) {
    const [first, ...others] = fitLessons([codegen, ...byLang.map(([, items]) => items)], maxChars);
    codegen = first;
    byLang = byLang.map(([lang], i) => [lang, others[i]]).filter(([, items]) => items.length);
  }
  if (codegen.length) {
    lines.push('', '## Codegen lessons (from semran1/yulan-codegen)');
    for (const v of codegen) lines.push(`- ${v}`);
  }
  for (const [lang, items] of byLang) {
    lines.push('', `## ${lang}`);
    for (const v of items) lines.push(`- ${v}`);
  }
  return lines.join('\n');
}

/** General coding guidance imported from all_rows.json (or '' if absent). */
function codingGuidance() {
  const g = DATASET && DATASET.guidance;
  if (!g || !g.items || !g.items.length) return '';
  return [`# Coding guidance (from ${g.source})`, g.planNote, ...g.items.map((v) => `- ${v}`)].join('\n');
}

/**
 * A grounding block for the chat: detailed knowledge for the rules in play (the
 * current file's findings), the compact catalogue of everything else, and the
 * exploitation/bypass techniques reference.
 * `activeIds` are the rule ids to expand in full.
 */
function securityBrief(activeIds = []) {
  const active = [...new Set(activeIds)].filter((id) => byId.has(id));
  const blocks = ['# Security knowledge (CodeProtection rule corpus)'];
  if (active.length) blocks.push('## Rules relevant to the current file', knowledgeFor(active));
  const lessons = datasetLessons(LESSONS_CHARS);
  if (lessons) blocks.push(lessons);
  blocks.push('## Full rule catalogue', catalog());
  blocks.push(TECHNIQUES);
  const guidance = codingGuidance();
  if (guidance) blocks.push(guidance);
  return blocks.join('\n\n');
}

/** A standalone system prompt for baking a security-focused local model (Ollama Modelfile). */
function systemPrompt() {
  return [
    'You are a security engineering assistant specialised in finding, explaining, exploiting (for authorized testing) and fixing software vulnerabilities.',
    'You reason from the CWE taxonomy and concrete code. When asked, you write minimal proof-of-concept exploits against local or placeholder targets and always follow them with the fix.',
    'Only ever assist with systems the user owns or is explicitly authorized to test.',
    '',
    'Reference knowledge:',
    securityBrief(),
  ].join('\n');
}

module.exports = { catalog, knowledgeFor, techniques, datasetLessons, codingGuidance, securityBrief, systemPrompt, RULE_COUNT: RULES.length };
