'use strict';

/**
 * Turns the project map (from project.js) into handoff artifacts for external,
 * user-operated penetration-testing tools: PentAGI and HexStrike AI.
 *
 * This module is pure and dependency-free: it never launches a process, opens a
 * socket or touches the network. The extension does the file I/O and the (opt-in,
 * confirmed) launching of tools the user installed themselves. Nothing here
 * attacks anything; it produces target inventories and briefings.
 *
 * Everything it emits carries an authorization reminder: these targets are for
 * use only against systems you own or have explicit written permission to test.
 */

const AUTH_NOTE =
  'Authorized testing only: use these targets solely against systems you own or have explicit written permission to test.';

/** The base URL targets are built against: an explicit override, else the detected server, else localhost. */
function baseUrl(info, override) {
  if (override && String(override).trim()) return String(override).trim().replace(/\/+$/, '');
  const s = info.server || {};
  return s.port ? `http://localhost:${s.port}` : 'http://localhost';
}

/** The HTTP path of a discovered route, or null if it is not an addressable URL. */
function routePath(route) {
  if (!route || typeof route !== 'string') return null;
  if (route[0] !== '/') return null;        // shortcodes like "[contact_form]" are not routable
  return route.split(' ')[0];               // "/xmlrpc.php (wp.getUsers)" -> "/xmlrpc.php"
}

/** De-duplicated HTTP targets: one per method+URL, carrying params/note/source file. */
function targets(info, override) {
  const b = baseUrl(info, override);
  const seen = new Set();
  const out = [];
  for (const r of info.routes || []) {
    const p = routePath(r.route);
    if (!p) continue;
    const url = b + p;
    const key = `${r.method} ${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, url, params: (r.params || []).slice(), note: r.note || '', file: r.file || '' });
  }
  return out;
}

/** A tool-agnostic, machine-readable inventory of what to test. */
function handoffJson(info, opts = {}) {
  const s = info.server || {};
  return {
    tool: 'CodeProtection',
    note: AUTH_NOTE,
    generatedAt: opts.now || new Date().toISOString(),
    baseUrl: baseUrl(info, opts.baseUrl),
    server: s.isServer ? { framework: s.framework, port: s.port, live: info.portLive === true } : null,
    wordpress: !!info.wordpress,
    targets: targets(info, opts.baseUrl),
    parameters: (info.params || []).map((p) => p.name),
    dependencies: (info.deps || []).map((d) => ({ name: d.name, version: d.version, ecosystem: d.ecosystem })),
  };
}

/** A prompt to paste into an MCP client (Claude Desktop, Cursor, VS Code) that has HexStrike AI connected. */
function hexstrikeBriefing(info, opts = {}) {
  const data = handoffJson(info, opts);
  const lines = [
    '# HexStrike AI — target briefing',
    '',
    AUTH_NOTE,
    '',
    'Paste this into an MCP client that has the HexStrike AI MCP server connected, then ask it to assess the scope below. HexStrike runs real offensive tooling, so confirm the scope is authorized before you let it act.',
    '',
    `Base URL: ${data.baseUrl}`,
  ];
  if (data.server) lines.push(`Server: ${data.server.framework}, port ${data.server.port}${data.server.live ? ' (listening now)' : ''}.`);
  if (data.wordpress) lines.push('Application: WordPress (REST / AJAX / admin / XML-RPC surfaces are included below).');
  lines.push('', '## Endpoints in scope', '');
  if (data.targets.length) {
    for (const t of data.targets) {
      lines.push(`- ${t.method} ${t.url}${t.params.length ? `  params: ${t.params.join(', ')}` : ''}${t.note ? `  [${t.note}]` : ''}`);
    }
  } else {
    lines.push('- (no HTTP routes detected; start from the base URL and enumerate from there)');
  }
  if (data.parameters.length) {
    lines.push('', '## Request parameters observed in the code', '', data.parameters.join(', '));
  }
  lines.push('', '## Suggested focus', '',
    'Enumerate the endpoints above, test each parameter for injection and authorization flaws, and report each finding with evidence and reproduction steps. Stay strictly within this scope — do not touch any host or path not listed here.');
  return lines.join('\n');
}

/** Task text to drop into a new PentAGI flow. */
function pentagiBrief(info, opts = {}) {
  const data = handoffJson(info, opts);
  const lines = [
    '# PentAGI — flow brief',
    '',
    AUTH_NOTE,
    '',
    'Create a new flow in PentAGI and use the text below as the task. Point PentAGI only at the target named here.',
    '',
    `Target: ${data.baseUrl}`,
  ];
  if (data.server) lines.push(`Server: ${data.server.framework} on port ${data.server.port}.`);
  if (data.wordpress) lines.push('This is a WordPress site; include its REST, AJAX, admin and XML-RPC surfaces.');
  lines.push('', 'Scope — assess these endpoints and nothing else:');
  if (data.targets.length) {
    for (const t of data.targets) lines.push(`- ${t.method} ${t.url}${t.params.length ? ` (params: ${t.params.join(', ')})` : ''}`);
  } else {
    lines.push('- Start from the base URL and enumerate from there.');
  }
  lines.push('',
    'Goal: identify and verify web vulnerabilities on the in-scope endpoints, then produce a report with clear reproduction steps. Remain within scope at all times.');
  return lines.join('\n');
}

/** A single readable page summarising the handoff, for preview in the editor. */
function handoffMarkdown(info, opts = {}) {
  const data = handoffJson(info, opts);
  const out = [
    '# Pentest handoff',
    '',
    `> ${AUTH_NOTE}`,
    '',
    `Base URL: \`${data.baseUrl}\`${data.server ? ` — ${data.server.framework}, port ${data.server.port}${data.server.live ? ' (live)' : ''}` : ' — no HTTP server detected'}`,
    '',
    `## Endpoints (${data.targets.length})`,
    '',
  ];
  out.push(data.targets.length
    ? data.targets.map((t) => `- \`${t.method} ${t.url}\`${t.params.length ? ` — params: ${t.params.join(', ')}` : ''}${t.note ? ` [${t.note}]` : ''}`).join('\n')
    : 'None detected.');
  if (data.parameters.length) out.push('', `## Request parameters (${data.parameters.length})`, '', data.parameters.map((p) => `\`${p}\``).join(', '));
  out.push('', '## Hand off to', '',
    '- **PentAGI** — see the generated flow brief; run PentAGI as its own service and paste the brief as the task.',
    '- **HexStrike AI** — see the generated MCP briefing; connect its MCP server to your client and paste the briefing.',
    '',
    'Both are separate tools you install and operate yourself. This extension only prepares the inventory above and (optionally) starts a tool you configured.');
  return out.join('\n');
}

/** All handoff artifacts at once. */
function buildHandoff(info, opts = {}) {
  return {
    json: handoffJson(info, opts),
    hexstrike: hexstrikeBriefing(info, opts),
    pentagi: pentagiBrief(info, opts),
    markdown: handoffMarkdown(info, opts),
  };
}

module.exports = { AUTH_NOTE, baseUrl, routePath, targets, handoffJson, hexstrikeBriefing, pentagiBrief, handoffMarkdown, buildHandoff };
