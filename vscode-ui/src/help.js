// What CodeSec adds while editing: fixes for what it found, and Vix's suggestions in grey.
// ask(what, data) is answered by the app; this page has no way to do either itself.
import * as vscode from 'vscode'

/** The light bulb on a line with a finding. Works on the text as it is now, saved or not. */
export function offerFixes({ ask, relative, explain }) {
  let last = {} // the answer for one version of one file
  const findingsIn = (document, file) => {
    const { version } = document
    if (last.document !== document || last.version !== version) last = { document, version, answer: ask('fixes', { file, text: document.getText() }) }
    return last.answer
  }
  vscode.commands.registerCommand('codesec.explain', explain)
  vscode.languages.registerCodeActionsProvider({ scheme: 'vscode-remote' }, {
    async provideCodeActions(document, range, context, token) {
      const file = relative(document.uri)
      if (!file || (context.only && !context.only.contains(vscode.CodeActionKind.QuickFix))) return []
      const { version } = document
      const here = (await findingsIn(document, file)).filter((f) => f.line <= range.end.line && f.endLine >= range.start.line)
      if (token.isCancellationRequested || document.version !== version) return []
      const actions = []
      const add = (title, f, more) => { const a = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix); a.diagnostics = context.diagnostics.filter((d) => d.source === 'CodeSec' && d.code === f.ruleId && d.range.start.line === f.line); actions.push(Object.assign(a, more)) }
      const change = (fill) => { const edit = new vscode.WorkspaceEdit(); fill(edit); return edit }
      for (const f of here) if (f.edits) add(`CodeSec: ${f.editTitle}`, f, { isPreferred: true, edit: change((e) => f.edits.forEach((x) => e.replace(document.uri, new vscode.Range(document.positionAt(x.start), document.positionAt(x.end)), x.text))) })
      for (const f of here) {
        add(`CodeSec: explain "${f.title}"`, f, { command: { command: 'codesec.explain', title: 'Explain', arguments: [file, f.ruleId, f.line] } })
        if (f.ignore) add(`CodeSec: ignore "${f.title}" on this line`, f, { edit: change((e) => e.insert(document.uri, new vscode.Position(f.line, 0), f.ignore + (document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'))) })
      }
      return actions
    },
  }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] })
}

const DELAY = 150 // ms without typing before the model is asked
/** Grey text at the cursor: Tab takes it, Ctrl+Right takes a word. */
export function offerSuggestions({ ask, relative }) {
  let on = false
  let seen = [] // { before, after, text }: typing along with one, or going back to it, needs no new question
  let recent = [] // files looked at lately, the last one first
  const looked = (e) => { const file = e && relative(e.document.uri); if (file) recent = [file, ...recent.filter((f) => f !== file)].slice(0, 7) }
  looked(vscode.window.activeTextEditor)
  vscode.window.onDidChangeActiveTextEditor(looked)
  let pause = 0 // when to try again after the model could not be reached
  vscode.languages.registerInlineCompletionItemProvider([{ scheme: 'vscode-remote' }, { scheme: 'untitled' }], {
    async provideInlineCompletionItems(document, position, context, token) {
      if (!on) return null
      const asked = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke
      if (!asked && Date.now() < pause) return null
      // While the suggestion list is open, go on from what is selected in it.
      const chosen = context.selectedCompletionInfo
      const range = chosen ? chosen.range : new vscode.Range(position, position)
      const all = document.getText()
      const before = all.slice(0, document.offsetAt(range.start)) + (chosen ? chosen.text : '')
      const after = all.slice(document.offsetAt(range.end))
      const show = (text) => (text ? [new vscode.InlineCompletionItem((chosen ? chosen.text : '') + text, range)] : null)
      const had = seen.find((s) => s.after === after && before.startsWith(s.before) && s.before.length + s.text.length > before.length && (s.before + s.text).startsWith(before))
      if (had) return show((had.before + had.text).slice(before.length))
      await new Promise((done) => { const t = setTimeout(done, asked ? 0 : DELAY); token.onCancellationRequested(() => { clearTimeout(t); done() }) })
      if (token.isCancellationRequested) return null
      const cancel = token.onCancellationRequested(() => ask('suggest-cancel', {}))
      try {
        const file = relative(document.uri)
        const text = await ask('suggest', { before: before.slice(-20000), after: after.slice(0, 2000), file, recent: recent.filter((f) => f !== file) })
        if (token.isCancellationRequested) return null
        if (text) seen = [{ before, after, text }, ...seen].slice(0, 20)
        return show(text)
      } catch { pause = Date.now() + 30000; return null } finally { cancel.dispose() }
    },
  })
  return { set(now) { on = now; pause = 0; seen = [] } }
}
