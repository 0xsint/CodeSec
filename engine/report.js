'use strict';

const { RULES } = require('./rules');
const POCS = require('./pocs.json');
const EXPLOITS = require('./exploits.json');
const { version } = require('../package.json');

const ORDER = ['critical', 'high', 'medium', 'low'];
const cweUrl = (n) => `https://cwe.mitre.org/data/definitions/${n}.html`;

/** `results` is [{ file, findings }] with file paths relative to the scan root. */
function toMarkdown(results) {
  const all = results.flatMap((r) => r.findings.map((f) => ({ ...f, file: r.file })));
  const out = ['# CodeProtection report', '', `${all.length} finding(s) in ${results.filter((r) => r.findings.length).length} file(s).`, ''];
  if (all.length) {
    out.push('| Severity | Count |', '| --- | --- |');
    for (const s of ORDER) out.push(`| ${s} | ${all.filter((f) => f.severity === s).length} |`);
    out.push('');
  }
  out.push('Findings come from pattern matching and need human review. A clean report does not prove the code is safe.', '');
  for (const s of ORDER) {
    const group = all.filter((f) => f.severity === s);
    if (!group.length) continue;
    out.push(`## ${s[0].toUpperCase()}${s.slice(1)}`, '');
    for (const f of group) {
      const longest = Math.max(2, ...(f.snippet.match(/`+/g) || []).map((x) => x.length));
      const fence = '`'.repeat(longest + 1);
      out.push(`### ${f.title} - ${f.file}:${f.line + 1}`, '', `${f.ruleId}, [CWE-${f.cwe}](${cweUrl(f.cwe)})`, '');
      out.push(fence, f.snippet, fence, '');
      out.push(`- Why: ${f.why}`);
      if (f.sourceLine !== undefined) out.push(`- User input enters at line ${f.sourceLine + 1}`);
      out.push(`- Fix: ${f.advice}`, '');
    }
  }
  return out.join('\n');
}

/** SARIF 2.1.0, understood by GitHub code scanning and most CI tools. */
function toSarif(results) {
  const level = { critical: 'error', high: 'error', medium: 'warning', low: 'note' };
  const score = { critical: '9.5', high: '8.0', medium: '5.5', low: '2.0' };
  return JSON.stringify({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'CodeProtection', version,
          rules: RULES.map((r) => ({
            id: r.id, name: r.title,
            shortDescription: { text: r.title },
            fullDescription: { text: `${r.why} ${r.fix}` },
            helpUri: cweUrl(r.cwe),
            properties: { tags: ['security', `external/cwe/cwe-${String(r.cwe).padStart(3, '0')}`], 'security-severity': score[r.severity] },
          })),
        },
      },
      results: results.flatMap(({ file, findings }) => findings.map((f) => ({
        ruleId: f.ruleId, level: level[f.severity],
        message: { text: `${f.title}: ${f.why} Fix: ${f.advice}` },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: file.split(/[\\/]/).map(encodeURIComponent).join('/') },
            region: { startLine: f.line + 1, startColumn: f.col + 1, endLine: f.endLine + 1, endColumn: f.endCol + 1 },
          },
        }],
      }))),
    }],
  }, null, 2);
}

/** Rules for several languages have examples in more than the first one. */
const langOf = (code, usual) => (usual !== 'php' || /^<\?|^-----/.test(code) ? usual : /;\s*$|^const /m.test(code) ? 'js' : 'python');

function explainRule(id) {
  const r = RULES.find((x) => x.id === id);
  if (!r) return `Unknown rule ${id}`;
  const fence = '```';
  const lang = { php: 'php', javascript: 'js', python: 'python', c: 'c' }[r.langs[0]] || '';
  return [
    `# ${r.title}`, '', `**${r.id}** | ${r.severity} | [CWE-${r.cwe}](${cweUrl(r.cwe)})`, '',
    '## Why it matters', '', r.why[0].toUpperCase() + r.why.slice(1), '',
    '## How it could be exploited', '', r.exploit || EXPLOITS[r.id] || '_No exploitation notes for this rule yet._', '',
    '## How to fix it', '', r.fix, '',
    '## Vulnerable', '', fence + lang, r.bad, fence, '',
    ...(POCS[r.id] ? ['## Proof of concept (Python)', '',
      'Run this only against software you own or are authorized to test. It shows how the weakness above would be reached, against a local placeholder target.', '',
      fence + 'python', POCS[r.id], fence, ''] : []),
    '## Safer', '', fence + lang, r.good, fence, '',
    ...r.more.flatMap((x, i) => [`## Example ${i + 2}`, '', 'Vulnerable:', '', fence + langOf(x.bad, lang), x.bad, fence, '', 'Safer:', '', fence + langOf(x.good, lang), x.good, fence, '']),
    '## False alarm?', '',
    `Put \`codeprotection-ignore-next-line ${r.id}\` in a comment above the line, or add \`${r.id}\` to the \`codeprotection.disabledRules\` setting.`, '',
  ].join('\n');
}

module.exports = { toMarkdown, toSarif, explainRule, cweUrl };
