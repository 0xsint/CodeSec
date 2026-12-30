'use strict';
// The "extensions" window, and putting extensions imported from VS Code to work in the
// editor (see vscode-import.js for what an import holds). Uses $, el, api, message,
// settings and openTabs from app.js.

const imported = new Map();       // id -> the imported extension
const extDisposables = new Map(); // id -> its snippet providers, dropped when it is removed
let grammarRegistry = null;
let onigReady = null;

/* ---------------- colour themes ---------------- */

const DEFAULT_THEME = 'codesec';
// VS Code's grammars name things more finely than Monaco's own; these are the usual dark colours for them.
const DEFAULT_RULES = {
  'constant.numeric': 'B5CEA8', 'constant.language': '569CD6', 'constant.character.escape': 'D7BA7D', 'constant.other': '4FC1FF', 'entity.name.function': 'DCDCAA', 'support.function': 'DCDCAA',
  'entity.name.type': '4EC9B0', 'entity.name.class': '4EC9B0', 'entity.other.inherited-class': '4EC9B0', 'support.class': '4EC9B0', 'support.type': '4EC9B0', 'entity.name.tag': '569CD6',
  'entity.other.attribute-name': '9CDCFE', 'keyword.operator': 'D4D4D4', 'storage': '569CD6', 'variable.other': '9CDCFE', 'variable.parameter': '9CDCFE', 'variable.language': '569CD6', 'invalid.illegal': 'F44747',
};
const LIGHT_RULES = {
  'constant.numeric': '098658', 'constant.language': '0000FF', 'constant.character.escape': 'B80000', 'constant.other': '0070C1', 'entity.name.function': '795E26', 'support.function': '795E26',
  'entity.name.type': '1F6F86', 'entity.name.class': '1F6F86', 'entity.other.inherited-class': '1F6F86', 'support.class': '1F6F86', 'support.type': '1F6F86', 'entity.name.tag': '800000',
  'entity.other.attribute-name': 'C50000', 'keyword.operator': '000000', 'storage': '0000FF', 'variable.other': '001080', 'variable.parameter': '001080', 'variable.language': '0000FF', 'invalid.illegal': 'CD3131',
};
let themeScopes = new Set();

// The editor's own surfaces, each in a colour of style.css; two more digits are how solid it is.
const EDITOR_COLORS = {
  'editor.background': 'bg', 'editorGutter.background': 'bg', 'editor.foreground': 'text', 'editorCursor.foreground': 'accent',
  'editorLineNumber.foreground': 'faint', 'editorLineNumber.activeForeground': 'accent-soft', 'editor.lineHighlightBackground': 'raised 99', 'editor.lineHighlightBorder': 'raised 00',
  'editor.selectionBackground': 'blue 4d', 'editor.inactiveSelectionBackground': 'blue 2b', 'editor.selectionHighlightBackground': 'blue 26', 'editor.wordHighlightBackground': 'blue 26', 'editor.wordHighlightStrongBackground': 'accent 2b',
  'editor.findMatchBackground': 'orange 66', 'editor.findMatchHighlightBackground': 'yellow 33', 'editorBracketMatch.background': 'accent 22', 'editorBracketMatch.border': 'accent',
  'editorIndentGuide.background1': 'line', 'editorIndentGuide.activeBackground1': 'edge', 'editorWhitespace.foreground': 'edge', 'editorRuler.foreground': 'line', 'editorOverviewRuler.border': 'line',
  'editorError.foreground': 'red', 'editorWarning.foreground': 'yellow', 'editorInfo.foreground': 'blue', 'editorLink.activeForeground': 'accent',
  'editorWidget.background': 'float', 'editorWidget.foreground': 'text', 'editorWidget.border': 'edge', 'widget.border': 'edge', 'editorHoverWidget.background': 'float', 'editorHoverWidget.border': 'edge', 'editorHoverWidget.statusBarBackground': 'raised',
  'editorSuggestWidget.background': 'float', 'editorSuggestWidget.foreground': 'text', 'editorSuggestWidget.border': 'edge', 'editorSuggestWidget.selectedBackground': 'selected', 'editorSuggestWidget.selectedForeground': 'strong', 'editorSuggestWidget.highlightForeground': 'accent', 'editorSuggestWidget.focusHighlightForeground': 'accent',
  'input.background': 'raised', 'input.foreground': 'text', 'input.border': 'edge', 'inputOption.activeBorder': 'accent', 'inputOption.activeBackground': 'accent 33', focusBorder: 'accent', foreground: 'text', descriptionForeground: 'muted',
  'list.hoverBackground': 'raised-hover', 'list.hoverForeground': 'strong', 'list.activeSelectionBackground': 'selected', 'list.activeSelectionForeground': 'strong', 'list.focusBackground': 'selected', 'list.focusForeground': 'strong', 'list.inactiveSelectionBackground': 'raised', 'list.highlightForeground': 'accent',
  'menu.background': 'float', 'menu.foreground': 'text', 'menu.selectionBackground': 'selected', 'menu.selectionForeground': 'strong', 'menu.separatorBackground': 'line', 'menu.border': 'edge',
  'quickInput.background': 'float', 'quickInput.foreground': 'text', 'textLink.foreground': 'blue', 'textCodeBlock.background': 'raised',
  'scrollbar.shadow': 'bg 00', 'scrollbarSlider.background': 'edge', 'scrollbarSlider.hoverBackground': 'accent', 'scrollbarSlider.activeBackground': 'accent', 'editorStickyScroll.background': 'bg', 'editorStickyScrollHover.background': 'raised',
  'peekViewEditor.background': 'deep', 'peekViewResult.background': 'float', 'peekViewTitle.background': 'raised', 'peekView.border': 'accent',
};
function editorColors() {
  const css = getComputedStyle(document.documentElement);
  return Object.fromEntries(Object.entries(EDITOR_COLORS).map(([name, use]) => { const [variable, solid = ''] = use.split(' '); return [name, css.getPropertyValue(`--${variable}`).trim() + solid]; }));
}

function hex(color, length = 8) { // Monaco wants RRGGBB or RRGGBBAA
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color || '');
  if (!m) return null;
  const full = m[1].length < 6 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return full.slice(0, length);
}

function useTheme(id) {
  const theme = [...imported.values()].flatMap((e) => e.themes).find((t) => t.id === id);
  setUiTheme(theme);
  applyVsColours(); // in the workbench its own theme counts
  if (!theme) {
    themeScopes = new Set([...Object.keys(DEFAULT_RULES), 'comment', 'string', 'keyword']);
    monaco.editor.defineTheme(DEFAULT_THEME, { base: isLight() ? 'vs' : 'vs-dark', inherit: true, colors: editorColors(), rules: Object.entries(isLight() ? LIGHT_RULES : DEFAULT_RULES).map(([token, foreground]) => ({ token, foreground })) });
    monaco.editor.setTheme(DEFAULT_THEME);
    return;
  }
  const rules = [];
  themeScopes = new Set();
  for (const { scope, settings: s } of theme.tokenColors) {
    if (!s) continue;
    const look = {};
    if (hex(s.foreground)) look.foreground = hex(s.foreground, 6);
    if (typeof s.fontStyle === 'string') look.fontStyle = s.fontStyle;
    if (!Object.keys(look).length) continue;
    for (const one of (Array.isArray(scope) ? scope : String(scope || '').split(','))) {
      const token = one.trim();
      if (/\s/.test(token)) continue; // "a inside b" cannot be expressed in Monaco
      rules.push({ token, ...look });
      if (token) themeScopes.add(token);
    }
  }
  const colors = editorColors(); // for what the theme leaves out; setUiTheme() has just made these from it
  for (const [name, value] of Object.entries(theme.colors)) if (hex(value)) colors[name] = `#${hex(value)}`;
  if (colors['editor.foreground']) rules.unshift({ token: '', foreground: colors['editor.foreground'].slice(1, 7) });
  const base = /^hc-/.test(theme.uiTheme || '') ? theme.uiTheme : isLight() ? 'vs' : 'vs-dark';
  monaco.editor.defineTheme('imported', { base, inherit: true, colors, rules });
  monaco.editor.setTheme('imported');
}

// Light or dark was changed. With an imported theme that says nothing new.
lightQuery.addEventListener('change', () => editorReady.then(() => { if (settings) useTheme(settings.extensions.theme); }));

/* ---------------- syntax colouring (VS Code's own engine and grammars) ---------------- */

/** Monaco colours by one name, VS Code by a whole stack of them: take the innermost the theme has a colour for. */
function tokenName(scopes) {
  for (let i = scopes.length - 1; i > 0; i--) {
    for (let s = scopes[i]; s; s = s.slice(0, Math.max(0, s.lastIndexOf('.')))) if (themeScopes.has(s)) return scopes[i];
  }
  return '';
}
class LineState {
  constructor(stack) { this.stack = stack; }
  clone() { return new LineState(this.stack); }
  equals(other) { return other instanceof LineState && (this.stack === other.stack || this.stack.equals(other.stack)); }
}
function tokensProvider(grammar) {
  return {
    getInitialState: () => new LineState(vscodetextmate.INITIAL),
    tokenize(line, state) {
      if (line.length > 20000) return { tokens: [{ startIndex: 0, scopes: '' }], endState: state };
      const r = grammar.tokenizeLine(line, state.stack, 500);
      return { tokens: r.tokens.map((t) => ({ startIndex: t.startIndex, scopes: tokenName(t.scopes) })), endState: new LineState(r.ruleStack) };
    },
  };
}
const allGrammars = () => [...imported.values()].flatMap((e) => e.grammars);

function resetGrammars(wasm) {
  if (!wasm) return;
  if (!onigReady) onigReady = onig.loadWASM(typeof wasm === 'string' ? Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0)) : wasm).then(() => ({ createOnigScanner: (p) => new onig.OnigScanner(p), createOnigString: (s) => new onig.OnigString(s) }));
  grammarRegistry = new vscodetextmate.Registry({
    onigLib: onigReady,
    loadGrammar: async (scope) => { const g = allGrammars().find((x) => x.scopeName === scope); return g ? vscodetextmate.parseRawGrammar(g.content, g.file) : null; },
    getInjections: (scope) => allGrammars().filter((g) => g.injectTo && g.injectTo.some((t) => scope === t || scope.startsWith(`${t}.`))).map((g) => g.scopeName),
  });
}

/* ---------------- languages and snippets ---------------- */

const regex = (r) => { try { return r ? new RegExp(r.pattern === undefined ? r : r.pattern, r.flags) : undefined; } catch { return undefined; } };
function languageConfiguration(c) {
  const pairs = (list) => list && list.map((p) => (Array.isArray(p) ? { open: p[0], close: p[1] } : { open: p.open, close: p.close, notIn: p.notIn }));
  const out = { comments: c.comments && { ...c.comments, lineComment: c.comments.lineComment && (c.comments.lineComment.comment || c.comments.lineComment) }, brackets: c.brackets, autoClosingPairs: pairs(c.autoClosingPairs), surroundingPairs: pairs(c.surroundingPairs), wordPattern: regex(c.wordPattern) };
  const i = c.indentationRules;
  if (i && regex(i.increaseIndentPattern) && regex(i.decreaseIndentPattern)) out.indentationRules = { increaseIndentPattern: regex(i.increaseIndentPattern), decreaseIndentPattern: regex(i.decreaseIndentPattern), indentNextLinePattern: regex(i.indentNextLinePattern), unIndentedLinePattern: regex(i.unIndentedLinePattern) };
  const marks = c.folding && c.folding.markers;
  if (marks && regex(marks.start) && regex(marks.end)) out.folding = { markers: { start: regex(marks.start), end: regex(marks.end) } };
  const action = { none: 0, indent: 1, indentOutdent: 2, outdent: 3 };
  if (Array.isArray(c.onEnterRules)) {
    out.onEnterRules = c.onEnterRules.filter((r) => regex(r.beforeText) && r.action).map((r) => ({ beforeText: regex(r.beforeText), afterText: regex(r.afterText), previousLineText: regex(r.previousLineText), action: { indentAction: action[r.action.indent] || 0, appendText: r.action.appendText, removeText: r.action.removeText } }));
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

function snippetProvider(items) {
  return {
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position);
      const typed = word.word.toLowerCase();
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column);
      const fits = typed ? items.filter((s) => s.prefix.toLowerCase().includes(typed)) : items;
      return {
        incomplete: fits.length > 300, // some extensions bring thousands
        suggestions: fits.slice(0, 300).map((s) => ({ label: { label: s.prefix, description: s.name }, kind: monaco.languages.CompletionItemKind.Snippet, insertText: s.body, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet, documentation: s.description, detail: s.name, range })),
      };
    },
  };
}

/** The language of a file by name, as Monaco now knows them; the longest matching ending wins. */
function languageForFile(rel) {
  const name = basename(rel).toLowerCase();
  let best = null; let length = 0;
  for (const l of monaco.languages.getLanguages()) {
    if ((l.filenames || []).some((f) => f.toLowerCase() === name)) return l.id;
    for (const x of l.extensions || []) if (name.endsWith(x.toLowerCase()) && x.length > length) { best = l.id; length = x.length; }
  }
  return best;
}

function activate(ext) {
  for (const l of ext.languages) {
    monaco.languages.register({ id: l.id, extensions: l.extensions, filenames: l.filenames, filenamePatterns: l.filenamePatterns, firstLine: l.firstLine, aliases: l.aliases });
    if (l.configuration) monaco.languages.setLanguageConfiguration(l.id, languageConfiguration(l.configuration));
  }
  for (const d of extDisposables.get(ext.id) || []) d.dispose();
  extDisposables.set(ext.id, ext.snippets.flatMap((s) => (s.items.length
    ? (s.language ? [s.language].flat() : [...new Set(s.items.flatMap((i) => (i.scope || '').split(',').map((x) => x.trim()).filter(Boolean)))]).map((id) => monaco.languages.registerCompletionItemProvider(id, snippetProvider(s.language ? s.items : s.items.filter((i) => (i.scope || '').includes(id)))))
    : [])));
  for (const g of ext.grammars) {
    if (!g.language) continue;
    const load = () => grammarRegistry.loadGrammar(g.scopeName).then((grammar) => grammar && tokensProvider(grammar));
    // Now for a language already in use, else when its first file is opened.
    if (monaco.editor.getModels().some((m) => m.getLanguageId() === g.language)) load().then((p) => p && monaco.languages.setTokensProvider(g.language, p)).catch(() => { /* keeps its present colours */ });
    else monaco.languages.registerTokensProviderFactory(g.language, { create: load });
  }
}

async function loadImported(only) {
  const { extensions, wasm } = await api.extLoad();
  imported.clear();
  for (const e of extensions) imported.set(e.id, e);
  resetGrammars(wasm);
  const failed = [];
  for (const e of extensions) {
    if (only && !only.includes(e.id)) continue;
    try { activate(e); } catch (err) { failed.push(`${e.name}: ${message(err)}`); }
  }
  for (const [rel, tab] of openTabs) {
    const id = languageForFile(rel);
    if (id && id !== tab.model.getLanguageId()) monaco.editor.setModelLanguage(tab.model, id);
  }
  return failed;
}

/* ---------------- the window ---------------- */

const plural = (n, one, many = `${one}s`) => (n ? [`${n} ${n === 1 ? one : many}`] : []);

function renderThemeChoice() {
  const themes = [...imported.values()].flatMap((e) => e.themes.map((t) => new Option(`${t.label} (${e.name})`, t.id)));
  $('ext-theme').replaceChildren(new Option('CodeSec', ''), ...themes);
  $('ext-theme').value = settings.extensions.theme;
  if (!$('ext-theme').value) $('ext-theme').value = '';
}

/** Only the C# version of CodeSec can do this, and says so in its list. */
function convertButton(e, status = $('ext-status')) {
  const button = el('button', '', 'convert to C#');
  button.title = `Turns the program of ${e.name} into C# and installs it in CodeSec's editor`;
  button.onclick = async (ev) => {
    ev.preventDefault();
    const all = [...document.querySelectorAll('.ext-convert')];
    for (const b of all) b.disabled = true;
    try {
      const done = await api.extConvert(e.id);
      if (!done.cancelled) {
        status.textContent = `${e.name} is C# now (${done.converted} file${done.converted === 1 ? '' : 's'}${done.kept.length ? `, ${done.kept.length} stayed JavaScript` : ''}). It runs in the editor after CodeSec is started again.`;
        status.title = done.kept.join('\n');
      }
    } catch (err) { status.textContent = message(err); } finally { for (const b of all) b.disabled = false; }
  };
  button.classList.add('ext-convert');
  return button;
}
api.onExtProgress(({ text }) => { for (const id of ['ext-status', 'vs-status']) $(id).textContent = `${text}…`; });

async function showExtensions() {
  let list;
  try { list = await api.extList(); } catch (err) { $('ext-status').textContent = message(err); return; }
  renderThemeChoice();
  const rows = list.filter((e) => e.usable).map((e) => {
    const row = el('label', 'ext-row');
    const box = el('input'); box.type = 'checkbox'; box.value = e.id;
    const what = [...plural(e.languages, 'language'), ...plural(e.grammars, 'syntax colouring'), ...plural(e.snippets, 'snippet file'), ...plural(e.themes, 'theme')].join(', ');
    row.append(box, el('span', 'ext-name', `${e.name} ${e.version}`), el('span', 'ext-what', `${what}${e.hasCode ? '; its program is not imported' : ''}${e.editor === 'VS Code' ? '' : ` · from ${e.editor}`}`));
    row.title = e.description;
    if (e.imported) {
      const remove = el('button', '', 'remove');
      remove.onclick = async (ev) => {
        ev.preventDefault();
        try {
          await api.extRemove(e.id);
          const hadTheme = (imported.get(e.id)?.themes || []).some((t) => t.id === settings.extensions.theme);
          for (const d of extDisposables.get(e.id) || []) d.dispose();
          extDisposables.delete(e.id);
          imported.delete(e.id);
          if (hadTheme) await chooseTheme('');
          $('ext-status').textContent = `${e.name} removed. Its languages and colouring go when CodeSec restarts.`;
        } catch (err) { $('ext-status').textContent = message(err); }
        showExtensions();
      };
      row.append(el('span', 'ext-state', e.imported === e.version ? 'imported' : `imported (${e.imported}; import again to update)`), remove);
    }
    if (e.convertible) row.append(convertButton(e));
    return row;
  });
  for (const e of list.filter((x) => !x.usable && x.convertible)) {
    const row = el('div', 'ext-row');
    row.append(el('span', 'ext-name', `${e.name} ${e.version}`), el('span', 'ext-what', `a program${e.editor === 'VS Code' ? '' : ` · from ${e.editor}`}`), convertButton(e));
    row.title = e.description;
    rows.push(row);
  }
  const rest = list.filter((e) => !e.usable && !e.convertible);
  if (rest.length) rows.push(el('p', 'ext-none', `Nothing to import from ${rest.length} more, which are programs for VS Code only: ${rest.map((e) => e.name).join(', ')}.`));
  $('ext-body').replaceChildren(...(rows.length ? rows : [el('p', 'empty', 'No VS Code extensions were found on this computer.')]));
}

async function chooseTheme(id) {
  const now = await api.settingsGet();
  settings = await api.settingsSet({ ...now, extensions: { ...now.extensions, theme: id } });
  useTheme(id);
  $('ext-theme').value = id;
}

$('ext-refresh').onclick = showExtensions;
$('ext-all').onclick = () => { const boxes = [...document.querySelectorAll('#ext-body input')]; const all = boxes.every((b) => b.checked); for (const b of boxes) b.checked = !all; };
$('ext-theme').onchange = () => chooseTheme($('ext-theme').value).catch((err) => { $('ext-status').textContent = message(err); });
$('ext-import').onclick = async () => {
  const ids = [...document.querySelectorAll('#ext-body input:checked')].map((b) => b.value);
  if (!ids.length) { $('ext-status').textContent = 'tick the extensions to import first.'; return; }
  $('ext-import').disabled = true;
  $('ext-status').textContent = 'importing…';
  try {
    const done = await api.extImport(ids);
    await editorReady;
    const failed = await loadImported(ids);
    const notes = [...done.flatMap((d) => d.problems.map((p) => `${d.name}: ${p}`)), ...failed];
    $('ext-status').textContent = `${done.filter((d) => !d.failed).length} imported and in use.${notes.length ? ` Skipped: ${notes.join('; ')}` : ''}`;
    $('ext-status').title = notes.join('\n');
    useTheme(settings.extensions.theme);
    await showExtensions();
  } catch (err) { $('ext-status').textContent = message(err); }
  finally { $('ext-import').disabled = false; }
};

(async () => {
  await editorReady;
  settings ??= await api.settingsGet();
  try { await loadImported(); } catch (err) { $('status').textContent = `Imported extensions could not be loaded: ${message(err)}`; }
  useTheme(settings.extensions.theme);
})();
