'use strict';

/**
 * Checks dependencies against the public OSV.dev vulnerability database.
 * This is the one feature that uses the network: it sends package names and
 * versions (never your source) to api.osv.dev, and only when the user runs it.
 * The parsing is pure and tested; queryOsv does the requests.
 */

const DEFAULT_ENDPOINT = 'https://api.osv.dev';

/** OSV wants specific ecosystem spellings; project.js already uses them. */
function normalizeEcosystem(e) {
  const map = { npm: 'npm', Packagist: 'Packagist', PyPI: 'PyPI', Go: 'Go', 'crates.io': 'crates.io', RubyGems: 'RubyGems' };
  return map[e] || e;
}

/** Only deps with a concrete version can be matched exactly. */
function queryableDeps(deps) {
  return deps.filter((d) => d.name && d.version);
}

function buildBatchQuery(deps) {
  return { queries: queryableDeps(deps).map((d) => ({ package: { name: d.name, ecosystem: normalizeEcosystem(d.ecosystem) }, version: d.version })) };
}

/** Pairs each batch result with its dep (results are returned in query order). */
function parseBatch(json, deps) {
  const q = queryableDeps(deps);
  const results = (json && json.results) || [];
  const hits = [];
  results.forEach((r, i) => {
    const vulns = (r && r.vulns) || [];
    if (vulns.length && q[i]) hits.push({ ...q[i], vulns: vulns.map((v) => ({ id: v.id, modified: v.modified })) });
  });
  return hits;
}

/** Pulls a one-line summary and the first fixed version out of a full OSV record. */
function summarizeVuln(vuln) {
  const summary = vuln.summary || (vuln.details ? `${vuln.details.slice(0, 200)}${vuln.details.length > 200 ? '…' : ''}` : '');
  let fixed = null;
  for (const a of vuln.affected || []) {
    for (const range of a.ranges || []) {
      for (const ev of range.events || []) if (ev.fixed) { fixed = ev.fixed; break; }
      if (fixed) break;
    }
    if (fixed) break;
  }
  const aliases = (vuln.aliases || []).filter((x) => /^CVE-/.test(x));
  return { id: vuln.id, cve: aliases[0] || (/^CVE-/.test(vuln.id) ? vuln.id : null), summary, fixed, severity: severityOf(vuln) };
}

function severityOf(vuln) {
  const s = (vuln.severity || [])[0];
  if (s && s.score) return s.score;
  const db = vuln.database_specific && vuln.database_specific.severity;
  return db || null;
}

async function postJson(doFetch, url, body, signal) {
  const res = await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new Error(`OSV returned HTTP ${res.status}`);
  return res.json();
}

/**
 * Queries OSV for the given deps. Returns
 *   [{ name, version, ecosystem, vulns: [{ id, cve, summary, fixed, severity }] }]
 * Sends only names and versions. opts: { fetchImpl, endpoint, signal, maxDetails }
 */
async function queryOsv(deps, opts = {}) {
  const doFetch = opts.fetchImpl || globalThis.fetch;
  if (!doFetch) throw new Error('fetch is not available in this runtime');
  const endpoint = (opts.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');
  const query = buildBatchQuery(deps);
  if (!query.queries.length) return [];
  let batch;
  try {
    batch = await postJson(doFetch, `${endpoint}/v1/querybatch`, query, opts.signal);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error(/fetch failed|ECONNREFUSED|network|ENOTFOUND/i.test(String(err.message))
      ? 'Could not reach api.osv.dev. Check your connection, or turn the online CVE check back off.'
      : `OSV error: ${err.message}`);
  }
  const hits = parseBatch(batch, deps);

  // Fetch full records for a capped number of ids to add summaries and fixes.
  const maxDetails = opts.maxDetails == null ? 60 : opts.maxDetails;
  const ids = [];
  for (const h of hits) for (const v of h.vulns) if (ids.length < maxDetails) ids.push(v.id);
  const details = new Map();
  await Promise.all([...new Set(ids)].map(async (id) => {
    try {
      const res = await doFetch(`${endpoint}/v1/vulns/${encodeURIComponent(id)}`, { signal: opts.signal });
      if (res.ok) details.set(id, summarizeVuln(await res.json()));
    } catch { /* leave this one as id-only */ }
  }));

  return hits.map((h) => ({
    name: h.name, version: h.version, ecosystem: h.ecosystem,
    vulns: h.vulns.map((v) => details.get(v.id) || { id: v.id, cve: /^CVE-/.test(v.id) ? v.id : null, summary: '', fixed: null, severity: null }),
  }));
}

/** Markdown report of the OSV results. */
function toMarkdown(results, scanned) {
  const total = results.reduce((n, r) => n + r.vulns.length, 0);
  const out = ['# Dependency CVE check (OSV.dev)', '',
    `Checked ${scanned} dependency(ies) with a known version. ${results.length} affected, ${total} advisory(ies).`,
    '', '_Versions come from your manifests, not a lockfile, so matches are approximate. Confirm each against your installed version._', ''];
  if (!results.length) { out.push('No known advisories for the versions checked. (This is not a guarantee.)'); return out.join('\n'); }
  for (const r of results) {
    out.push(`## ${r.name} @ ${r.version} (${r.ecosystem})`, '');
    for (const v of r.vulns) {
      const id = v.cve && v.cve !== v.id ? `${v.id} / ${v.cve}` : v.id;
      out.push(`- **[${id}](https://osv.dev/vulnerability/${encodeURIComponent(v.id)})**${v.severity ? ` — severity ${v.severity}` : ''}`);
      if (v.summary) out.push(`  - ${v.summary}`);
      out.push(`  - ${v.fixed ? `Fixed in ${v.fixed}` : 'No fixed version listed'}`);
    }
    out.push('');
  }
  return out.join('\n');
}

module.exports = { DEFAULT_ENDPOINT, normalizeEcosystem, queryableDeps, buildBatchQuery, parseBatch, summarizeVuln, queryOsv, toMarkdown };
