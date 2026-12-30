// VS Code's own workbench parts, connected to the extension server that vscode-host.js runs.
// Fills CodeSec's window, in a frame of its own: extensions draw in it, and must not reach what
// the app's page can do. The frame's address holds, after the #, where the server is and its token.
import { initialize, getService } from '@codingame/monaco-vscode-api'
import { IExtensionService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensions/common/extensions.service'
import { IWorkbenchExtensionEnablementService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensionManagement/common/extensionManagement.service'
import { IWorkspaceTrustManagementService, IWorkspaceTrustRequestService } from '@codingame/monaco-vscode-api/vscode/vs/platform/workspace/common/workspaceTrust.service'
import { registerExtension, ExtensionHostKind } from '@codingame/monaco-vscode-api/extensions'
import { CommandsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands'
import { MenuId, MenuRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions'
import { SyncDescriptor } from '@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/descriptors'
import { IAiEditTelemetryService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/contrib/editTelemetry/browser/telemetry/aiEditTelemetry/aiEditTelemetryService.service'
import { EditSuggestionId } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/textModelEditSource'
import { ConfigurationScope } from '@codingame/monaco-vscode-api/vscode/vs/platform/configuration/common/configurationRegistry'
import { IViewsService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/views/common/viewsService.service'
import { IConfigurationService } from '@codingame/monaco-vscode-api/vscode/vs/platform/configuration/common/configuration.service'
import { LOCAL_MACHINE_SCOPES } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/configuration/common/configuration'
import * as vscode from 'vscode'
import 'vscode/localExtensionHost'
import { createIndexedDBProviders } from '@codingame/monaco-vscode-files-service-override'
import getConfiguration from '@codingame/monaco-vscode-configuration-service-override'
import getViews, { Parts, attachPart, isPartVisibile, onPartVisibilityChange, setPartVisibility } from '@codingame/monaco-vscode-views-service-override'
import getQuickAccess from '@codingame/monaco-vscode-quickaccess-service-override'
import getExtensions from '@codingame/monaco-vscode-extensions-service-override'
import getGallery from '@codingame/monaco-vscode-extension-gallery-service-override'
import getRemoteAgent from '@codingame/monaco-vscode-remote-agent-service-override'

import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import TextMateWorker from '@codingame/monaco-vscode-textmate-service-override/worker?worker'
import OutputWorker from '@codingame/monaco-vscode-output-service-override/worker?worker'
import NotebookWorker from '@codingame/monaco-vscode-notebook-service-override/worker?worker'
import SearchWorker from '@codingame/monaco-vscode-search-service-override/worker?worker'

const start = JSON.parse(decodeURIComponent(location.hash.slice(1)))
history.replaceState(null, '', location.pathname)

import { setScreens, watchScreens } from './views.js'
import { fitLayout, startLayout, useScreenWidth } from './layout.js'
import { createLive } from './live.js'
import { loadShared, startShared, takeShared } from './shared.js'
import { offerFixes, offerSuggestions } from './help.js'
import { Registry } from '@codingame/monaco-vscode-api/vscode/vs/platform/registry/common/platform'
import { Extensions as ConfigurationExtensions } from '@codingame/monaco-vscode-api/vscode/vs/platform/configuration/common/configurationRegistry'

const tell = (message) => parent.postMessage(message, start.parent)

// Every other service needs nothing more than being there.
const others = import.meta.glob([
  '../node_modules/@codingame/monaco-vscode-{model,notifications,keybindings,languages,textmate,theme,storage,log,output,environment,explorer,scm,search,markers,preferences,workspace-trust,dialogs,lifecycle,working-copy,secret-storage,authentication,task,debug,terminal,snippets,accessibility,localization,user-data-profile,testing,notebook,view-status-bar,view-banner,view-title-bar}-service-override/index.js',
], { eager: true, import: 'default' })

// Languages, colouring and icons. The server has VS Code's other built-in extensions.
import.meta.glob('../node_modules/@codingame/monaco-vscode-*-default-extension/index.js', { eager: true })

const workers = { editorWorkerService: EditorWorker, TextMateWorker, OutputLinkDetectionWorker: OutputWorker, NotebookEditorWorker: NotebookWorker, LocalFileSearchWorker: SearchWorker }
window.MonacoEnvironment = {
  getWorker(_id, label) {
    const W = workers[label]
    if (!W) throw new Error(`There is no worker for ${label}.`)
    return new W()
  },
}

const FONT = "'Cascadia Code', Consolas, monospace"
const userData = await createIndexedDBProviders()
await loadShared(userData, start.shared)

const DARK = 'Dark Modern', LIGHT = 'Light Modern'
const both = (accent, on, line, bg, bar, side, raised, chosen, text) => ({
  'quickInput.background': bar, 'editorWidget.background': bar, 'menu.background': bar, 'editorHoverWidget.background': bar, 'editorSuggestWidget.background': bar, 'notifications.background': bar,
  'input.background': raised, 'dropdown.background': raised, 'quickInputList.focusBackground': chosen, 'list.activeSelectionBackground': chosen, 'list.focusBackground': chosen, 'menu.selectionBackground': chosen, 'list.hoverBackground': raised, 'list.inactiveSelectionBackground': raised,
  'quickInputList.focusForeground': text, 'list.activeSelectionForeground': text, 'menu.selectionForeground': text,
  'button.secondaryBackground': raised, 'widget.border': line, 'menu.border': line,
  'editor.background': bg, 'editorGutter.background': bg, 'sideBar.background': bg, 'activityBar.background': side, 'panel.background': bg,
  'editorGroupHeader.tabsBackground': bar, 'tab.activeBackground': bg, 'tab.inactiveBackground': bar, 'tab.activeBorderTop': accent,
  'statusBar.background': bar, 'statusBar.noFolderBackground': bar, 'statusBar.border': line, 'statusBarItem.remoteBackground': accent, 'statusBarItem.remoteForeground': on,
  'activityBar.activeBorder': accent, 'activityBarBadge.background': accent, 'activityBarBadge.foreground': on,
  'button.background': accent, 'button.hoverBackground': accent, 'extensionButton.prominentBackground': accent, 'extensionButton.prominentForeground': on, 'extensionButton.prominentHoverBackground': accent, 'button.secondaryHoverBackground': chosen, 'button.foreground': on, focusBorder: accent, 'sash.hoverBorder': accent, 'textLink.foreground': accent,
  'sideBar.border': line, 'activityBar.border': line, 'editorGroup.border': line, 'tab.border': line, 'panel.border': line, 'editorGroupHeader.tabsBorder': line,
})
// The program around it may have a look of its own: { dark, light }, each { parts, colors, tokens } (csharp/CodeSec.App/look/editor.json).
const { dark, light } = start.look || {}
const coloured = (look, ...usual) => ({ ...both(...(look?.parts || usual)), ...look?.colors })
// What a person has not set themselves in VS Code's settings.
const DEFAULTS = {
  'workbench.colorTheme': start.light ? LIGHT : DARK,
  'workbench.colorCustomizations': {
    [`[${DARK}]`]: coloured(dark, '#39d6c9', '#06211f', '#1c2433', '#0b0e14', '#10151f', '#0a0e17', '#141a28', '#1c2740', '#e3e8f5'),
    [`[${LIGHT}]`]: coloured(light, '#0a766e', '#ffffff', '#d5dbe7', '#f8f9fc', '#eaeef6', '#eef1f7', '#ffffff', '#d6e2f8', '#0d1420'),
  },
  ...(start.look && { 'editor.tokenColorCustomizations': { [`[${DARK}]`]: dark.tokens, [`[${LIGHT}]`]: light.tokens } }),
  'editor.fontFamily': FONT, 'editor.fontSize': 13, 'terminal.integrated.fontFamily': FONT, 'terminal.integrated.fontSize': 13,
  'editor.minimap.enabled': false,
  'telemetry.telemetryLevel': 'off',
  'extensions.autoCheckUpdates': false,
  'security.workspace.trust.startupPrompt': 'never', // asked below: VS Code itself asks seconds later, and only with the focus
  'security.workspace.trust.untrustedFiles': 'prompt',
  'workbench.startupEditor': 'none',
  'workbench.editor.useModal': 'off', // settings, shortcuts and an extension's page open as tabs: these packages cannot show them in a window on top
}

// VS Code refuses to start without a size, which the frame lacks while it is hidden.
while (!innerWidth || !innerHeight) await new Promise((done) => setTimeout(done, 100))
startLayout()

// Grey suggestions, also those of extensions, are given a number by a service that reports how
// they are used. This one only gives the number.
class NoEditTelemetry {
  createSuggestionId() { return EditSuggestionId.newId((kind) => `${kind}-${crypto.randomUUID()}`) }
  handleCodeAccepted() {}
  handleCodeRejected() {}
}

// To VS Code, the extension server is another computer, with settings of its own: many of an
// extension's settings would only be found under "Remote". On this computer, all are the user's.
const here = !start.where
if (here) {
  LOCAL_MACHINE_SCOPES.push(ConfigurationScope.MACHINE, ConfigurationScope.MACHINE_OVERRIDABLE, ConfigurationScope.APPLICATION_MACHINE)
  document.body.classList.add('here')
}

const folder = start.folder && vscode.Uri.from({ scheme: 'vscode-remote', authority: start.authority, path: start.folder })
await initialize({
  ...Object.assign({}, ...Object.values(others).map((get) => get())),
  ...getConfiguration(),
  ...getViews(),
  ...getQuickAccess({ isKeybindingConfigurationVisible: () => true, shouldUseGlobalPicker: () => true }),
  ...getExtensions({ enableWorkerExtensionHost: false }),
  ...getGallery({ webOnly: false }),
  ...getRemoteAgent({ scanRemoteExtensions: true }),
  [IAiEditTelemetryService.toString()]: new SyncDescriptor(NoEditTelemetry, [], true),
}, document.body, {
  remoteAuthority: start.authority,
  connectionToken: start.token,
  enableWorkspaceTrust: true,
  configurationDefaults: DEFAULTS,
  windowIndicator: { label: start.where ? `$(remote) ${start.where}` : 'CodeSec', tooltip: start.where ? `Files, terminals and extensions are on ${start.where}` : 'Extensions run on this computer', command: '' },
  workspaceProvider: { trusted: false, workspace: folder ? { folderUri: folder } : undefined,
    // CodeSec opens projects, as it scans them too.
    async open(target) { if (target?.folderUri) tell({ type: 'open-path', path: target.folderUri.path, here: target.folderUri.authority === start.authority, local: /^127\.0\.0\.1:/.test(target.folderUri.authority) }); else if (!target) tell({ type: 'new-window' }); return true } },
  productConfiguration: {
    nameShort: 'CodeSec', nameLong: 'CodeSec', commit: start.commit, quality: 'stable',
    extensionsGallery: {
      serviceUrl: 'https://open-vsx.org/vscode/gallery',
      resourceUrlTemplate: 'https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}',
      extensionUrlTemplate: 'https://open-vsx.org/vscode/gallery/{publisher}/{name}/latest',
      controlUrl: '', nlsBaseUrl: '',
    },
  },
}, { userHome: vscode.Uri.file('/') })

// The same for settings that extensions change themselves, unless there is one among the server's already: that one counts.
if (here) {
  const settings = await getService(IConfigurationService)
  const where = settings.toEditableConfigurationTarget
  if (typeof where !== 'function') throw new Error('Where settings are saved is different in this version: see VSCODE.md.')
  const [local, remote] = [where.call(settings, 3), where.call(settings, 4)] // USER_LOCAL and USER_REMOTE
  settings.toEditableConfigurationTarget = (target, key) => {
    const to = where.call(settings, target, key)
    return to === remote && settings.inspect(key).userRemoteValue === undefined ? local : to
  }
}

// VS Code starts the extensions that need a trusted folder when trust is given, but not when
// that happens before it has finished loading. This asks again once it has; ones that already
// run are left alone.
const trust = await getService(IWorkspaceTrustManagementService)
const startTrusted = async () => {
  if (!trust.isWorkspaceTrusted()) return
  await (await getService(IExtensionService)).whenInstalledExtensionsRegistered()
  await (await getService(IWorkbenchExtensionEnablementService)).updateExtensionsEnablementsWhenWorkspaceTrustChanges()
}
trust.onDidChangeTrust(startTrusted)
startTrusted()

const PARTS = [[Parts.ACTIVITYBAR_PART, 'activity'], [Parts.SIDEBAR_PART, 'sidebar'], [Parts.EDITOR_PART, 'editors'], [Parts.PANEL_PART, 'panel'], [Parts.AUXILIARYBAR_PART, 'auxiliary'], [Parts.STATUSBAR_PART, 'status']]
for (const [part, id] of PARTS) {
  const box = document.getElementById(id)
  const sash = document.getElementById(`${id}-sash`)
  attachPart(part, box)
  const show = (visible) => { box.style.display = visible ? '' : 'none'; if (sash) sash.style.display = visible ? '' : 'none'; if (id === 'sidebar' || id === 'auxiliary') fitLayout() }
  show(isPartVisibile(part))
  onPartVisibilityChange(part, show)
}
// The first time, the code gets the room: the terminal opens with Ctrl+` and would ask for trust by itself.
if (!localStorage.getItem('opened-before')) {
  localStorage.setItem('opened-before', '1')
  setPartVisibility(Parts.PANEL_PART, false)
  setPartVisibility(Parts.AUXILIARYBAR_PART, false)
}
/* "Include in Context", for the chats of the C# version (CodeSec.App/look/chats.js). */
let offered = []
function offerContext(on) {
  for (const o of offered) o.dispose()
  offered = []
  if (!start.context || !on) return
  const id = 'codesec.include', command = { id, title: { value: 'Include in Context', original: 'Include in Context' } }
  offered.push(CommandsRegistry.registerCommand(id, (_services, uri, uris) => {
    const editor = vscode.window.activeTextEditor
    const files = (Array.isArray(uris) && uris.length ? uris : [uri?.path ? uri : editor?.document.uri]).filter((u) => u?.path).map((u) => relative(u)).filter(Boolean)
    // Of the editor's own menu, a selection counts; of the explorer's and a tab's, the files.
    const fromList = Array.isArray(uris) || (uris && typeof uris === 'object' && 'groupId' in uris)
    if (!fromList && editor && !editor.selection.isEmpty && relative(editor.document.uri)) {
      const { selection: s, document } = editor
      tell({ type: 'include', selection: { file: relative(document.uri), from: s.start.line + 1, to: s.end.line + (s.end.character || s.isSingleLine ? 1 : 0), text: document.getText(s) } })
    } else if (files.length) tell({ type: 'include', files })
    else tell({ type: 'problem', text: 'Only files of the open project can be included.' })
  }))
  for (const [menu, group] of [[MenuId.ExplorerContext, 'navigation'], [MenuId.EditorTitleContext, '1_codesec'], [MenuId.EditorContext, 'navigation']]) offered.push(MenuRegistry.appendMenuItem(menu, { command, group, order: 100 }))
  offered.push(MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command: { ...command, category: 'CodeSec' } }))
}
const screens = { ai: !!start.ai, vix: !!start.vix, hide: start.hide || [] } // the C# version has one screen for all its chats
setScreens(screens)
offerContext(screens.ai)

/* Vix, in the right-hand bar. */
const views = await getService(IViewsService)
let vixOpen = false // whether the bar was opened for her, and not closed since
async function showVix(focus) {
  vixOpen = false
  setPartVisibility(Parts.AUXILIARYBAR_PART, true)
  await views.openView('codesec.vix', focus)
  vixOpen = isPartVisibile(Parts.AUXILIARYBAR_PART)
}
function hideVix() {
  vixOpen = false
  setPartVisibility(Parts.AUXILIARYBAR_PART, false)
}
onPartVisibilityChange(Parts.AUXILIARYBAR_PART, (visible) => { if (!visible && vixOpen) { vixOpen = false; tell({ type: 'vix-closed' }) } })
if (screens.ai && screens.vix) showVix(false)
watchScreens((now) => tell({ type: 'views', ...now }), useScreenWidth)

// These would look for folders through the server; CodeSec has this computer's own dialogs.
for (const [id, type] of [['workbench.action.files.openFolder', 'open-folder'], ['workbench.action.files.openFolderViaWorkspace', 'open-folder'], ['workbench.action.files.openFile', 'open-file'], ['workbench.action.files.openFileFolder', 'open-folder'], ['workbench.action.newWindow', 'new-window']]) CommandsRegistry.registerCommand(id, () => tell({ type }))

/* ---- what CodeSec and this page tell each other ---- */
await registerExtension({ name: 'bridge', publisher: 'codesec', version: '1.0.0', engines: { vscode: '*' } }, ExtensionHostKind.LocalProcess).setAsDefaultApi()
const found = vscode.languages.createDiagnosticCollection('CodeSec')
const LEVEL = { critical: vscode.DiagnosticSeverity.Error, high: vscode.DiagnosticSeverity.Error, medium: vscode.DiagnosticSeverity.Warning, low: vscode.DiagnosticSeverity.Information }

const relative = (uri) => {
  if (!folder || uri.scheme !== folder.scheme) return null
  const base = `${folder.path.toLowerCase()}/`
  return uri.path.toLowerCase().startsWith(base) ? uri.path.slice(base.length) : null
}
const commands = new Map()
const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
status.command = 'codesec.findings.focus'

// Questions to the app, answered with a 'reply'.
const waiting = new Map()
let asked = 0
const ask = (what, data) => new Promise((resolve, reject) => { waiting.set(++asked, { resolve, reject }); tell({ ...data, type: 'ask', id: asked, what }) })

offerFixes({ ask, relative, explain: (file, ruleId, line) => tell({ type: 'explain', file, ruleId, line }) })
const suggestions = offerSuggestions({ ask, relative })
const live = createLive({
  send: (msg) => tell({ type: 'live', msg }),
  relative,
  problem: (text) => tell({ type: 'problem', text }),
  // The file on disk has this text already; saving it here too only clears the mark for unsaved changes.
  saved(uri) { const d = vscode.workspace.textDocuments.find((x) => x.uri.toString() === uri.toString()); if (d && d.isDirty) d.save() },
})
// While sharing, a guest's save must not look like somebody else's change to the file.
const sharing = { overrides: { 'files.saveConflictResolution': 'overwriteFileOnDisk' } }
let shared = false

const requests = {
  reply({ id, error, result }) {
    const w = waiting.get(id)
    waiting.delete(id)
    if (w) { if (error) w.reject(new Error(error)); else w.resolve(result) }
  },
  'user-file': ({ name, text }) => takeShared(name, text),
  suggestions({ on }) { suggestions.set(on) },
  live({ on }) {
    if (on !== shared) Registry.as(ConfigurationExtensions.Configuration)[on ? 'registerDefaultConfigurations' : 'deregisterDefaultConfigurations']([sharing])
    shared = on
    live.set(on)
  },
  'live-msg': ({ msg }) => live.receive(msg),
  // Without its only view the right-hand bar closes by itself: that is not the user hiding her.
  ai({ on }) { if (on !== screens.ai) offerContext(on); screens.ai = on; if (!on) vixOpen = false; setScreens(screens) },
  /** open: also when she is only out of sight, behind another view or in a closed bar. */
  async vix({ on, open }) {
    if (on === screens.vix && !(on && open)) return
    screens.vix = on
    if (!on) hideVix()
    setScreens(screens)
    if (on) await showVix(!!open)
  },
  theme({ light }) { return vscode.workspace.getConfiguration('workbench').update('colorTheme', light ? LIGHT : DARK, vscode.ConfigurationTarget.Global) },
  show({ id }) { return vscode.commands.executeCommand(`codesec.${id}.focus`) },
  run({ command }) { return vscode.commands.executeCommand(command) },
  save() { return vscode.workspace.saveAll(false) },
  /** CodeSec's commands, in VS Code's palette. Choosing one tells the app, which runs it. */
  commands({ list }) {
    for (const { id, title } of list) {
      if (commands.has(id)) continue
      const command = `codesec.run.${id}`
      commands.set(id, CommandsRegistry.registerCommand(command, () => tell({ type: 'command', id })))
      MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command: { id: command, title: { value: title, original: title }, category: 'CodeSec' } })
    }
  },
  /** CodeSec's findings, as problems in this editor. */
  findings({ results }) {
    const count = results.reduce((n, r) => n + r.findings.length, 0)
    status.text = `$(shield) ${count}`
    status.tooltip = `CodeSec: ${count} security finding${count === 1 ? '' : 's'}`
    status.show()
    found.clear()
    if (!folder) return
    for (const { file, findings } of results) {
      found.set(vscode.Uri.joinPath(folder, file), findings.map((f) => {
        const d = new vscode.Diagnostic(new vscode.Range(f.line, f.col, f.endLine, f.endCol), `${f.title}: ${f.why}`, LEVEL[f.severity])
        d.source = 'CodeSec'
        d.code = f.ruleId
        return d
      }))
    }
  },
  async open({ file, path, line, col = 0 }) {
    const uri = path ? vscode.Uri.from({ scheme: 'vscode-remote', authority: start.authority, path }) : vscode.Uri.joinPath(folder, file)
    await vscode.window.showTextDocument(uri, { preview: true, selection: line == null ? undefined : new vscode.Range(line, col, line, col) })
  },
  /** Installs by id from Open VSX, one after the other. */
  async install({ ids }) {
    const failed = {}
    for (const id of ids) {
      try { await vscode.commands.executeCommand('workbench.extensions.installExtension', id) } catch (err) { failed[id] = String(err.message || err) }
      parent.postMessage({ type: 'installed', id, error: failed[id] || null }, start.parent)
    }
    return { failed }
  },
}
addEventListener('message', async (event) => {
  if (event.source !== parent || !Object.hasOwn(requests, event.data?.type)) return
  if (event.data.type === 'reply' || event.data.type === 'live-msg') { requests[event.data.type](event.data); return }
  let answer
  try { answer = { result: await requests[event.data.type](event.data) } } catch (err) { answer = { error: String(err.message || err) } }
  parent.postMessage({ type: 'answer', to: event.data.type, ...answer }, start.parent)
})
// What the app's screens need to know: the file being looked at, and which have unsaved changes.
const active = () => { const e = vscode.window.activeTextEditor; tell({ type: 'active', file: e ? relative(e.document.uri) : null }) }
let unsaved = new Set()
const dirty = () => { unsaved = new Set(vscode.workspace.textDocuments.filter((d) => d.isDirty).map((d) => d.uri.toString())); tell({ type: 'dirty', files: vscode.workspace.textDocuments.filter((d) => d.isDirty).map((d) => relative(d.uri) || d.uri.path) }) }
vscode.window.onDidChangeActiveTextEditor(active)
vscode.workspace.onDidChangeTextDocument(({ document }) => { if (document.isDirty !== unsaved.has(document.uri.toString())) dirty() })
vscode.workspace.onDidSaveTextDocument(({ uri }) => { dirty(); tell({ type: 'saved', file: relative(uri) }) })
vscode.workspace.onDidCloseTextDocument(dirty)

/** The theme's colours, for the rest of the window. */
const COLOURS = ['foreground', 'descriptionForeground', 'errorForeground', 'focusBorder', 'contrastBorder', 'textLink.foreground', 'textCodeBlock.background', 'widget.border', 'editor.background', 'editor.foreground', 'editor.selectionBackground', 'editorWidget.background', 'editorWarning.foreground', 'editorError.foreground', 'editorInfo.foreground', 'editorGroup.border', 'input.background', 'input.border', 'dropdown.border', 'menu.background', 'quickInput.background', 'quickInputList.focusBackground', 'list.hoverBackground', 'list.activeSelectionBackground', 'list.warningForeground', 'toolbar.hoverBackground', 'progressBar.background', 'activityBarBadge.background', 'sideBar.background', 'sideBar.border', 'panel.background', 'panel.border', 'tab.border', 'tab.inactiveBackground', 'tab.inactiveForeground', 'statusBar.background', 'statusBar.foreground', 'terminal.background', ...['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'].flatMap((c) => [`terminal.ansi${c}`, `terminal.ansiBright${c}`])]
const probe = document.createElement('canvas').getContext('2d')
function colours() {
  const css = getComputedStyle(document.body)
  const colors = {}
  for (const id of COLOURS) {
    const value = css.getPropertyValue(`--vscode-${id.replace(/\./g, '-')}`).trim()
    if (!value) continue
    probe.clearRect(0, 0, 1, 1); probe.fillStyle = value; probe.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data
    colors[id] = `#${[r, g, b, a].map((n) => n.toString(16).padStart(2, '0')).join('')}`
  }
  const { kind } = vscode.window.activeColorTheme
  const light = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
  const theme = vscode.workspace.getConfiguration('workbench').get('colorTheme')
  tell({ type: 'colours', own: theme === DARK || theme === LIGHT, theme: { uiTheme: light ? 'vs' : 'vs-dark', colors } })
}
const soon = () => setTimeout(colours, 60) // the page's own styles change a moment later
vscode.window.onDidChangeActiveColorTheme(soon)

if (start.debug) window.vscodeForTests = vscode
await startShared(userData, (name, text) => tell({ type: 'user-file', name, text }))
tell({ type: 'ready' })

/** Extensions and tasks can run a project's own code, so they wait for a yes. A no is remembered. */
async function askTrust() {
  await trust.workspaceTrustInitialized
  const key = `restricted ${start.where ? `${start.where} ` : ''}${folder?.path.toLowerCase()}`
  if (!folder || trust.isWorkspaceTrusted() || localStorage.getItem(key)) return
  const buttons = [{ label: 'Trust folder', type: 'ContinueWithTrust' }, { label: 'Restricted mode', type: 'Cancel' }]
  const message = `Extensions and tasks can then run code from "${folder.path.split('/').pop()}" on ${start.where || 'your computer'}. In restricted mode you can still read, edit and scan it, but most extensions and the terminal stay off. You can change this later in the status bar.`
  // Through VS Code's own service: a terminal that is open asks too, and the two become one question.
  try { await (await getService(IWorkspaceTrustRequestService)).requestWorkspaceTrust({ buttons, message }) } catch { localStorage.setItem(key, '1') }
}
askTrust()
active()
soon()
if (start.file) requests.open({ file: start.file }).catch(() => {})
