'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, data) => fn(data));

contextBridge.exposeInMainWorld('codesec', {
  ready: call('ready'), openFolder: call('open-folder'), openFile: call('open-file'), rescan: call('rescan'),
  exportReport: call('export'), read: call('read'), explain: call('explain'), fix: call('fix'), suppress: call('suppress'),
  models: call('models'), chat: call('chat'), webSet: call('web-set'), onChatLookup: on('chat-lookup'), onMythosProgress: on('mythos-progress'), stop: call('stop'),
  generateCode: call('generate-code'), generateStop: call('generate-stop'), generateInsert: call('generate-insert'),
  generateScaffold: call('generate-scaffold'),
  drop: (file) => ipcRenderer.invoke('open-path', webUtils.getPathForFile(file)),
  openPath: call('open-path'),
  settingsGet: call('settings-get'), settingsSet: call('settings-set'),
  projectMap: call('project-map'), checkCVEs: call('check-cves'),
  exportTargets: call('export-targets'), launchPentagi: call('launch-pentagi'), launchHexstrike: call('launch-hexstrike'),
  fuzzBuild: call('fuzz-build'), fuzzSave: call('fuzz-save'), fuzzRun: call('fuzz-run'), fuzzStop: call('fuzz-stop'),

  // Explorer / editor
  fileTree: call('file-tree'), writeFile: call('write-file'),
  createFile: call('create-file'), createFolder: call('create-folder'),
  fsRename: call('fs-rename'), explorerContextMenu: call('explorer-context-menu'),

  // Chat's agentic actions (run a command / move / copy / delete / create or write a file, approved per-use)
  agentRunAction: call('agent-run-action'),

  // Claude (Anthropic's Agent SDK working on the open project)
  claudeSend: call('claude-send'), claudeAnswer: call('claude-answer'), claudeStop: call('claude-stop'),
  claudeReset: call('claude-reset'), claudeForget: call('claude-forget'), claudeHasKey: call('claude-has-key'), claudeSetKey: call('claude-set-key'),
  claudeGuiState: call('claude-gui-state'), onClaudeGui: on('claude-gui'), claudeTermAttach: call('claude-term-attach'), claudeCommands: call('claude-commands'), codexSkills: call('codex-skills'), codexGuests: call('codex-guests'), codexGuestsState: call('codex-guests-state'), codexGuestsCommands: call('codex-guests-commands'), codexGuestsAnswer: call('codex-guests-answer'), onCodexGuestsAsk: on('codex-guests-ask'), onCodexGuests: on('codex-guests'), claudeGuests: call('claude-guests'), claudeGuestsState: call('claude-guests-state'), claudeGuestsCommands: call('claude-guests-commands'), claudeGuestsAnswer: call('claude-guests-answer'), claudeGuestsLimit: call('claude-guests-limit'), onClaudeGuestsAsk: on('claude-guests-ask'), onClaudeGuests: on('claude-guests'),onClaudeTermGui: on('claude-term-gui'), // the C# version's own screen
  claudeTermStart: call('claude-term-start'), claudeTermWrite: call('claude-term-write'),
  claudeTermResize: call('claude-term-resize'), claudeTermStop: call('claude-term-stop'),

  // Codex, opencode, Copilot, and "Include in Context": only in the C# version
  codexState: call('codex-state'), codexSignIn: call('codex-sign-in'), codexSend: call('codex-send'), codexAnswer: call('codex-answer'),
  codexStop: call('codex-stop'), codexReset: call('codex-reset'), codexForget: call('codex-forget'), onCodexGui: on('codex-gui'), onContextInclude: on('context-include'), claudeTermMode: call('claude-term-mode'),
  opencodeState: call('opencode-state'), opencodeSignIn: call('opencode-sign-in'), opencodeSend: call('opencode-send'), opencodeAnswer: call('opencode-answer'), opencodeStop: call('opencode-stop'), opencodeReset: call('opencode-reset'), opencodeForget: call('opencode-forget'), opencodeCommands: call('opencode-commands'), onOpencodeGui: on('opencode-gui'),
  opencodeGuests: call('opencode-guests'), opencodeGuestsState: call('opencode-guests-state'), opencodeGuestsCommands: call('opencode-guests-commands'), opencodeGuestsAnswer: call('opencode-guests-answer'), opencodeGuestsModel: call('opencode-guests-model'), onOpencodeGuestsAsk: on('opencode-guests-ask'), onOpencodeGuests: on('opencode-guests'),
  copilotState: call('copilot-state'), copilotSignIn: call('copilot-sign-in'), copilotSend: call('copilot-send'), copilotAnswer: call('copilot-answer'), copilotStop: call('copilot-stop'), copilotReset: call('copilot-reset'), copilotForget: call('copilot-forget'), copilotCommands: call('copilot-commands'), onCopilotGui: on('copilot-gui'),
  copilotGuests: call('copilot-guests'), copilotGuestsState: call('copilot-guests-state'), copilotGuestsCommands: call('copilot-guests-commands'), copilotGuestsAnswer: call('copilot-guests-answer'), copilotGuestsModel: call('copilot-guests-model'), onCopilotGuestsAsk: on('copilot-guests-ask'), onCopilotGuests: on('copilot-guests'),

  // The account on VixCode
  vixcode: call('vixcode'), onVixcode: on('vixcode-event'),
  // Vix, in the code tab
  vixAsk: call('vix-ask'), vixAnswer: call('vix-answer'), vixStop: call('vix-stop'), vixReset: call('vix-reset'), vixModel: call('vix-status'), vixWeb: call('vix-web'), vixChoose: call('vix-model'), onVix: on('vix-event'),

  newWindow: call('new-window'), onSettingsChanged: on('settings-changed'),

  // Discord
  discordFile: call('discord-file'), discordStatus: call('discord-status'),

  // MCP server (exposes the open project to external MCP clients)
  mcpStatus: call('mcp-status'), mcpStart: call('mcp-start'), mcpStop: call('mcp-stop'),

  // SSH: the server browser window, and the open project's link to a server folder
  sshWindow: call('ssh-window'), sshLink: call('ssh-link'), sshAuto: call('ssh-auto'),
  sshPush: call('ssh-push'), sshPushAll: call('ssh-push-all'), onSshLink: on('ssh-link'), onSshOpened: on('ssh-opened'),
  onFileOpened: on('file-opened'), onCommandPalette: on('command-palette'),

  // Run / Debug
  lintText: call('lint-text'), compileStart: call('compile-start'), compileStop: call('compile-stop'), onChecked: on('checked'),
  runStart: call('run-start'), runStop: call('run-stop'), debuggable: call('debuggable'),
  debugStart: call('debug-start'), debugSetBreakpoints: call('debug-set-breakpoints'),
  debugResume: call('debug-resume'), debugStepOver: call('debug-step-over'),
  debugStepInto: call('debug-step-into'), debugStepOut: call('debug-step-out'),
  debugEvaluate: call('debug-evaluate'), debugStop: call('debug-stop'),

  // Language servers and ghost text
  lspSync: call('lsp-sync'), lspClose: call('lsp-close'), lspAsk: call('lsp-ask'), lspAllow: call('lsp-allow'), lspOutside: call('lsp-outside'), lspHoverNamed: call('lsp-hover-named'), lspPlace: call('lsp-place'),
  onLspState: on('lsp-state'), onLspProblems: on('lsp-problems'), onLspReset: on('lsp-reset'),
  fixes: call('fixes'), ghostText: call('ghost-text'), ghostCancel: call('ghost-cancel'),

  // Terminal
  terminalStart: call('terminal-start'), terminalInput: call('terminal-input'), terminalOpen: call('terminal-open'), terminalClose: call('terminal-close'), terminalTasks: call('terminal-tasks'), terminalInterrupt: call('terminal-interrupt'),
  terminalComplete: call('terminal-complete'),

  // Extensions imported from VS Code
  vscodeStart: call('vscode-start'), onVscodeStopped: on('vscode-stopped'), vscodeFiles: call('vscode-files'), vscodeFileSet: call('vscode-file-set'), onVscodeFile: on('vscode-file'),
  extList: call('ext-list'), extImport: call('ext-import'), extRemove: call('ext-remove'), extLoad: call('ext-load'), extConvert: call('ext-convert'), onExtProgress: on('ext-progress'),

  // Git / GitHub
  gitAvailable: call('git-available'), gitStatus: call('git-status'), gitInit: call('git-init'),
  gitExcluded: call('git-excluded'), gitExclude: call('git-exclude'), gitInclude: call('git-include'), onGitIgnoreChanged: on('git-ignore-changed'), features: call('features'),
  gitStage: call('git-stage'), gitUnstage: call('git-unstage'), gitDiscard: call('git-discard'),
  gitCommit: call('git-commit'), gitConcludeMerge: call('git-conclude-merge'),
  gitCheckout: call('git-checkout'), gitNewBranch: call('git-new-branch'), gitMerge: call('git-merge'),
  gitPull: call('git-pull'), gitPush: call('git-push'), gitFetch: call('git-fetch'), gitSync: call('git-sync'),
  gitCancel: call('git-cancel'), gitNormalizeUrl: call('git-normalize-url'), gitClone: call('git-clone'),
  ghStatus: call('gh-status'), ghLogin: call('gh-login'), ghPublish: call('gh-publish'),

  // The on-device model
  trainingStatus: call('training-status'), trainingOpen: call('training-open'), logOpen: call('log-open'),
  trainingTextGet: call('training-text-get'), trainingTextSet: call('training-text-set'),
  modelStatus: call('model-status'), modelDownload: call('model-download'), modelCancel: call('model-cancel'), modelBrowse: call('model-browse'), modelRemove: call('model-remove'), modelSearch: call('model-search'), hfToken: call('hf-token'), onModelProgress: on('model-progress'),
  datasetSearch: call('dataset-search'), datasetImport: call('dataset-import'), datasetCancel: call('dataset-cancel'), datasetRemove: call('dataset-remove'), datasetPage: call('dataset-page'), datasetLook: call('dataset-look'), datasetLookMine: call('dataset-look-mine'), onDatasetProgress: on('dataset-progress'), onDatasetImported: on('dataset-imported'),
  // Cloud / collaborate
  joinLink: call('join-link'), joinStart: call('join-start'), joinCancel: call('join-cancel'), joinLeave: call('join-leave'), onJoinState: on('join-state'), onJoinEnded: on('join-ended'),
  collabStatus: call('collab-status'), collabStart: call('collab-start'), collabStop: call('collab-stop'),
  collabSetReadonly: call('collab-set-readonly'), collabNgrok: call('collab-ngrok'),
  portsState: call('ports-state'), portsAuto: call('ports-auto'), portsForward: call('ports-forward'), portsClose: call('ports-close'), portsOpen: call('ports-open'), onRemotePorts: on('remote-ports'),
  tunnelRoutes: call('tunnel-routes'), tunnelRouteAdd: call('tunnel-route-add'), tunnelRouteRemove: call('tunnel-route-remove'),
  collabDomain: call('collab-domain'), onCollabDomainStatus: on('collab-domain-status'),
  collabGuest: call('collab-guest'), collabGuestReadonly: call('collab-guest-readonly'), onCollabGuests: on('collab-guests'),
  collabLiveSend: call('collab-live-send'), collabLiveSync: call('collab-live-sync'), onCollabLive: on('collab-live'),

  onScanning: on('scanning'), onScanned: on('scanned'), onProblem: on('problem'), onFuzzLine: on('fuzz-line'),
  onRunLine: on('run-line'), onRunExit: on('run-exit'),
  onDebugPaused: on('debug-paused'), onDebugConsole: on('debug-console'), onDebugExited: on('debug-exited'),
  onTerminalData: on('terminal-data'), onTerminalState: on('terminal-state'), onGitLine: on('git-line'), onClaude: on('claude-event'),
  onClaudeTermData: on('claude-term-data'), onClaudeTermExit: on('claude-term-exit'),
  onExplorerNewStart: on('explorer-new-start'), onExplorerRenameStart: on('explorer-rename-start'),
  onPathRenamed: on('path-renamed'), onPathDeleted: on('path-deleted'),
});
