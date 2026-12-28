'use strict';
// IntelliSense in the editor. Language servers (lsp.js, in the main process) give completions with
// automatic imports, hover, signatures, definitions, quick fixes and problems; this file translates
// between them and Monaco. It also shows the on-device model's ghost text while AI is on.

const LSP_LANGUAGES = ['javascript', 'typescript', 'python', 'c', 'cpp', 'go', 'php', 'lua', 'shell', 'shellscript', 'rust'];
const LSP_KINDS = ['', 'Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class', 'Interface', 'Module', 'Property', 'Unit', 'Value', 'Enum', 'Keyword', 'Snippet', 'Color', 'File', 'Reference', 'Folder', 'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter'];

const lspStates = new Map(); // language -> { id, name, state, hint }
const sharedAs = new WeakMap(); // model -> the name its server knows it by
const tabOf = (model) => { for (const [rel, tab] of openTabs) if (tab.model === model) return { rel, tab }; return null; };
const range1 = (r) => new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);
const position0 = (p) => ({ line: p.lineNumber - 1, character: p.column - 1 });
const range0 = (r) => ({ start: { line: r.startLineNumber - 1, character: r.startColumn - 1 }, end: { line: r.endLineNumber - 1, character: r.endColumn - 1 } });
/** Only the text: what a server sends comes from the project, so links in it may not run commands or load anything. */
const markdown = (c) => [c || []].flat().map((x) => ({ value: typeof x === 'string' ? x : x.language ? `\`\`\`${x.language}\n${x.value}\n\`\`\`` : x.kind === 'plaintext' ? x.value.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, '\\$&') : x.value || '', isTrusted: false, supportHtml: false })).filter((x) => x.value);

/* ---------------- keeping the servers up to date ---------------- */

/** Sends a tab's text if it changed since it was last sent. Resolves whether a server is ready for it. */
async function shareTab(model) {
  const found = tabOf(model);
  if (!found || model.isDisposed()) return false;
  const { rel, tab } = found;
  clearTimeout(tab.lspTimer);
  // An unsaved tab of the project that was open before: its name would mean another file now.
  if (!tab.outside && tab.root !== projectRoot) return false;
  const language = model.getLanguageId();
  const now = `${rel}\0${language}\0${model.getVersionId()}`;
  if (tab.lspSent !== now) {
    if (sharedAs.has(model) && sharedAs.get(model) !== rel) api.lspClose(sharedAs.get(model)); // renamed
    tab.lspSent = now;
    sharedAs.set(model, rel);
    const state = await api.lspSync(rel, language, model.getValue()).catch(() => null);
    tab.lspNone = !state;
    if (state) lspStates.set(language, state);
    showLspState();
  }
  return !tab.lspNone && lspStates.get(language)?.state === 'ready';
}
function shareTabs() { for (const { model } of openTabs.values()) shareTab(model); }

function activeLsp() {
  const tab = activeRel && openTabs.get(activeRel);
  return tab && tab.lspNone === false ? lspStates.get(tab.model.getLanguageId()) : null;
}
function showLspState() {
  const s = activeLsp();
  const b = $('lsp-status');
  b.hidden = !s;
  if (s) {
    b.textContent = { ready: s.name, starting: `${s.name}: starting…`, missing: `${s.name}: not installed`, failed: `${s.name}: stopped`, ask: `start ${s.name}` }[s.state];
    b.title = { ready: `Language server: ${s.name}`, missing: `For IntelliSense, ${s.hint}, then restart CodeSec`, ask: 'Runs build tools that the project can choose. Only for projects you trust.' }[s.state] || '';
    b.classList.toggle('ask', s.state === 'ask');
  }
}
$('lsp-status').onclick = () => {
  const s = activeLsp();
  if (s && s.state === 'ask') api.lspAllow(s.id);
  else if (s && s.state === 'missing') $('status').textContent = `For IntelliSense in this language, ${s.hint}, then restart CodeSec.`;
};
api.onLspState((state) => { for (const l of state.languages) lspStates.set(l, state); showLspState(); });
api.onLspReset((root) => {
  lspStates.clear();
  for (const tab of openTabs.values()) { tab.lspSent = null; tab.lspNone = true; showServerProblems(tab, null); }
  showLspState();
  if (root === projectRoot) shareTabs(); // else once the new project is known here
});

/* ---------------- problems ---------------- */

function showServerProblems(tab, found) {
  const list = found ? found.list.filter((d) => !(found.id === 'typescript' && NEEDS_PACKAGES.includes(d.code))) : [];
  const owner = found ? found.name : tab.lspOwner;
  tab.lspProblems = list;
  tab.lspOwner = owner;
  if (!owner || tab.model.isDisposed()) return;
  monaco.editor.setModelMarkers(tab.model, owner, list.map((d) => ({
    ...range1(d.range), message: d.message, code: d.code === undefined || d.code === null ? undefined : String(d.code),
    severity: [8, 8, 4, 2, 1][d.severity || 1], tags: d.tags,
  })));
}
api.onLspProblems((found) => { const tab = openTabs.get(found.rel); if (tab) showServerProblems(tab, found); });

/* ---------------- what the editor asks for ---------------- */

/** Asks the server about a place in the shown text. Null when there is none, or when it answered too late. */
async function askLsp(model, kind, params, token) {
  if (!await shareTab(model) || (token && token.isCancellationRequested)) return null;
  const found = tabOf(model);
  const version = model.getVersionId();
  const answer = found && await api.lspAsk(found.rel, kind, params);
  return (token && token.isCancellationRequested) || model.isDisposed() || model.getVersionId() !== version ? null : answer;
}

function completionItem(i, model, position) {
  const { CompletionItemKind, CompletionItemInsertTextRule } = monaco.languages;
  const word = model.getWordUntilPosition(position);
  const e = i.textEdit;
  const details = i.labelDetails || {};
  return {
    label: details.detail || details.description ? { label: i.label, detail: details.detail, description: details.description } : i.label,
    kind: CompletionItemKind[LSP_KINDS[i.kind]] ?? CompletionItemKind.Text,
    tags: i.tags || (i.deprecated ? [1] : undefined),
    detail: i.detail, documentation: markdown(i.documentation)[0], sortText: i.sortText, filterText: i.filterText, preselect: i.preselect,
    insertText: e ? e.newText : i.insertText || i.label,
    insertTextRules: i.insertTextFormat === 2 ? CompletionItemInsertTextRule.InsertAsSnippet : undefined,
    range: !e ? new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column) : e.range ? range1(e.range) : { insert: range1(e.insert), replace: range1(e.replace) },
    commitCharacters: i.commitCharacters,
    additionalTextEdits: i.additionalTextEdits && i.additionalTextEdits.map((x) => ({ range: range1(x.range), text: x.newText })), // the import
  };
}

/**
 * The name at a place in a docstring or comment, if it is written as code: `name`, name(), a.name,
 * "name: ..." in a list of parameters, @param name, or not an ordinary word (some_name, someName).
 */
function nameInText(line, column) {
  for (const m of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const from = m.index;
    const to = from + m[0].length;
    if (column - 1 < from || column - 1 > to) continue;
    const before = line.slice(0, from);
    const after = line.slice(to);
    const inTicks = (before.match(/`/g) || []).length % 2 === 1 && after.includes('`');
    const asCode = inTicks || /^\(/.test(after) || /[\w$)\]]\.$/.test(before) || /^\.[A-Za-z_$]/.test(after)
      || (/^[\s*#/]*$/.test(before) && /^(?:\s*\([^)]*\))?\s*:/.test(after))
      || /@(?:param|arg|argument|property|prop|see|throws|link)\s+(?:\{[^}]*\}\s*)?\[?$/.test(before) || /:param\s+(?:\w+\s+)?$/.test(before)
      || /[a-z\d]_[A-Za-z\d]|[a-z\d][A-Z]/.test(m[0]);
    return asCode && m[0].length > 1 ? { name: m[0], from: from + 1, to: to + 1 } : null;
  }
  return null;
}
/** The preview of a name that a docstring or comment mentions: from this file, nearest first, else from the project. */
async function hoverInText(model, position, token) {
  const at = nameInText(model.getLineContent(position.lineNumber), position.column);
  const found = tabOf(model);
  if (!at || !found) return null;
  const range = new monaco.Range(position.lineNumber, at.from, position.lineNumber, at.to);
  const near = model.findMatches(at.name, false, false, true, '`~!@#%^&*()-=+[{]}\\|;:\'",.<>/? \t', false, 500).map((m) => m.range)
    .sort((a, b) => Math.abs(a.startLineNumber - position.lineNumber) - Math.abs(b.startLineNumber - position.lineNumber));
  for (const r of near.filter((x) => !x.equalsRange(range)).slice(0, 12)) { // other mentions in text answer nothing
    const h = await api.lspAsk(found.rel, 'hover', { position: position0(r.getStartPosition()) });
    if (token.isCancellationRequested) return null;
    if (h && markdown(h.contents).length) return { contents: markdown(h.contents), range };
  }
  const h = await api.lspHoverNamed(found.rel, at.name);
  return h && !token.isCancellationRequested ? { contents: markdown(h.contents), range } : null;
}

const places = new Map(); // uri -> { rel } or { outside }, of the last definitions looked up
function registerProviders() {
  const L = monaco.languages;
  L.registerCompletionItemProvider(LSP_LANGUAGES, {
    triggerCharacters: ['.', ':', '>', '<', '"', "'", '`', '/', '@', '#', '$', '\\'],
    async provideCompletionItems(model, position, context, token) {
      const answer = await askLsp(model, 'completion', { position: position0(position), context: { triggerKind: context.triggerKind + 1, triggerCharacter: context.triggerCharacter } }, token);
      if (!answer) return null;
      const { rel } = tabOf(model);
      const typed = model.getWordAtPosition(position)?.word;
      return {
        incomplete: answer.incomplete,
        suggestions: answer.items.filter((i) => i.kind !== 1 || i.label !== typed).map( // not the half-typed word itself
          (i) => Object.assign(completionItem(i, model, position), { lsp: answer.resolves ? { rel, item: i, model, position } : null })),
      };
    },
    async resolveCompletionItem(item) {
      if (!item.lsp) return item;
      const { rel, item: asked, model, position } = item.lsp;
      const full = await api.lspAsk(rel, 'resolveCompletion', { item: asked });
      if (!full || model.isDisposed()) return item;
      const { documentation, detail, additionalTextEdits } = completionItem({ ...asked, ...full }, model, position);
      return Object.assign(item, { documentation, detail, additionalTextEdits });
    },
  });
  L.registerHoverProvider(LSP_LANGUAGES, {
    async provideHover(model, position, token) {
      const h = await askLsp(model, 'hover', { position: position0(position) }, token);
      if (h && markdown(h.contents).length) return { contents: markdown(h.contents), range: h.range && range1(h.range) };
      return token.isCancellationRequested || activeLsp()?.state !== 'ready' ? null : hoverInText(model, position, token);
    },
  });
  L.registerSignatureHelpProvider(LSP_LANGUAGES, {
    signatureHelpTriggerCharacters: ['(', ',', '<'], signatureHelpRetriggerCharacters: [')'],
    async provideSignatureHelp(model, position, token, context) {
      const s = await askLsp(model, 'signature', { position: position0(position), context: { triggerKind: context.triggerKind, triggerCharacter: context.triggerCharacter, isRetrigger: context.isRetrigger } }, token);
      if (!s || !s.signatures || !s.signatures.length) return null;
      return {
        value: {
          activeSignature: s.activeSignature || 0, activeParameter: s.activeParameter || 0,
          signatures: s.signatures.map((x) => ({ label: x.label, documentation: markdown(x.documentation)[0], activeParameter: x.activeParameter ?? undefined, parameters: (x.parameters || []).map((p) => ({ label: p.label, documentation: markdown(p.documentation)[0] })) })),
        },
        dispose() {},
      };
    },
  });
  L.registerDefinitionProvider(LSP_LANGUAGES, {
    async provideDefinition(model, position, token) {
      const found = await askLsp(model, 'definition', { position: position0(position) }, token);
      if (!found) return null;
      places.clear();
      // One place: with several, the editor would want to preview files that are not open.
      return found.slice(0, 1).map((p) => {
        const uri = (p.rel && openTabs.get(p.rel)?.model.uri) || monaco.Uri.file(p.rel ? `/${p.rel}` : p.outside);
        places.set(uri.toString(), p);
        return { uri, range: range1(p.range) };
      });
    },
  });
  L.registerCodeActionProvider(LSP_LANGUAGES, {
    async provideCodeActions(model, range, context, token) {
      const found = tabOf(model);
      const none = { actions: [], dispose() {} };
      const near = ((found && found.tab.lspProblems) || []).filter((d) => monaco.Range.areIntersectingOrTouching(range1(d.range), range));
      if (!near.length) return none;
      const list = await askLsp(model, 'codeAction', { range: range0(range), context: { diagnostics: near, only: ['quickfix'], triggerKind: 1 } }, token);
      const versionId = model.getVersionId();
      const actions = [];
      for (const a of list || []) {
        const { edits } = a.edits || a.unusable ? a : await api.lspAsk(found.rel, 'resolveCodeAction', { item: a.item }) || {};
        if (a.unusable || !edits || edits.some((f) => openTabs.get(f.rel)?.model !== model)) continue; // changes in other files would go unseen
        actions.push({ title: a.title, kind: 'quickfix', isPreferred: a.isPreferred, diagnostics: context.markers, edit: { edits: edits.flatMap((f) => f.edits.map((e) => ({ resource: model.uri, versionId, textEdit: { range: range1(e.range), text: e.newText } }))) } });
      }
      return { actions, dispose() {} };
    },
  }, { providedCodeActionKinds: ['quickfix'] });
  // "Go to definition" into a file that is not the shown one
  monaco.editor.registerEditorOpener({
    async openCodeEditor(_source, resource, at) {
      const place = places.get(resource.toString()) || (resource.scheme === 'file' && await api.lspPlace(resource.toString())); // or a link in a docstring
      if (!place) return false;
      try {
        const rel = place.rel || await api.lspOutside(place.outside);
        await openFile(rel, null, place.rel || openTabs.has(rel) ? openTabs.get(rel)?.outside || null : {});
        if (activeRel !== rel) return true; // the status line says why
      } catch (err) { $('status').textContent = message(err); return true; }
      if (at) {
        const position = at.startLineNumber ? { lineNumber: at.startLineNumber, column: at.startColumn } : at;
        editor.setPosition(position);
        editor.revealPositionInCenter(position);
        editor.focus();
      }
      return true;
    },
  });
  L.registerInlineCompletionsProvider('*', ghostProvider);
}

/* ---------------- ghost text ---------------- */

const GHOST_DELAY = 150; // ms without typing before the model is asked
let ghostSeen = [];      // { before, after, text }: typing along with one, or going back to it, needs no new question
let ghostProblem = '';
let ghostPause = 0;      // when to try again after the model could not be reached

const ghostProvider = {
  async provideInlineCompletions(model, position, context, token) {
    const tab = tabOf(model);
    if (!tab || !settings || settings.noAi || !settings.editor.ghostText) return null;
    const asked = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit;
    if (!asked && Date.now() < ghostPause) return null;
    // While the suggestion list is open, go on from what is selected in it.
    const chosen = context.selectedSuggestionInfo;
    if (chosen && chosen.isSnippetText) return null;
    const range = chosen ? monaco.Range.lift(chosen.range) : monaco.Range.fromPositions(position);
    const offset = model.getOffsetAt(range.getStartPosition());
    const all = model.getValue();
    const before = all.slice(0, offset) + (chosen ? chosen.text : '');
    const after = all.slice(model.getOffsetAt(range.getEndPosition()));
    const show = (text) => (text ? { items: [{ insertText: (chosen ? chosen.text : '') + text, range }] } : null);
    const had = ghostSeen.find((s) => s.after === after && before.startsWith(s.before) && s.before.length + s.text.length > before.length && (s.before + s.text).startsWith(before));
    if (had) return show((had.before + had.text).slice(before.length));
    await new Promise((resolve) => { const t = setTimeout(resolve, asked ? 0 : GHOST_DELAY); token.onCancellationRequested(() => { clearTimeout(t); resolve(); }); });
    if (token.isCancellationRequested) return null;
    const cancel = token.onCancellationRequested(() => api.ghostCancel());
    try {
      const text = await api.ghostText({ before: before.slice(-20000), after: after.slice(0, 2000), file: tab.rel, recent: [...openTabs.keys()].filter((r) => r !== tab.rel).slice(-6).reverse() });
      ghostProblem = '';
      if (token.isCancellationRequested) return null;
      if (text) ghostSeen = [{ before, after, text }, ...ghostSeen].slice(0, 20);
      return show(text);
    } catch (err) {
      ghostPause = Date.now() + 30000;
      if (ghostProblem !== message(err)) { ghostProblem = message(err); $('status').textContent = ghostProblem; }
      return null;
    } finally { cancel.dispose(); }
  },
  disposeInlineCompletions() {},
  freeInlineCompletions() {},
};

/* ---------------- start ---------------- */

editorReady.then(() => {
  registerProviders();
  editor.onDidChangeModel(() => { showLspState(); if (editor.getModel()) shareTab(editor.getModel()); });
  const watch = (model) => {
    const soon = () => { const found = tabOf(model); if (found) { clearTimeout(found.tab.lspTimer); found.tab.lspTimer = setTimeout(() => shareTab(model), 300); } };
    model.onDidChangeContent(soon);
    model.onDidChangeLanguage(() => shareTab(model));
    model.onWillDispose(() => { if (sharedAs.has(model)) api.lspClose(sharedAs.get(model)); });
  };
  monaco.editor.getModels().forEach(watch);
  monaco.editor.onDidCreateModel(watch);
});
