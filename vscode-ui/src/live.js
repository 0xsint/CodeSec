// The host's half of live editing with Cloud guests: while sharing is on, every open file of the
// project is tied to the shared text. Typing goes out as it happens and guests' typing comes in.
import * as monaco from 'monaco-editor'
import LiveOT from '../../ui/live-ot.js'
import LiveCursors from '../../ui/live-cursors.js'

const { LF } = monaco.editor.EndOfLinePreference
const textOf = (model) => model.getValue(LF)

/** Puts someone else's edit into the model as a real edit, so that the cursor and undo steps here stay valid. */
function applyRemote(model, op, before, after) {
  const starts = [0]
  for (let i = before.indexOf('\n'); i >= 0; i = before.indexOf('\n', i + 1)) starts.push(i + 1)
  let line = 0
  const place = (at) => { while (line + 1 < starts.length && starts[line + 1] <= at) line++; return { lineNumber: line + 1, column: at - starts[line] + 1 } }
  const edits = []
  let at = 0
  for (const c of op) {
    if (typeof c === 'number' && c > 0) { at += c; continue }
    const from = place(at)
    if (typeof c === 'string') edits.push({ range: monaco.Range.fromPositions(from), text: c, forceMoveMarkers: false })
    else { at -= c; edits.push({ range: monaco.Range.fromPositions(from, place(at)), text: '' }) }
  }
  model.pushStackElement()
  model.pushEditOperations([], edits, () => null)
  model.pushStackElement()
  if (textOf(model) !== after) model.pushEditOperations([], [{ range: model.getFullModelRange(), text: after }], () => null) // never drift from the shared text
}

/** send(msg): to the shared texts. relative(uri): the file's path in the project, or null. saved(uri): a guest saved it. */
export function createLive({ send, relative, saved, problem }) {
  const files = new Map() // path -> { model, client, typing, closing }
  let on = false

  function attach(model) {
    const path = relative(model.uri)
    if (!on || !path || /^\.git\//.test(path) || files.has(path) || model.isDisposed()) return
    let coming = false
    const client = new LiveOT.LiveClient({
      path, text: textOf(model), dirty: false, send, reloads: true,
      onRemote(op, text) {
        coming = true
        try { applyRemote(model, op, textOf(model), text) } finally { coming = false }
      },
      onState() {},
      onError: (text) => problem(`${path}: ${text}`),
      onOthers() {
        const file = files.get(path)
        if (file && !coming && !model.isDisposed()) file.marks = model.deltaDecorations(file.marks, LiveCursors.decorations(client.others, client.text))
      },
    })
    files.set(path, {
      model, client, marks: [],
      typing: model.onDidChangeContent(() => { if (!coming) client.edit(textOf(model)) }),
      closing: model.onWillDispose(() => { detach(path); send({ type: 'close', path }) }),
    })
    client.open()
    looking()
  }
  function detach(path) {
    const { client, typing, closing, model, marks } = files.get(path)
    files.delete(path)
    if (!model.isDisposed()) model.deltaDecorations(marks, [])
    typing.dispose()
    closing.dispose()
    client.stop()
  }
  monaco.editor.onDidCreateModel(attach)

  // The guests see where the cursor is in the editor used last.
  let last = null
  function looking() {
    const model = last && last.getModel()
    for (const { model: m, client } of files.values()) if (m !== model) client.away()
    for (const { model: m, client } of files.values()) if (m === model) client.look(...LiveCursors.selectionOf(last))
  }
  const follow = (editor) => {
    if (!editor.getSelection || !editor.onDidChangeCursorSelection) return
    const use = () => { if (on && last === editor) looking() }
    editor.onDidFocusEditorText(() => { last = editor; use() })
    editor.onDidChangeCursorSelection(() => { if (editor.hasTextFocus()) last = editor; use() })
    editor.onDidChangeModel(use)
    editor.onDidDispose(() => { if (last === editor) { last = null; if (on) looking() } })
    if (editor.hasTextFocus() || !last) last = editor
  }
  monaco.editor.onDidCreateEditor(follow)
  monaco.editor.getEditors().forEach(follow)

  /** The file was saved here; the host saves it too, once it has everything typed. A program may have written it, then the model follows in a moment. */
  async function saveThere({ path, text }) {
    for (let i = 0; i < 15 && files.has(path) && textOf(files.get(path).model) !== text; i++) await new Promise((r) => setTimeout(r, 100))
    if (files.has(path)) files.get(path).client.save().catch(() => {}) // onError has said why
  }

  return {
    set(now) {
      on = now
      if (on) monaco.editor.getModels().forEach(attach)
      else for (const path of [...files.keys()]) detach(path)
    },
    receive(msg) {
      // Of a project joined from another CodeSec (joined.js): the connection dropped, or is back.
      if (msg.type === 'offline') { for (const { client } of files.values()) client.offline(); return }
      if (msg.type === 'online') { for (const { client } of files.values()) client.open(); return }
      if (msg.type === 'save') { saveThere(msg); return }
      const file = files.get(msg.path)
      if (!file) return
      file.client.receive(msg)
      if (msg.type === 'saved' && textOf(file.model) === file.client.text) saved(file.model.uri)
    },
  }
}
