'use strict';

/**
 * Reads a project's shape from its files so the AI can reason beyond one open
 * file: dependencies, whether it is an HTTP server and on which port, and its
 * routes. Pure and dependency-free - the extension does the file I/O and the
 * actual port probing and passes the bytes in. Each `file` is { path, content }.
 */

const MANIFESTS = {
  'package.json': 'npm', 'composer.json': 'Packagist', 'requirements.txt': 'PyPI',
  'go.mod': 'Go', 'Cargo.toml': 'crates.io', 'Gemfile': 'RubyGems',
};

const base = (p) => p.split(/[\\/]/).pop();

/** Keeps a concrete version, or null for a range/wildcard we cannot match exactly. */
function cleanVersion(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^[\^~>=<!\s]+/, '').replace(/\.\*$/, '');
  if (!/^\d+(?:\.\d+)*[\w.+-]*$/.test(s)) return null;
  if (/[\s,|*xX<>]/.test(s)) return null;
  return s;
}

function parseManifest(file) {
  const name = base(file.path);
  const eco = MANIFESTS[name];
  const deps = [];
  const add = (dep, ver) => { if (dep) deps.push({ name: dep, version: cleanVersion(ver), ecosystem: eco, manifest: name }); };
  try {
    if (name === 'package.json') {
      const j = JSON.parse(file.content);
      for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        for (const [k, v] of Object.entries(j[group] || {})) add(k, v);
      }
    } else if (name === 'composer.json') {
      const j = JSON.parse(file.content);
      for (const group of ['require', 'require-dev']) {
        for (const [k, v] of Object.entries(j[group] || {})) if (k.includes('/')) add(k, v);
      }
    } else if (name === 'requirements.txt') {
      for (const raw of file.content.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, '').trim();
        const m = /^([A-Za-z0-9._-]+)\s*(?:[=<>!~]=?\s*([0-9][\w.]*))?/.exec(line);
        if (m) add(m[1], m[2]);
      }
    } else if (name === 'Cargo.toml') {
      const section = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(file.content);
      if (section) {
        for (const m of section[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/gm)) add(m[1], m[2] || m[3]);
      }
    } else if (name === 'go.mod') {
      for (const m of file.content.matchAll(/^\s*(?:require\s+)?([\w./-]+\.[\w./-]+)\s+v([\w.+-]+)/gm)) add(m[1], m[2]);
    } else if (name === 'Gemfile') {
      for (const m of file.content.matchAll(/gem\s+['"]([^'"]+)['"](?:\s*,\s*['"][~>=<\s]*([0-9][\w.]*)['"])?/g)) add(m[1], m[2]);
    }
  } catch { /* unparseable manifest: skip it */ }
  return deps;
}

function parseManifests(files) {
  const deps = [];
  const manifests = [];
  for (const f of files) {
    if (!MANIFESTS[base(f.path)]) continue;
    manifests.push(f.path);
    deps.push(...parseManifest(f));
  }
  // De-duplicate by ecosystem+name+version.
  const seen = new Set();
  const unique = deps.filter((d) => { const k = `${d.ecosystem}|${d.name}|${d.version}`; return seen.has(k) ? false : seen.add(k); });
  return { deps: unique, manifests };
}

const SERVER_SIGNS = [
  { framework: 'Express (Node)', port: /\b(?:app|server)\.listen\(\s*(\d{2,5})/, test: /require\(\s*['"]express['"]|from\s+['"]express['"]/, defaultPort: 3000 },
  { framework: 'Node http', port: /\.listen\(\s*(\d{2,5})/, test: /createServer\s*\(|require\(\s*['"]https?['"]/, defaultPort: 3000 },
  { framework: 'Flask', port: /\.run\([^)]*\bport\s*=\s*(\d{2,5})/, test: /from\s+flask\s+import|Flask\s*\(__name__/, defaultPort: 5000 },
  { framework: 'Django', port: /runserver\D*(\d{2,5})/, test: /django|manage\.py|INSTALLED_APPS/, defaultPort: 8000 },
  { framework: 'FastAPI / Uvicorn', port: /uvicorn[^)]*\bport\s*=\s*(\d{2,5})|--port\D*(\d{2,5})/, test: /FastAPI\s*\(|import\s+uvicorn/, defaultPort: 8000 },
  { framework: 'PHP built-in server', port: /php\s+-S\s+[\w.]+:(\d{2,5})/, test: /php\s+-S\s/, defaultPort: 8000 },
];

/** Decides whether the project serves HTTP and on what port, from source + scripts. */
function detectServer(files) {
  const evidence = [];
  let best = null;
  for (const f of files) {
    const c = f.content;
    for (const sign of SERVER_SIGNS) {
      if (!sign.test.test(c)) continue;
      const pm = sign.port.exec(c);
      const port = pm ? Number(pm[1] || pm[2]) : null;
      evidence.push(`${sign.framework} in ${base(f.path)}${port ? ` (port ${port})` : ''}`);
      if (!best || (port && !best.port)) best = { framework: sign.framework, port: port || sign.defaultPort, portKnown: !!port };
    }
  }
  // package.json "start" script may name the port too.
  const pkg = files.find((f) => base(f.path) === 'package.json');
  if (pkg) {
    const m = /PORT\s*[:=]\s*(\d{2,5})|--port\D*(\d{2,5})/.exec(pkg.content);
    if (m && best && !best.portKnown) { best.port = Number(m[1] || m[2]); best.portKnown = true; }
  }
  return { isServer: !!best, framework: best && best.framework, port: best && best.port, portKnown: !!(best && best.portKnown), evidence: evidence.slice(0, 12) };
}

const ROUTE_RES = [
  /\b(?:app|router)\.(get|post|put|delete|patch|all)\(\s*['"`]([^'"`]+)/gi,
  /@(?:app|bp|router)\.route\(\s*['"]([^'"]+)['"]/g,
  /@\w+\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)/gi,
  /Route::(get|post|put|delete|patch|any)\(\s*['"]([^'"]+)/gi,
];

/** Slices from the '(' at `open` to its matching ')', respecting quotes. */
function sliceCall(text, open, max = 4000) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < Math.min(text.length, open + max); i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1, Math.min(text.length, open + max));
}

/** Slices from the '{' at `open` to its matching '}', respecting quotes. */
function sliceBrace(text, open, max = 8000) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < Math.min(text.length, open + max); i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1, Math.min(text.length, open + max));
}

function splitArgs(inner) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { args.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  args.push(inner.slice(start).trim());
  return args;
}

const literal = (s) => { const m = /^\s*['"]([^'"]*)['"]/.exec(s || ''); return m ? m[1] : null; };

const WP_METHOD = { READABLE: 'GET', CREATABLE: 'POST', EDITABLE: 'POST', DELETABLE: 'DELETE', ALLMETHODS: 'ANY' };
function parseWpMethods(token) {
  if (!token) return 'ANY';
  const found = new Set();
  for (const m of token.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\b/gi)) found.add(m[1].toUpperCase());
  for (const m of token.matchAll(/\b(READABLE|CREATABLE|EDITABLE|DELETABLE|ALLMETHODS)\b/g)) found.add(WP_METHOD[m[1]]);
  return found.size ? [...found].join('|') : 'ANY';
}

/** The function/method name of an add_action callback: 'cb', 'Class::method', or array($this,'method'). */
function callbackName(arg) {
  if (!arg) return null;
  const s = arg.trim();
  const lit = literal(s);
  if (lit) {
    if (lit.includes('::')) return lit.split('::').pop();
    if (/^\w+$/.test(lit)) return lit;
  }
  const arr = [...s.matchAll(/['"](\w+)['"]/g)].map((x) => x[1]);
  return arr.length ? arr[arr.length - 1] : null;
}

/** Request parameters a named handler reads from $_GET/$_POST/$_REQUEST (same file). */
function superglobalParams(content, cb) {
  if (!cb || !/^\w+$/.test(cb)) return [];
  const m = new RegExp(`function\\s+${cb}\\s*\\(`).exec(content);
  if (!m) return [];
  const open = content.indexOf('{', m.index + m[0].length);
  if (open < 0) return [];
  const body = sliceBrace(content, open);
  const names = new Set();
  for (const mm of body.matchAll(/\$_(?:GET|POST|REQUEST)\s*\[\s*['"](\w+)['"]/g)) names.add(mm[1]);
  for (const mm of body.matchAll(/filter_input\s*\(\s*INPUT_(?:GET|POST|REQUEST)\s*,\s*['"](\w+)['"]/g)) names.add(mm[1]);
  return [...names];
}

/** Finds WordPress REST routes, AJAX actions and admin pages, with their parameters. */
function wordpressRoutes(content) {
  const out = [];
  const join = (ns, r) => `/wp-json/${ns}`.replace(/\/+$/, '') + (r.startsWith('/') ? r : `/${r}`);
  for (const m of content.matchAll(/register_rest_route\s*\(/g)) {
    const call = sliceCall(content, m.index + m[0].length - 1);
    const args = splitArgs(call);
    const ns = literal(args[0]);
    const route = literal(args[1]);
    if (!ns || route == null) continue;
    const methods = parseWpMethods((/['"]methods['"]\s*=>\s*([^,]+?)(?:,\s*['"]|$)/.exec(call) || [])[1]);
    const captures = [...route.matchAll(/\(\?P?<(\w+)>/g)].map((x) => x[1]);
    const argsBlock = (/['"]args['"]\s*=>\s*(?:array\s*\(|\[)([\s\S]*)$/.exec(call) || [])[1] || '';
    const declared = [...argsBlock.matchAll(/['"](\w+)['"]\s*=>\s*(?:array\s*\(|\[)/g)].map((x) => x[1]);
    out.push({ method: methods, route: join(ns, route), params: [...new Set([...captures, ...declared])], note: 'REST' });
  }
  const ajax = new Map();
  for (const m of content.matchAll(/add_action\s*\(/g)) {
    const args = splitArgs(sliceCall(content, m.index + m[0].length - 1));
    const hook = literal(args[0]);
    const hm = hook && /^wp_ajax_(nopriv_)?([\w-]+)$/.exec(hook);
    if (!hm) continue;
    const action = hm[2];
    const prev = ajax.get(action) || { nopriv: false, priv: false, cbs: new Set() };
    prev.nopriv = prev.nopriv || !!hm[1];
    prev.priv = prev.priv || !hm[1];
    const cb = callbackName(args[1]);
    if (cb) prev.cbs.add(cb);
    ajax.set(action, prev);
  }
  for (const [action, who] of ajax) {
    const note = who.nopriv ? (who.priv ? 'AJAX (auth + nopriv)' : 'AJAX (nopriv — unauthenticated)') : 'AJAX (authenticated)';
    const params = new Set(['action']);
    for (const cb of who.cbs) for (const p of superglobalParams(content, cb)) params.add(p);
    out.push({ method: 'POST|GET', route: `/wp-admin/admin-ajax.php?action=${action}`, params: [...params], note });
  }
  for (const m of content.matchAll(/add_(sub)?menu_page\s*\(/g)) {
    const args = splitArgs(sliceCall(content, m.index + m[0].length - 1));
    const slug = literal(args[m[1] ? 4 : 3]);
    if (slug && !/\.php$/.test(slug)) out.push({ method: 'GET', route: `/wp-admin/admin.php?page=${slug}`, params: ['page'], note: 'admin page' });
  }
  for (const m of content.matchAll(/add_shortcode\s*\(\s*['"]([\w-]+)['"]/g)) {
    out.push({ method: 'ANY', route: `[${m[1]}]`, params: [], note: 'shortcode' });
  }
  return out;
}

/** Positional/destructured params a named XML-RPC callback reads from its $args. */
function callbackParams(content, cb) {
  if (!cb || !/^\w+$/.test(cb)) return [];
  const m = new RegExp(`function\\s+${cb}\\s*\\(([^)]*)\\)\\s*\\{`).exec(content);
  if (!m) return [];
  const argName = (/\$(\w+)/.exec(m[1]) || [])[1] || 'args';
  const body = sliceBrace(content, m.index + m[0].length - 1);
  const list = new RegExp(`list\\s*\\(([^)]*)\\)\\s*=\\s*\\$${argName}\\b`).exec(body);
  if (list) {
    const names = list[1].split(',').map((s) => (/\$(\w+)/.exec(s) || [])[1]).filter(Boolean);
    if (names.length) return names;
  }
  const idx = new Set();
  for (const mm of body.matchAll(new RegExp(`\\$${argName}\\s*\\[\\s*(\\d+)\\s*\\]`, 'g'))) idx.add(Number(mm[1]));
  return [...idx].sort((a, b) => a - b).map((i) => `arg${i}`);
}

/** XML-RPC methods registered in a file, reachable at /xmlrpc.php, with their params. */
function xmlrpcMethods(content) {
  if (!/xmlrpc/i.test(content)) return [];
  const disabled = /xmlrpc_enabled[^;]*__return_false/.test(content);
  const note = disabled ? 'XML-RPC (disabled)' : 'XML-RPC';
  const out = [];
  const seen = new Set();
  const add = (name, cb) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ method: 'POST', route: `/xmlrpc.php (${name})`, params: callbackParams(content, cb), note });
  };
  for (const m of content.matchAll(/\$\w+\s*\[\s*['"]([\w.\/-]+)['"]\s*\]\s*=\s*(?:['"]([\w:]+)['"]|array\s*\(\s*\$?\w+\s*,\s*['"](\w+)['"])/g)) add(m[1], m[2] || m[3]);
  for (const m of content.matchAll(/xmlrpc_server_register_method\s*\([^,]+,\s*['"]([\w.]+)['"]\s*,\s*['"](\w+)['"]/g)) add(m[1], m[2]);
  if (/IXR_Server/.test(content)) {
    for (const m of content.matchAll(/['"]([\w]+\.[\w.]+)['"]\s*=>\s*(?:['"](\w+)['"]|array\s*\(\s*\$?\w+\s*,\s*['"](\w+)['"])/g)) add(m[1], m[2] || m[3]);
  }
  return out;
}

const HEADER = (content, field) => {
  const m = new RegExp(`^[ \\t\\/*#@]*${field}\\s*:\\s*(.+)$`, 'im').exec(content.slice(0, 4000));
  return m ? m[1].trim().replace(/\s*\*+\/?\s*$/, '').trim() : null;
};

const pluginSlugOf = (p) => (/wp-content[\/\\]plugins[\/\\]([^/\\]+)/.exec(p) || [])[1];
const themeSlugOf = (p) => (/wp-content[\/\\]themes[\/\\]([^/\\]+)/.exec(p) || [])[1];

/**
 * WordPress plugins and themes. `files` carry content (so headers give the real
 * name/version); `extraPaths` are path-only, so that every plugin/theme directory
 * is listed even when its files were not read - that is, all of them.
 */
function wordpressComponents(files, extraPaths = []) {
  const plugins = new Map();
  const themes = new Map();
  for (const f of files) {
    const name = base(f.path);
    const pluginSlug = pluginSlugOf(f.path);
    const themeSlug = themeSlugOf(f.path);
    if (/\.php$/.test(name) && /^[ \t\/*]*Plugin Name\s*:/im.test(f.content.slice(0, 2000))) {
      const key = pluginSlug || HEADER(f.content, 'Plugin Name');
      plugins.set(key, { name: HEADER(f.content, 'Plugin Name') || key, version: HEADER(f.content, 'Version'), slug: pluginSlug || key, file: f.path });
    } else if (pluginSlug && !plugins.has(pluginSlug)) {
      plugins.set(pluginSlug, { name: pluginSlug, version: null, slug: pluginSlug, file: f.path });
    }
    if (name === 'style.css' && /^[ \t\/*]*Theme Name\s*:/im.test(f.content.slice(0, 2000))) {
      const key = themeSlug || HEADER(f.content, 'Theme Name');
      themes.set(key, { name: HEADER(f.content, 'Theme Name') || key, version: HEADER(f.content, 'Version'), slug: themeSlug || key, file: f.path });
    } else if (themeSlug && !themes.has(themeSlug)) {
      themes.set(themeSlug, { name: themeSlug, version: null, slug: themeSlug, file: f.path });
    }
  }
  // Fill in every remaining directory slug from the path list (no content read).
  for (const p of extraPaths) {
    const pluginSlug = pluginSlugOf(p);
    const themeSlug = themeSlugOf(p);
    if (pluginSlug && !plugins.has(pluginSlug)) plugins.set(pluginSlug, { name: pluginSlug, version: null, slug: pluginSlug, file: p });
    if (themeSlug && !themes.has(themeSlug)) themes.set(themeSlug, { name: themeSlug, version: null, slug: themeSlug, file: p });
  }
  return { plugins: [...plugins.values()], themes: [...themes.values()] };
}

function isWordpress(files) {
  return files.some((f) => /register_rest_route\s*\(|add_action\s*\(\s*['"]wp_ajax|wp-load\.php|WP_REST_|\bwp_enqueue_|wp-config\.php/.test(f.content) || /wp-content|wp-includes/.test(f.path));
}

function extractRoutes(files, cap = 100) {
  const routes = [];
  const seen = new Set();
  const add = (method, route, file, extra = {}) => {
    const key = `${method} ${route}`;
    if (route && !seen.has(key)) { seen.add(key); routes.push({ method, route, file, ...extra }); }
  };
  for (const f of files) {
    for (const re of ROUTE_RES) {
      for (const m of f.content.matchAll(re)) {
        const method = (m[2] ? m[1] : 'ANY').toUpperCase();
        const route = m[2] || m[1];
        if (route && route[0] === '/') add(method, route, base(f.path));
        if (routes.length >= cap) return routes;
      }
    }
    for (const r of wordpressRoutes(f.content).concat(xmlrpcMethods(f.content))) {
      add(r.method, r.route, base(f.path), { params: r.params, note: r.note });
      if (routes.length >= cap) return routes;
    }
  }
  return routes;
}

const PARAM_RES = [
  /\$_(?:GET|POST|REQUEST|COOKIE)\s*\[\s*['"](\w+)['"]/g,          // PHP superglobals
  /\bget_query_var\s*\(\s*['"](\w+)/g,                            // WordPress query vars
  /->get_param\s*\(\s*['"](\w+)/g,                                // WP_REST_Request
  /\breq(?:uest)?\s*\.\s*(?:query|body|params)\s*\.\s*(\w+)/g,     // Express
  /\.(?:query|body|params)\s*\[\s*['"](\w+)['"]\]/g,              // Express bracket
  /\brequest\s*\.\s*(?:args|form|values|GET|POST|json)\s*(?:\.get\(\s*|\[\s*)['"](\w+)/g, // Flask/Django
];

/** Collects the names of request parameters the code reads, across languages. */
function extractParams(files, cap = 80) {
  const seen = new Map();
  for (const f of files) {
    for (const re of PARAM_RES) {
      for (const m of f.content.matchAll(re)) {
        if (!seen.has(m[1])) seen.set(m[1], base(f.path));
        if (seen.size >= cap) break;
      }
    }
  }
  return [...seen].map(([name, file]) => ({ name, file }));
}

/** A compact Markdown map of the project for people and for the model's context. */
function buildProjectMap(info) {
  const { root, deps = [], manifests = [], server = {}, routes = [], params = [], wordpress = false, plugins = [], themes = [], findingsByFile = [], portLive } = info;
  const out = [`# Project map${root ? ` — ${root}` : ''}`, ''];
  out.push('## HTTP server', '');
  if (server.isServer) {
    const live = portLive == null ? '' : portLive ? ' — port is **live** now' : ' — port is not listening';
    out.push(`${server.framework}, port ${server.port}${server.portKnown ? '' : ' (default guess)'}${live}.`);
    if (server.evidence && server.evidence.length) out.push('', ...server.evidence.map((e) => `- ${e}`));
  } else {
    out.push('No HTTP server detected (looks like a library or CLI).');
  }
  if (wordpress) out.push('', 'WordPress application detected — routes below include REST endpoints, AJAX actions, admin pages and XML-RPC methods.');
  if (plugins.length) {
    out.push('', `## Plugins (${plugins.length})`, '');
    out.push(plugins.slice(0, 1000).map((p) => `- ${p.name}${p.version ? ` @ ${p.version}` : ''} (\`${p.slug}\`)`).join('\n'));
  }
  if (themes.length) {
    out.push('', `## Themes (${themes.length})`, '');
    out.push(themes.slice(0, 300).map((t) => `- ${t.name}${t.version ? ` @ ${t.version}` : ''} (\`${t.slug}\`)`).join('\n'));
  }
  out.push('', `## Routes (${routes.length})`, '');
  out.push(routes.length ? routes.slice(0, 80).map((r) => {
    const extra = [r.note ? `[${r.note}]` : '', r.params && r.params.length ? `params: ${r.params.join(', ')}` : ''].filter(Boolean).join(' ');
    return `- \`${r.method} ${r.route}\` (${r.file})${extra ? ` — ${extra}` : ''}`;
  }).join('\n') : 'None found.');
  if (params.length) {
    out.push('', `## Request parameters (${params.length})`, '');
    out.push(params.slice(0, 80).map((p) => `- \`${p.name}\` (${p.file})`).join('\n'));
  }
  out.push('', `## Dependencies (${deps.length})`, '');
  if (manifests.length) out.push(`From: ${manifests.map(base).join(', ')}`, '');
  out.push(deps.length
    ? deps.slice(0, 60).map((d) => `- ${d.name}${d.version ? ` @ ${d.version}` : ' (version unresolved)'} [${d.ecosystem}]`).join('\n')
    : 'None parsed.');
  if (findingsByFile.length) {
    out.push('', '## Findings by file', '');
    for (const f of findingsByFile.slice(0, 40)) out.push(`- ${f.file}: ${f.count} (${f.worst})`);
  }
  return out.join('\n');
}

/** A few lines summarising the project, for the chat/analysis system prompt. */
function projectSummary(info) {
  const { deps = [], server = {}, routes = [], params = [], wordpress = false, plugins = [], themes = [], portLive } = info;
  const lines = [];
  lines.push(server.isServer
    ? `Project looks like an HTTP server: ${server.framework}, port ${server.port}${portLive == null ? '' : portLive ? ' (live now)' : ' (not listening)'}.`
    : 'Project does not look like an HTTP server.');
  if (wordpress) lines.push('WordPress application (REST routes, AJAX actions, admin pages and XML-RPC methods are included below).');
  if (plugins.length) lines.push(`Plugins (${plugins.length}): ${plugins.slice(0, 15).map((p) => `${p.name}${p.version ? ` ${p.version}` : ''}`).join(', ')}.`);
  if (themes.length) lines.push(`Themes (${themes.length}): ${themes.slice(0, 10).map((t) => `${t.name}${t.version ? ` ${t.version}` : ''}`).join(', ')}.`);
  if (routes.length) lines.push(`Routes (sample): ${routes.slice(0, 12).map((r) => `${r.method} ${r.route}${r.params && r.params.length ? ` [${r.params.join(',')}]` : ''}`).join('; ')}.`);
  if (params.length) lines.push(`Request parameters seen: ${params.slice(0, 20).map((p) => p.name).join(', ')}.`);
  if (deps.length) lines.push(`${deps.length} dependencies across ${new Set(deps.map((d) => d.ecosystem)).size} ecosystem(s).`);
  return lines.join('\n');
}

module.exports = { MANIFESTS, cleanVersion, parseManifest, parseManifests, detectServer, extractRoutes, wordpressRoutes, xmlrpcMethods, wordpressComponents, isWordpress, extractParams, buildProjectMap, projectSummary, base };
