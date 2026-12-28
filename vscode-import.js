'use strict';
// Imports from extensions installed in VS Code what works without VS Code itself:
// languages (file types, comments, brackets), syntax colouring, snippets and colour
// themes. All of that is data. An extension's program code (commands, debuggers,
// language servers) needs VS Code's extension host, is never run here and is reported
// as not imported.
//
// Each import becomes one self-contained JSON file in CodeSec's own folder, so it keeps
// working when VS Code updates or removes the extension.
// Kept free of Electron so it is testable.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseRawGrammar } = require('vscode-textmate');
const { stripJsonComments } = require('./lint');

const EDITORS = [['VS Code', '.vscode'], ['VS Code Insiders', '.vscode-insiders'], ['VSCodium', '.vscode-oss'], ['Cursor', '.cursor'], ['Windsurf', '.windsurf']];
const MAX_FILE = 20 * 1024 * 1024;

const parseJson = (text) => JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, '')));

/** Text of a file of the extension; a manifest may not point outside its own folder. */
function readIn(dir, rel) {
  const full = fs.realpathSync(path.resolve(dir, String(rel)));
  const back = path.relative(fs.realpathSync(dir), full);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error(`${rel} is outside the extension.`);
  if (fs.statSync(full).size > MAX_FILE) throw new Error(`${rel} is too large.`);
  const bytes = fs.readFileSync(full);
  return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
}

function readManifest(dir) {
  const manifest = parseJson(readIn(dir, 'package.json'));
  let texts = {};
  try { texts = parseJson(readIn(dir, 'package.nls.json')); } catch { /* most have none */ }
  const say = (s) => String(s || '').replace(/^%(.+)%$/, (all, key) => { const t = texts[key]; return (t && typeof t === 'object' ? t.message : t) || all; });
  return { manifest, say, id: `${manifest.publisher}.${manifest.name}`.toLowerCase() };
}

const some = (v) => (Array.isArray(v) ? v : v ? [v] : []);
/** What an extension offers, counted, and what of it cannot work here. */
function summary(manifest) {
  const c = manifest.contributes || {};
  const offers = { languages: some(c.languages).filter((l) => l.id && (l.extensions || l.filenames || l.configuration)).length, grammars: some(c.grammars).length, snippets: some(c.snippets).length, themes: some(c.themes).length };
  return { ...offers, usable: Object.values(offers).some(Boolean), hasCode: !!(manifest.main || manifest.browser) };
}

/** Extensions installed in VS Code and editors built on it, newest version of each. */
function findExtensions({ home = os.homedir(), env = process.env } = {}) {
  const places = EDITORS.map(([editor, dir]) => [editor, path.join(home, dir, 'extensions')]);
  if (env.VSCODE_EXTENSIONS) places.unshift(['VS Code', env.VSCODE_EXTENSIONS]);
  const found = new Map();
  for (const [editor, place] of places) {
    let names;
    try { names = fs.readdirSync(place); } catch { continue; }
    let obsolete = {};
    try { obsolete = JSON.parse(fs.readFileSync(path.join(place, '.obsolete'), 'utf8')); } catch { /* nothing waits to be removed */ }
    for (const name of names) {
      if (name.startsWith('.') || obsolete[name]) continue;
      const dir = path.join(place, name);
      let m;
      try { m = readManifest(dir); } catch { continue; } // not an extension
      const version = String(m.manifest.version || '0');
      const other = found.get(m.id);
      if (other && other.version.localeCompare(version, 'en', { numeric: true }) >= 0) continue;
      found.set(m.id, { id: m.id, name: m.say(m.manifest.displayName) || m.manifest.name, description: m.say(m.manifest.description), version, editor, dir, ...summary(m.manifest) });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** A theme's colours and token rules, following "include" and the older .tmTheme format. */
function readTheme(dir, rel, depth = 0) {
  const text = readIn(dir, rel);
  if (/\.tmTheme$/i.test(rel)) return { colors: {}, tokenColors: parseRawGrammar(text, 'theme.plist').settings || [] };
  const t = parseJson(text);
  const base = t.include && depth < 5 ? readTheme(dir, path.join(path.dirname(rel), t.include), depth + 1) : { colors: {}, tokenColors: [] };
  const own = typeof t.tokenColors === 'string' ? readTheme(dir, path.join(path.dirname(rel), t.tokenColors), depth + 1).tokenColors : t.tokenColors || t.settings || [];
  return { colors: { ...base.colors, ...t.colors }, tokenColors: [...base.tokenColors, ...own] };
}

/** Everything usable of the extension in `dir`, in one object; `problems` lists parts that could not be read. */
function bundle(dir) {
  const { manifest, say, id } = readManifest(dir);
  const c = manifest.contributes || {};
  const out = { id, name: say(manifest.displayName) || manifest.name, version: String(manifest.version || ''), languages: [], grammars: [], snippets: [], themes: [], commands: [], hasCode: summary(manifest).hasCode, problems: [] };
  const each = (items, fn) => { for (const item of some(items)) { try { fn(item); } catch (err) { out.problems.push(`${item.path || item.id}: ${err.message}`); } } };
  each(c.languages, (l) => {
    if (!l.id) return;
    const lang = { id: l.id, extensions: l.extensions, filenames: l.filenames, filenamePatterns: l.filenamePatterns, firstLine: l.firstLine, aliases: some(l.aliases).map(say) };
    out.languages.push(lang);
    if (l.configuration) lang.configuration = parseJson(readIn(dir, l.configuration));
  });
  each(c.grammars, (g) => {
    const content = readIn(dir, g.path);
    parseRawGrammar(content, g.path); // refuse a broken one now, not while someone edits
    out.grammars.push({ language: g.language, scopeName: g.scopeName, embeddedLanguages: g.embeddedLanguages, injectTo: g.injectTo, file: path.basename(g.path), content });
  });
  each(c.snippets, (s) => {
    const items = [];
    for (const [name, v] of Object.entries(parseJson(readIn(dir, s.path)))) {
      for (const prefix of some(v.prefix)) items.push({ name, prefix, body: some(v.body).join('\n'), description: some(v.description).join('\n'), scope: v.scope });
    }
    out.snippets.push({ language: s.language, items });
  });
  each(c.themes, (t) => out.themes.push({ id: `${id}/${t.id || t.label || t.path}`, label: say(t.label) || path.basename(t.path), uiTheme: t.uiTheme, ...readTheme(dir, t.path) }));
  // Named in the command palette, though they need VS Code to run.
  const hidden = new Set(some((c.menus || {}).commandPalette).filter((m) => String(m.when).trim() === 'false').map((m) => m.command));
  each(c.commands, (k) => { if (k.command && k.title && !hidden.has(k.command)) out.commands.push({ id: k.command, title: [k.category, k.title].filter(Boolean).map((s) => say(s.value || s)).join(': ') }); });
  return out;
}

/** The imported extensions, kept as JSON files in `dir`. */
function createStore(dir) {
  const fileOf = (id) => { if (!/^[\w-]+(\.[\w-]+)+$/.test(id)) throw new Error(`Unexpected extension id: ${id}`); return path.join(dir, `${id}.json`); };
  function all() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.json')).map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return null; } }).filter(Boolean);
  }
  return {
    all,
    versions: () => Object.fromEntries(all().map((e) => [e.id, e.version])),
    import(from) {
      const b = bundle(from);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fileOf(b.id), JSON.stringify(b));
      return b;
    },
    remove: (id) => fs.rmSync(fileOf(id), { force: true }),
  };
}

module.exports = { findExtensions, bundle, createStore };
