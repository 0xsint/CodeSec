'use strict';
// Draws other people's cursors in a Monaco editor, for both of CodeSec's editors. The guest page
// has a plain text area, so it draws them itself.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./live-ot'));
  else root.LiveCursors = factory(root.LiveOT);
}(typeof self !== 'undefined' ? self : this, ({ COLOURS, placeOf }) => {
  const colourOf = (n) => COLOURS[Number(n) % COLOURS.length] || COLOURS[0];
  /** A name, chosen by a stranger, as a CSS string that cannot end early. */
  const quoted = (name) => `"${String(name).slice(0, 40).replace(/[^\p{L}\p{N} ]/gu, (c) => `\\${c.codePointAt(0).toString(16)} `)}"`;
  const BASE = `
.live-caret { position: absolute; height: 100%; box-sizing: border-box; border-left: 2px solid; margin-left: -1px; pointer-events: none; }
.live-caret::after { position: absolute; left: -2px; bottom: 100%; z-index: 10; padding: 0 5px; border-radius: 3px 3px 3px 0; color: #10151f; font: 11px/16px system-ui, sans-serif; white-space: pre; animation: live-name 4s forwards; }
.live-caret.live-top::after { bottom: auto; top: 0; left: 0; border-radius: 0 3px 3px 0; }
@keyframes live-name { 0%, 80% { opacity: 1; } 100% { opacity: 0; } }
`;
  let sheet = null;
  const known = new Map(); // id -> the rules for that person
  function rulesFor({ id, name, colour }) {
    const c = colourOf(colour);
    const rules = `.live-caret.live-p${Number(id)} { border-color: ${c}; }
.live-caret.live-p${Number(id)}::after { content: ${quoted(name)}; background: ${c}; }
.live-chosen-p${Number(id)} { background: ${c}40; }`;
    if (known.get(id) === rules) return;
    known.set(id, rules);
    if (!sheet) { sheet = new CSSStyleSheet(); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }
    sheet.replaceSync(BASE + [...known.values()].join('\n'));
  }

  /** The decorations for `others` (of a LiveClient) in its `text`. */
  function decorations(others, text) {
    const list = [];
    const at = (index) => { const { line, col } = placeOf(text, index); return { lineNumber: line + 1, column: col + 1 }; };
    for (const o of others.values()) {
      rulesFor(o);
      const head = at(o.head);
      if (o.anchor !== o.head) {
        const anchor = at(o.anchor);
        const [a, b] = o.anchor < o.head ? [anchor, head] : [head, anchor];
        list.push({ range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, options: { description: 'live-selection', className: `live-chosen-p${Number(o.id)}` } });
      }
      list.push({
        range: { startLineNumber: head.lineNumber, startColumn: head.column, endLineNumber: head.lineNumber, endColumn: head.column },
        options: { description: 'live-cursor', beforeContentClassName: `live-caret live-p${Number(o.id)}${head.lineNumber === 1 ? ' live-top' : ''}`, showIfCollapsed: true, stickiness: 1 },
      });
    }
    return list;
  }

  /** What an editor has selected, as [anchor, head] in the text with plain line ends. */
  function selectionOf(editor) {
    const model = editor.getModel();
    const s = editor.getSelection();
    if (!model || !s) return null;
    const extra = model.getEOL().length - 1;
    const at = (lineNumber, column) => model.getOffsetAt({ lineNumber, column }) - (lineNumber - 1) * extra;
    return [at(s.selectionStartLineNumber, s.selectionStartColumn), at(s.positionLineNumber, s.positionColumn)];
  }

  return { colourOf, decorations, selectionOf };
}));
