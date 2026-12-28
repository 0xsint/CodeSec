// The user's settings and keyboard shortcuts, the same in every CodeSec window. The workbench keeps
// them in this page's storage, which each window has for itself; the app keeps the common ones in
// files (editor-settings.js), gives them at the start, and passes changes on both ways.
import { getService } from '@codingame/monaco-vscode-api'
import { IFileService } from '@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files.service'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { VSBuffer } from '@codingame/monaco-vscode-api/vscode/vs/base/common/buffer'
import { parse } from '@codingame/monaco-vscode-api/vscode/vs/base/common/json'
import { initFile } from '@codingame/monaco-vscode-files-service-override'

const FILES = { settings: '{}', keybindings: '[]' } // and what they are when empty
const uriOf = (name) => URI.from({ scheme: 'vscode-userdata', path: `/User/${name}.json` })
const count = (value) => Object.keys(value || {}).length
const known = {}

/** What this window had before windows shared them, with the common ones; those count. */
function combine(own, shared) {
  const [mine, theirs] = [parse(own), parse(shared)]
  if (!count(mine)) return shared
  if (!count(theirs)) return own
  const all = Array.isArray(theirs)
    ? [...(Array.isArray(mine) ? mine : []).filter((m) => !theirs.some((t) => JSON.stringify(t) === JSON.stringify(m))), ...theirs]
    : { ...mine, ...theirs }
  return count(all) === count(theirs) ? shared : JSON.stringify(all, null, 4)
}

/** Before the workbench starts. `shared`: { settings, keybindings }, each a text or null. */
export async function loadShared(provider, shared) {
  const before = !localStorage.getItem('settings-shared')
  for (const [name, empty] of Object.entries(FILES)) {
    let own = empty
    try { own = new TextDecoder().decode(await provider.readFile(uriOf(name))) } catch { /* none yet */ }
    const common = shared?.[name] ?? null
    const text = common === null ? own : before ? combine(own, common) : common
    known[name] = common ?? empty
    await initFile(uriOf(name), text, { overwrite: true })
  }
}

/** Once it runs. `save(name, text)` passes a change on to the app. */
export async function startShared(provider, save) {
  const files = await getService(IFileService)
  const look = async () => {
    for (const name of Object.keys(FILES)) {
      let text
      try { text = (await files.readFile(uriOf(name))).value.toString() } catch { continue }
      if (text === known[name]) continue
      known[name] = text
      save(name, text)
    }
  }
  let timer
  provider.onDidChangeFile(() => { clearTimeout(timer); timer = setTimeout(look, 100) })
  await look()
  localStorage.setItem('settings-shared', '1')
}

/** Another window changed them. */
export async function takeShared(name, text) {
  if (!Object.hasOwn(FILES, name) || text === known[name]) return
  known[name] = text
  await (await getService(IFileService)).writeFile(uriOf(name), VSBuffer.fromString(text))
}
