'use strict';
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { createBackend } = require('./backend');
const { createRemote } = require('./remote');
const git = require('./git');
const collab = require('./collab');
const { createJoined, clearEmpty } = require('./joined');
const appLink = require('./app-link');
const cloudflared = require('./cloudflared');
const mcpModule = require('./mcp');
const web = require('./web');
const { createClaude } = require('./claude');
const { createTerminal } = require('./claude-terminal');
const claudeMemory = require('./claude-memory');
const { toMarkdown, toSarif, explainRule } = require('./engine/report');
const { renderMarkdown } = require('./engine/chat-view');
const { languageFor, scan: scanCode } = require('./engine/scanner');
const ai = require('./engine/ai');
const training = require('./engine/training');
const fuzz = require('./engine/fuzz');
const osv = require('./engine/osv');
const bridge = require('./engine/bridge');
const knowledge = require('./engine/knowledge');
const agentModule = require('./engine/agent');
const model = require('./model');
const modelTools = model; // where a request's own `model` hides that name
const mythos = require('./engine/mythos');
const codegen = require('./engine/codegen');
const { createVix, sizeFor, isVix, SIZES } = require('./vix');
const { createVixcode, isKey, split: splitUpload, titleOf, groupLinks, BASE: VIXCODE } = require('./vixcode');
const { createSecrets } = require('./secrets');
const uploadRules = require('./upload-rules');
const { createTasks } = require('./tasks');
const { isSecret, projectFiles, readText, SKIP_DIRS } = require('./vix-context');
const { EDITS: VIX_EDITS, RUNS: VIX_RUNS } = require('./vix-tools');
const { client, full } = require('./ollama-client');
const { createDiscord, activityFor, joinLink, readSecret, appIdOf, CLIENT_ID } = require('./discord');
const { sessionFolder, claim, tunnelFor } = require('./instances');
const { openConsole } = require('./console-window');
const { windowColor } = require('./window-color');
const { isLightTheme } = require('./ui/theme-colors');
const { makeStore } = require('./settings');
const { lint } = require('./lint');
const { createLsp } = require('./lsp');
const ghost = require('./ghost');
const { focusOf } = require('./ghost-context');
const { walk, excluder, resolveInside, fixesFor, replaceFile, resolveNewInside } = require('./files');
const vscodeImport = require('./vscode-import');
const windowsMenu = require('./explorer-menu');
const vscodeHost = require('./vscode-host');
const { makeEditorSettings } = require('./editor-settings');
// Beside the app's archive once it is installed: programs cannot be started from inside that.
const vscodeHome = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'vscode-server');
const vscodeRemote = require('./vscode-remote');
const { createSsh } = require('./ssh-window');
const { createOutside, relativeInside } = require('./outside');

const store = makeStore(app.getPath('userData'));
let settings = store.read();
let uiTheme = null; // the VS Code theme in use, as { uiTheme, colors }
/** Windows, menus and dialogs all follow this. */
function applyAppearance() {
  const id = settings.extensions.theme;
  const theme = id ? extensionStore.all().flatMap((e) => e.themes).find((t) => t.id === id) : null;
  uiTheme = theme ? { uiTheme: theme.uiTheme, colors: theme.colors } : null;
  if (uiTheme) nativeTheme.themeSource = isLightTheme(uiTheme) ? 'light' : 'dark';
  else nativeTheme.themeSource = ['light', 'system'].includes(settings.appearance) ? settings.appearance : 'dark';
  for (const w of BrowserWindow.getAllWindows()) if (w !== win) w.webContents.send('ui-theme', uiTheme); // `win` has the themes itself
}
nativeTheme.on('updated', () => { for (const w of BrowserWindow.getAllWindows()) w.setBackgroundColor(windowColor()); });

let win = null;
let open = null; // the open project, here or on a server: { root, only, results, summary, info, godot, portLive }
let remote = null; // the project's backend when it is on a server (remote.js); `local` serves folders of this computer
let chatAbort = null;
let genAbort = null;
let ghostAbort = null;
let answered = 0; // when the last of them ended
let answering = 0; // chat and generate requests under way; ghost text does not get in their way
let modelAbort = null; // while the on-device model downloads
const extensionStore = vscodeImport.createStore(path.join(app.getPath('userData'), 'extensions'));
applyAppearance();
let vscodeRunning = null; // the extension server (vscode-host.js), once the vscode tab has started it
let vscodeStop = () => {};
let vscodePage = null; // what serves the editor's page
let vscodeThere = null; // the one of a project on a server: { of: remote, ready, stop }
const vscodeDeclined = new Set(); // servers the user did not want it on
let sharing = null; // { port, publicUrl, domainUrl, forward } while "Cloud" sharing is on
let ngrokProc = null;
let domainTunnel = null; // the Cloudflare Tunnel to the user's own domain, also while it starts
let domainClaim = null; // gives the tunnel to that domain back to other CodeSec windows
let routeClearing = null; // while the route to that domain is cleared at Cloudflare
let explorerClipboard = null; // { rel, mode: 'move' | 'copy' } set by Cut/Copy in the Explorer context menu
let mcpSession = null; // { handle, port, token } while the MCP server is on

// The Claude API key, encrypted by the OS and kept out of the settings file (which the renderer can read).
const claudeKeyFile = path.join(app.getPath('userData'), 'claude-key.bin');
function readClaudeKey() {
  try { return safeStorage.decryptString(fs.readFileSync(claudeKeyFile)); } catch { return ''; }
}

/* The user's account on VixCode (see vixcode.js). Its tokens are kept like the Claude key: encrypted, for this user of the computer only. */
const vixcodeFile = path.join(app.getPath('userData'), 'vixcode.bin');
let vixcodeHere = null; // where nothing can be encrypted, the sign-in lasts until CodeSec is closed
const canEncrypt = () => safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
const vixcode = createVixcode({
  // Another address is only for tests, and never in the installed app.
  base: (!app.isPackaged && process.env.CODESEC_VIXCODE) || VIXCODE,
  clientId: () => settings.vixcode.clientId,
  openBrowser: (url) => shell.openExternal(url),
  lock: () => claim('vixcode', app.getPath('userData')),
  store: {
    read() {
      if (vixcodeHere) return vixcodeHere;
      try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(vixcodeFile))); } catch { return null; }
    },
    write(tokens) {
      vixcodeHere = null;
      if (!tokens) fs.rmSync(vixcodeFile, { force: true });
      else if (canEncrypt()) replaceFile(vixcodeFile, safeStorage.encryptString(JSON.stringify(tokens)));
      else vixcodeHere = tokens;
    },
  },
});
let tasks = null; // coding tasks on this computer, see tasks.js
let vixcodeUpload = null; // ends the upload under way

const memory = claudeMemory.createMemory(path.join(app.getPath('userData'), 'claude-memory'));
let claudeProject = null; // whose conversation Claude is in; a key of `memory`
const claudeSessions = () => (remote ? remote.claudeSessions : claudeMemory.localSessions);
const claude = createClaude({
  scan: () => backend().invoke('tool', 'scan_project', {}),
  onEvent: (e) => {
    if (e.type === 'session') { memory.update(claudeProject, { panel: e.id }); return; }
    if (e.type === 'text' || e.type === 'tool') memory.add(claudeProject, e);
    send('claude-event', forWindow(e));
  },
});

const forWindow = (e) => (e.type === 'text' ? { type: 'text', html: renderMarkdown(e.text) } : e);

const claudeTermLocal = createTerminal({
  onData: (d) => send('claude-term-data', d),
  onExit: (code) => send('claude-term-exit', code),
});

/* Discord: what it shows about CodeSec, and the button that leads to a share (see discord.js). */
const discordSince = Date.now();
let discordFile = ''; // the name of the file on screen
let discordTurn = 0;
let discordTimer = null;
/** A game invite was accepted in Discord: the share opens in the browser. */
function openInvite(secret) {
  const link = readSecret(secret);
  if (link) return shell.openExternal(link);
  send('problem', 'That Discord invite does not lead to a CodeSec share.');
  return Promise.resolve();
}
const discord = createDiscord({
  onJoin(secret) {
    // Discord tells every CodeSec window; only the first one opens it. If that is closed, another takes over.
    if (app.hasSingleInstanceLock() || app.requestSingleInstanceLock({ extra: true })) openInvite(secret);
  },
});
async function showOnDiscord() {
  if (!settings.discord.enable) return;
  const turn = ++discordTurn;
  let share = null;
  if (sharing) {
    const at = sharing;
    const status = await backend().invoke('collab-status').catch(() => null);
    if (turn !== discordTurn) return; // something newer is on its way
    if (status && sharing === at) {
      const lan = collab.lanAddress();
      const url = at.domainUrl || at.publicUrl || (lan && `http://${lan}:${at.port}`);
      share = { id: at.party, guests: status.guests || 0, link: settings.discord.invite && url && status.askToken ? joinLink(url, status.askToken) : null, by: settings.discord.joinBy };
    }
  }
  const { names } = settings.discord;
  discord.set(activityFor({ since: discordSince, file: names ? discordFile : '', project: names && open ? path.basename(open.root) : '', share, texts: settings.discord }));
}
/** Starts or ends it, as the settings say. Discord hands an accepted game invite to CodeSec through this link type. */
let discordLink = null;
function applyDiscord() {
  const id = appIdOf(settings.discord.appId);
  const link = [`discord-${id}`, ...(app.isPackaged ? [] : [process.execPath, [__dirname]])];
  if (discordLink && (!settings.discord.enable || discordLink[0] !== link[0])) { app.removeAsDefaultProtocolClient(...discordLink); discordLink = null; }
  if (settings.discord.enable && !discordLink) { app.setAsDefaultProtocolClient(...link); discordLink = link; }
  clearInterval(discordTimer);
  if (!settings.discord.enable) {
    discord.stop();
    return;
  }
  discordTimer = setInterval(() => { if (sharing) showOnDiscord(); }, 15000); // guests come and go
  discord.setApp(id);
  discord.start();
  showOnDiscord();
}

/** Where Ollama is, or null if it may not be used. Vix needs it even when another program does the chat. */
const ollamaAt = () => {
  const endpoint = ai.normalizeEndpoint(settings.ai.provider === 'ollama' ? settings.ai.endpoint : '', 'ollama');
  return ai.isLoopback(endpoint) || settings.ai.allowRemoteEndpoint ? endpoint : null;
};
/* Vix (see vix.js): beside the editor, and for guests of a share. */
/** What she was told to remember about a project. It is kept here, never in the project. */
function vixNotes(root) {
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const file = path.join(app.getPath('userData'), 'vix-notes', `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`);
  return {
    read() { try { return JSON.parse(fs.readFileSync(file, 'utf8')).notes.filter((n) => typeof n === 'string'); } catch { return []; } },
    write(notes) {
      if (!notes.length) { fs.rmSync(file, { force: true }); return; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      replaceFile(file, JSON.stringify({ project: root, notes }, null, 1));
    },
  };
}
const vix = createVix({
  endpoint: ollamaAt, notesOf: vixNotes, webOn: () => settings.vix.web, trash: (file) => shell.trashItem(file),
  onFound: () => { local.invoke('collab-vix').catch(() => { /* nothing is shared */ }); },
});
let vixAsking = null; // { abort, root, label } while she answers in the code tab
const askVix = (question, options) => { mythos.release(); return vix.ask(question, options); }; // the graphics card may not hold both
const vixForGuests = {
  enabled: () => !settings.noAi && settings.vix.guests && vix.found(),
  async ask(question, options) {
    answering++;
    try { return await askVix(question, options); } finally { answering--; answered = Date.now(); }
  },
  forget: vix.forget,
};
/** Ends her answer in the code tab, and what she remembers of the conversation. */
function resetVix() {
  if (vixAsking) vixAsking.abort.abort();
  vix.forget('host');
  send('vix-event', { type: 'reset' });
}
/** The lines that a new text takes out and puts in, with a few around them. */
function difference(before, after) {
  const [a, b] = [before, after].map((s) => s.replace(/\r\n/g, '\n').split('\n'));
  let top = 0;
  while (top < a.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < Math.min(a.length, b.length) - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const lines = (list, sign) => list.map((l) => `${sign} ${l}`);
  return [...lines(a.slice(Math.max(0, top - 3), top), ' '), ...lines(a.slice(top, a.length - end), '-'), ...lines(b.slice(top, b.length - end), '+'), ...lines(a.slice(a.length - end, a.length - end + 3), ' ')].join('\n');
}
/** What she wants to do, for the question whether she may. */
function vixAction({ name, input }, root) {
  const file = String(input.path || '');
  const show = (text) => String(text === undefined ? '' : text);
  if (name === 'write_file') {
    let before = null;
    try { before = fs.readFileSync(resolveInside(root, file), 'utf8'); } catch { /* it is new, or she is refused it as well */ }
    return before === null ? { label: `create ${file}`, detail: show(input.content) } : { label: `change ${file}`, detail: difference(before, show(input.content)) };
  }
  if (name === 'edit_file') return { label: `edit ${file}`, detail: `--- replace\n${show(input.old_text)}\n--- with\n${show(input.new_text)}` };
  if (name === 'replace_all') return { label: `replace every "${show(input.old_text)}" with "${show(input.new_text)}" in ${file}`, detail: '' };
  if (name === 'run_file') return { label: `run ${file}`, detail: 'It runs on this computer with your rights, not in a sandbox.' };
  if (name === 'start_app') return { label: `start ${file} and leave it running`, detail: 'It runs on this computer with your rights, not in a sandbox.' };
  if (name === 'run_command') return { label: 'run this command', detail: `${show(input.command)}\n\nIt runs on this computer with your rights, not in a sandbox.` };
  if (name === 'start_command') return { label: 'start this command and leave it running', detail: `${show(input.command)}\n\nIt runs on this computer with your rights, not in a sandbox.` };
  if (name === 'move_file') return { label: `move ${file} to ${show(input.new_path)}`, detail: '' };
  if (name === 'delete_file') return { label: `delete ${file}`, detail: 'It goes to the recycle bin.' };
  if (name === 'remember') return { label: 'remember this about the project', detail: show(input.note) };
  if (name === 'forget') return { label: `forget what she noted with "${show(input.note)}" in it`, detail: '' };
  const what = Object.values(input).map(show).join(', ');
  return { label: `${name.replace(/_/g, ' ')}${what ? ` ${what}` : ''}`, detail: '' };
}

const features = require('./features').read(process.resourcesPath || '');
const outside = createOutside();
const local = createBackend({
  features, outside, vix: vixForGuests, getSettings: () => settings, send: (channel, data) => send(channel, data), onOpen: (root, changed) => projectOpened(local, changed),
  ui: { ask, saveShared, pickFolder },
});
const backend = () => remote || local;

/* Language servers, for projects and files of this computer. */
const namedByServer = new Set(); // files outside the project that "go to definition" led to
const loose = new Map(); // where servers believe files are that are not on this computer -> their tab names
const looseFolder = path.join(app.getPath('userData'), 'not-on-this-computer'); // never made
const lsp = createLsp({
  enabled: () => settings.editor.languageServers,
  where: () => (!open ? null : remote ? { root: null, only: null } : { root: open.root, only: open.only }),
  fileOf(rel) {
    if (outside.has(rel)) return outside.file(rel);
    if (!open) return null;
    if (remote || sshUi.isServerFile(rel)) { // its text is known, just not the files around it
      const full = path.join(looseFolder, path.posix.normalize(`/${rel.replace(/[^\w./-]/g, '_')}`));
      loose.set(full.toLowerCase(), rel);
      return full;
    }
    try { return resolveInside(open.root, rel); } catch { return null; }
  },
  relOf(full) {
    if (loose.has(full.toLowerCase())) return { rel: loose.get(full.toLowerCase()) };
    const rel = open && !remote && relativeInside(open.root, full);
    if (rel) return { rel };
    namedByServer.add(full);
    return { outside: full };
  },
  files(filter, max) {
    const found = [];
    if (!open || remote) return found;
    const until = Date.now() + 1000; // a very large project: what was found by then has to do
    for (const full of walk(open.root, { excluded: excluder(settings.exclude), root: open.root })) {
      const rel = path.relative(open.root, full).split(path.sep).join('/');
      if (filter(rel)) found.push(rel);
      if (found.length >= max || Date.now() > until) break;
    }
    return found;
  },
  onDiagnostics: (rel, id, list) => send('lsp-problems', { rel, id, name: lsp.nameOf(id), list }),
  onState: (state) => send('lsp-state', state),
});
function resetLsp() { lsp.stop(); namedByServer.clear(); loose.clear(); send('lsp-reset', open && open.root); }
let runs = local; // where the last program was started, which is where to stop it
let debugs = local;

const sshUi = createSsh({
  features, getSettings: () => settings, ask,
  getMain: () => win, getOpen: () => (remote ? null : open), getRemote: () => remote, openRemote, openTarget, openFile: openPath, send: (channel, data) => send(channel, data),
  editing: (root) => (win && !win.isDestroyed() ? win.webContents.executeJavaScript(`unsavedFiles(${JSON.stringify(root)})`) : []),
});

/**
 * Finds the ngrok binary even when it was installed after this process started
 * (its PATH is a snapshot from launch time, so a later install's PATH change
 * doesn't take effect until CodeSec itself is relaunched from a fresh shell).
 * Anything other than the bare default command is assumed to be a deliberate
 * setting and used as-is.
 */
function resolveNgrok(cmd) {
  if (cmd !== 'ngrok') return cmd;
  const candidates = ['C:\\ngrok\\ngrok.exe'];
  const links = path.join(app.getPath('home'), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'ngrok.exe');
  candidates.push(links);
  const pkgDir = path.join(app.getPath('home'), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const name of fs.readdirSync(pkgDir)) {
      if (name.startsWith('Ngrok.Ngrok_')) candidates.push(path.join(pkgDir, name, 'ngrok.exe'));
    }
  } catch { /* winget packages folder doesn't exist on this machine */ }
  for (const c of candidates) { if (fs.existsSync(c)) return c; }
  return cmd; // fall back to a plain PATH lookup
}

/* ---------------- dialogs, for this process and for backend.js ---------------- */
const parentWindow = () => (win && !win.isDestroyed() ? [win] : []);
/** Resolves whether the first button was chosen. */
async function ask({ type = 'warning', message, detail, buttons }) {
  const last = buttons.length - 1;
  return (await dialog.showMessageBox(...parentWindow(), { type, message, detail, buttons, defaultId: last, cancelId: last, noLink: true })).response === 0;
}
/** Answers at once, because it is also asked while CodeSec quits. */
function saveShared(files) {
  return dialog.showMessageBoxSync(...parentWindow(), {
    type: 'question', buttons: ['Save', 'Discard'], defaultId: 0, cancelId: 0, noLink: true,
    message: 'Save the unsaved shared edits before sharing stops?', detail: files.slice(0, 20).join('\n'),
  }) === 0;
}
async function pickFolder(title) {
  const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title });
  return picked.canceled ? null : picked.filePaths[0];
}
/** GitHub's sign-in for a server: gh over there waits until this code was entered in a browser here. */
async function githubCode(code) {
  if (await ask({ type: 'info', message: `Your GitHub code is ${code}`, detail: 'Enter it at https://github.com/login/device to link the server to your GitHub account. Afterwards, click refresh in the Git tab.', buttons: ['Open the page', 'Close'] })) shell.openExternal('https://github.com/login/device');
}

/** What this computer adds to sharing: a tunnel to a project on a server, ngrok and cloudflared. */
function endSharing() {
  if (ngrokProc) { try { ngrokProc.kill(); } catch { /* ignore */ } ngrokProc = null; }
  if (domainTunnel) { clearRoute(domainTunnel); domainTunnel = null; }
  if (sharing && sharing.forward) sharing.forward.close();
  sharing = null;
  showOnDiscord();
}
/** Stops a tunnel and clears its route to the domain. Never rejects; the Cloud tab shows how it went. */
function clearRoute(tunnel, why = '') {
  const tell = (text) => send('collab-domain-status', { text: why + text, ended: !!why });
  tell('clearing the route to your domain…');
  const mine = tunnel.clearRoute().then(
    (domain) => tell(domain ? `The route to ${domain} was cleared. Its DNS record is kept, so you can use it again.` : ''),
    (err) => tell(`Sharing on your domain has stopped, but Cloudflare may still list its route: ${err.message}`),
  ).finally(() => { if (routeClearing === mine) routeClearing = null; if (domainClaim) { domainClaim(); domainClaim = null; } });
  routeClearing = mine;
  return mine;
}
async function shareHere(status) {
  if (!status) return status;
  if (!sharing) {
    const forward = remote ? await remote.forward(status.port, settings.collab.port) : null;
    sharing = { port: forward ? forward.port : status.port, publicUrl: null, domainUrl: null, forward, party: crypto.randomUUID() };
    showOnDiscord();
  }
  return { ...status, vix: !remote, port: sharing.port, lan: collab.lanAddress(), publicUrl: sharing.publicUrl, domainUrl: sharing.domainUrl };
}
function saveCollab(change) { settings = store.write({ ...settings, collab: { ...settings.collab, ...change } }); }

/** The folder or file passed by "Open with CodeSec" or on the command line. */
function targetFrom(argv, cwd) {
  for (const arg of argv.slice(app.isPackaged ? 1 : 2)) {
    if (arg.startsWith('-')) continue;
    // Explorer passes a drive root as "C:\" whose last backslash eats the closing quote.
    const full = path.resolve(cwd, arg.replace(/"$/, '\\'));
    if (fs.existsSync(full)) return full;
  }
  return null;
}

/* Somebody else's shared project, opened here (joined.js). */
let joined = null;  // the one that is open
let joining = null; // the one being opened
async function joinShare(link, name) {
  if (joining) throw new Error('Already joining a project.');
  const text = appLink.shareFrom(link);
  if (!text) throw new Error('That is not a CodeSec share link. It looks like https://…/?token=…');
  const called = String(name || '').trim().slice(0, 40);
  if (!called) throw new Error('Enter a name first. The host sees it.');
  saveCollab({ name: called });
  const dir = path.join(app.getPath('userData'), 'joined', crypto.randomBytes(6).toString('hex'));
  const mine = joining = createJoined({
    link: text, name: called, dir,
    onState: (state) => send('join-state', state),
    onLive: (msg) => { if (joined === mine) send('collab-live', msg); },
    onMode: (readOnly) => { if (joined === mine) send('problem', readOnly ? 'The host made this read-only for you.' : 'The host lets you edit now.'); },
    onProblem: (problem) => send('problem', problem),
    onEnded: (why) => { if (joined === mine) { send('problem', `${why} Your copy of the project stays in ${mine.root}`); send('join-ended', { why }); } },
  });
  try { await mine.start(); } finally { if (joining === mine) joining = null; }
  await openTarget(mine.root); // ends the last one, see projectOpened
  if (!open || open.root !== mine.root) { mine.leave(); throw new Error('The project could not be opened.'); }
  joined = mine;
  send('collab-live', { type: 'started' });
  send('problem', `Joined the project at ${mine.host}. ${mine.readOnly ? 'It is read-only for you.' : 'What you save is saved at the host too.'}`);
}
/** Ends it. The copy is deleted, unless something in it is not at the host. */
function leaveJoined() {
  const mine = joined;
  if (!mine) return;
  joined = null;
  send('collab-live', { type: 'stopped' });
  if (!mine.leave() && fs.existsSync(mine.root) && !mine.allSent()) send('problem', `Not everything in your copy of the shared project was sent, so it stays in ${mine.root}`);
}

const send = (channel, data) => { if (channel === 'collab-live' && data.type === 'stopped') endSharing(); if (win && !win.isDestroyed()) win.webContents.send(channel, data); if (channel === 'collab-guests') noticeGuests(data.list); };
let askedBefore = new Set();
/** Lights up in the taskbar when somebody new wants to join. */
function noticeGuests(list) {
  const asking = list.filter((g) => g.state === 'waiting').map((g) => g.id);
  if (asking.some((id) => !askedBefore.has(id)) && win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
  askedBefore = new Set(asking);
}

/** Runs once a project is opened (`changed`) or scanned again. */
function projectOpened(from, changed) {
  if (joined && from.open.root !== joined.root) leaveJoined();
  open = from.open;
  showOnDiscord();
  if (win && !win.isDestroyed()) win.setTitle(`${open.label || path.basename(open.root) || open.root} - CodeSec`); // tells the windows apart
  if (changed) resetLsp(); else lsp.refresh();
  if (changed) { // a conversation belongs to one project
    stopClaudeTerminal();
    resetVix();
    // The last project's is saved already, as it went along; this one's comes back.
    claudeProject = open.label || open.root;
    const { panel, log } = memory.get(claudeProject);
    claude.resume(panel);
    send('claude-event', { type: 'reset', log: log.map(forWindow) });
    explorerClipboard = null;
  }
  sshUi.announce();
}

/** Opens a folder of a server and leaves it there. `where`: { id, root, bin, getConn }. */
async function openRemote(where) {
  const next = createRemote({
    ...where, features, getSettings: () => settings, send, ui: { ask, saveShared, githubCode },
    onOpen: (_root, changed) => { if (remote === next) projectOpened(next, changed); },
    onLost: () => { if (remote === next) sshUi.announce(); },
  });
  const before = local.open && (local.open.only || local.open.root);
  await leaveRemote();
  const asked = local.close();
  if (asked) await asked;
  remote = next;
  try { await next.start(); } catch (err) {
    remote = null;
    open = null;
    if (before) local.openTarget(before); // back to what was open
    throw err;
  }
  projectOpened(next, true);
}
async function leaveRemote() {
  if (!remote) return;
  stopVscodeThere();
  const old = remote;
  await old.close();
  endSharing();
  if (remote === old) { remote = null; open = null; }
}
/** Starts VS Code's server where the project is, asking before anything is put there. Resolves null if the user says no. */
function vscodeOnServer(of) {
  if (vscodeThere && vscodeThere.of === of) return vscodeThere.ready;
  if (vscodeDeclined.has(of.id)) return Promise.resolve(null);
  const { label } = open;
  const mine = vscodeThere = { of, stop: () => {} };
  const { version, commit } = vscodeHost.product(vscodeHome);
  const tell = (text) => { if (vscodeThere === mine && mine.told !== text) { mine.told = text; send('problem', text); } };
  mine.ready = (async () => vscodeRemote.start({
    conn: of.connection(), id: of.id, bin: of.bin, version, commit, tell,
    cache: path.join(app.getPath('userData'), 'vscode-remote'),
    async offer() {
      const yes = await ask({
        type: 'question', buttons: ['Set up', 'Use the classic editor'], message: `Set up the new editor on ${of.id}?`,
        detail: 'It needs VS Code\'s extension server over there, so that extensions, the terminal and Git work on the server\'s files. CodeSec downloads VSCodium\'s (about 80 MB) to this computer, checks it, and puts it into ~/.codesec there. It runs only while you are connected and cannot be reached from outside the server.',
      });
      if (!yes) vscodeDeclined.add(of.id);
      return yes;
    },
    onExit() { if (vscodeThere !== mine) return; vscodeThere = null; send('vscode-stopped', { root: label }); },
  }))().then((there) => {
    if (vscodeThere !== mine) { if (there) there.stop(); return null; }
    if (there) mine.stop = there.stop; else vscodeThere = null;
    return there;
  }, (err) => { if (vscodeThere === mine) vscodeThere = null; throw err; });
  return mine.ready;
}
function stopVscodeThere() { const old = vscodeThere; vscodeThere = null; if (old) old.stop(); }

const fullName = (rel) => (outside.has(rel) || sshUi.isServerFile(rel) ? rel : remote ? `${open.label}/${rel}` : path.join(open.root, rel));
/** The text of any file a tab can show: of the project, opened from elsewhere, or a single one on a server. */
function readAny(rel, forTab = false) {
  if (sshUi.isServerFile(rel)) return sshUi.readServerFile(rel, forTab);
  return (outside.has(rel) ? local : backend()).invoke('read', rel);
}

/* Claude Code in a terminal: here, or on the server the project is on. */
let remoteTerm = null;
let forgetTyped = () => false;
function stopClaudeTerminal() {
  claudeTermLocal.stop();
  const old = remoteTerm;
  remoteTerm = null; // first, so its late output and exit are ignored
  if (old) old.end();
}
const claudeTerm = {
  async start({ cols, rows }) {
    stopClaudeTerminal();
    forgetTyped = claudeMemory.forgetTyped();
    const project = claudeProject;
    if (remote) await remote.needClaude();
    const last = memory.get(project).terminal;
    const goOn = last && await claudeSessions().exists(last);
    const id = goOn ? last : claudeMemory.newId();
    const args = [goOn ? '--resume' : '--session-id', id];
    if (project !== claudeProject) throw new Error('Another project was opened.');
    memory.update(project, { terminal: id });
    if (!remote) return claudeTermLocal.start({ root: open.root, cols, rows, args });
    const stream = await remote.claudeTerminal({ cols, rows }, args);
    remoteTerm = stream;
    const text = new TextDecoder();
    let code = 0;
    stream.on('data', (d) => { if (remoteTerm === stream) send('claude-term-data', text.decode(d, { stream: true })); });
    stream.on('exit', (c) => { code = c; });
    stream.on('close', () => { if (remoteTerm === stream) { remoteTerm = null; send('claude-term-exit', code); } });
    return null;
  },
  /** Resolves true when the user typed /forget, after which the terminal has to be started again. */
  async write(data) {
    if (forgetTyped(String(data))) { await forgetClaude('terminal'); return true; }
    if (remoteTerm) remoteTerm.write(String(data)); else claudeTermLocal.write(data);
    return false;
  },
  resize: (cols, rows) => (remoteTerm ? remoteTerm.setWindow(rows, cols, 0, 0) : claudeTermLocal.resize(cols, rows)),
  stop: stopClaudeTerminal,
};
/** Deletes the open project's conversation, both CodeSec's record of it and Claude Code's. `which`: 'panel' or 'terminal'. */
async function forgetClaude(which) {
  if (!claudeProject) return;
  const project = claudeProject;
  const id = memory.get(project)[which];
  const sessions = claudeSessions();
  if (which === 'terminal') {
    stopClaudeTerminal();
    await new Promise((r) => setTimeout(r, 1000)); // what is ending may still write to it
  } else claude.reset();
  if (id) await sessions.forget(id); // first: if it fails, the id is still known for another try
  memory.update(project, which === 'terminal' ? { terminal: null } : { panel: null, log: [] });
}
const claudeOnServer = new WeakSet(); // remotes whose user agreed to run Claude there

/**
 * Opens what the user picked. A folder becomes the project. A file gets a tab, and the
 * open project stays; with none open, the file is scanned alone.
 */
function openPath(target) {
  let stat;
  try { stat = fs.statSync(target); } catch { return send('problem', `Cannot open ${target}`); }
  if (stat.isDirectory()) return openTarget(target);
  if (!open) openTarget(target);
  const rel = remote ? null : relativeInside(open.root, target);
  send('file-opened', rel ? { rel } : { rel: outside.add(target), outside: {} });
}

/** Opens a folder or file of this computer as the project. */
function openTarget(target) {
  if (!fs.existsSync(target)) return send('problem', `Cannot open ${target}`);
  if (!remote) return local.openTarget(target);
  return leaveRemote().then(() => local.openTarget(target));
}

async function choose(properties) {
  const picked = await dialog.showOpenDialog(win, { properties });
  if (!picked.canceled) openPath(picked.filePaths[0]);
}

async function exportReport() {
  if (!open) return;
  const picked = await dialog.showSaveDialog(win, {
    defaultPath: path.join(remote ? app.getPath('documents') : open.root, 'codesec-report.md'),
    filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'SARIF', extensions: ['sarif'] }],
  });
  if (picked.canceled) return;
  const text = picked.filePath.endsWith('.sarif')
    ? toSarif(open.results)
    : toMarkdown(open.results).replace('# CodeProtection report', '# CodeSec report');
  fs.writeFileSync(picked.filePath, text);
}

/** info with the live port flag and findings-by-file, as project.buildProjectMap / bridge want it. */
function fullInfo() {
  const ORDER = ['critical', 'high', 'medium', 'low'];
  const findingsByFile = open.results
    .map((r) => ({ file: r.file, count: r.findings.length, worst: ORDER[Math.min(...r.findings.map((f) => ORDER.indexOf(f.severity)))] }))
    .sort((a, b) => b.count - a.count);
  return { ...open.info, portLive: open.portLive, findingsByFile };
}

/** For everything that uses AI: refuses while the user has it all turned off. */
const aiHandle = (channel, fn) => ipcMain.handle(channel, async (...args) => {
  if (settings.noAi) throw new Error('AI is turned off in Settings.');
  if (!['chat', 'generate-code', 'generate-scaffold', 'vix-ask'].includes(channel)) return fn(...args);
  if (ghostAbort) ghostAbort.abort();
  answering++;
  try { return await fn(...args); } finally { answering--; answered = Date.now(); }
});
/** Ends whatever AI is at work, once it has been turned off. */
async function stopAi() {
  for (const abort of [chatAbort, genAbort, modelAbort, ghostAbort]) if (abort) abort.abort();
  if (tasks) tasks.stopAll();
  mythos.stop();
  vix.stop();
  claude.stop();
  claudeTerm.stop();
  if (mcpSession) { const old = mcpSession; mcpSession = null; await old.close(); }
}
const confirmTool = (title, detail, label = 'Start') => ask({ message: title, detail, buttons: [label, 'Cancel'] });

/** The parent folder of `rel` ('' for the project root), as a forward-slashed path. */
function parentOf(rel) {
  const d = path.posix.dirname(String(rel).replace(/\\/g, '/'));
  return d === '.' ? '' : d;
}

/**
 * Builds and pops a native right-click menu for one Explorer entry (`rel`
 * null/'' means the empty area / project root was clicked). Rename needs
 * typed input, which a native menu item can't show itself, so it only sends
 * the renderer an 'explorer-rename-start' event; the renderer's existing
 * inline-input form (also used for New file/New folder) handles the rest.
 */
async function explorerMenu(rel, isDir) {
  if (!open) return;
  const on = backend();
  const tell = (err) => send('problem', err.message);
  const isRepo = !!rel && features.gitExclude && await on.invoke('is-repo');
  const dirHere = rel ? (isDir ? rel : parentOf(rel)) : '';
  const items = [
    { label: 'New File', click: () => send('explorer-new-start', { parent: dirHere, kind: 'file' }) },
    { label: 'New Folder', click: () => send('explorer-new-start', { parent: dirHere, kind: 'folder' }) },
  ];
  if (rel) {
    items.push(
      { type: 'separator' },
      { label: 'Rename', click: () => send('explorer-rename-start', { rel }) },
      { label: 'Cut', click: () => { explorerClipboard = { rel, mode: 'move' }; } },
      { label: 'Copy', click: () => { explorerClipboard = { rel, mode: 'copy' }; } },
    );
  }
  items.push({
    label: 'Paste',
    enabled: !!explorerClipboard,
    click: () => {
      if (!explorerClipboard) return;
      const what = explorerClipboard;
      if (what.mode === 'move') explorerClipboard = null;
      on.invoke('paste', what, dirHere).catch(tell);
    },
  });
  if (rel) {
    items.push(
      { type: 'separator' },
      ...(isRepo ? [
        { label: 'Exclude from GitHub', click: () => on.invoke('git-exclude', rel).catch(tell) },
        { label: 'Include in GitHub', click: () => on.invoke('git-include', rel).catch(tell) },
        { type: 'separator' },
      ] : []),
      ...(remote ? [] : [{ label: process.platform === 'win32' ? 'Reveal in File Explorer' : 'Show in Folder', click: () => shell.showItemInFolder(path.join(open.root, rel)) }]),
      {
        label: 'Delete',
        click: async () => {
          const ok = await confirmTool(`Delete ${rel}?`,
            `${isDir ? 'This permanently deletes this folder and everything in it.' : 'This permanently deletes this file.'} This cannot be undone.`, 'Delete');
          if (ok) on.invoke('delete', rel).catch(tell);
        },
      },
    );
  }
  Menu.buildFromTemplate(items).popup({ window: win });
}

/** Starts an external tool the user installed, in a visible console window, after confirmation. */
async function launchTool({ name, command, cwd, blurb, settingHint }) {
  if (!command) { send('problem', `Set ${settingHint} in Settings before launching ${name}.`); return; }
  if (cwd && (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) { send('problem', `${name} path is not a folder: ${cwd}`); return; }
  const ok = await confirmTool(`Start ${name}?`,
    `Runs: ${command}${cwd ? `\nIn: ${cwd}` : ''}\n\n${blurb}\n\n${name} is a separate autonomous pentest tool you installed and configure. Only point it at systems you are authorized to test. This starts it in its own console window — you drive it from there.`);
  if (!ok) return;
  try { openConsole({ title: name, command, cwd }); } catch (err) { send('problem', err.message); }
}

function handlers() {
  ipcMain.handle('ready', () => { const t = targetFrom(process.argv, process.cwd()); if (t) openPath(t); return settings; });
  ipcMain.handle('open-folder', () => choose(['openDirectory']));
  ipcMain.handle('open-file', () => choose(['openFile']));
  sshUi.handlers();
  ipcMain.handle('features', () => features);
  ipcMain.handle('open-path', (_e, p) => { if (typeof p === 'string' && p) openPath(p); });
  ipcMain.handle('export', exportReport);

  // What the project's backend does, wherever it runs. The rest of these handlers is for the app itself.
  for (const channel of ['rescan', 'fix', 'suppress', 'fuzz-run', 'fuzz-stop', 'agent-run-action', 'generate-insert',
    'file-tree', 'create-file', 'create-folder', 'fs-rename', 'compile-start', 'compile-stop',
    'terminal-start', 'terminal-open', 'terminal-input', 'terminal-interrupt', 'terminal-complete', 'terminal-close', 'terminal-tasks',
    'git-available', 'git-init', 'git-status', 'git-excluded', 'git-exclude', 'git-include', 'git-stage', 'git-unstage', 'git-discard',
    'git-commit', 'git-conclude-merge', 'git-checkout', 'git-new-branch', 'git-merge', 'git-pull', 'git-push', 'git-fetch', 'git-sync', 'git-cancel', 'git-clone',
    'gh-status', 'gh-login', 'gh-publish', 'collab-set-readonly', 'collab-guest', 'collab-guest-readonly', 'collab-stop']) {
    ipcMain.handle(channel, (_e, ...args) => backend().invoke(channel, ...args));
  }
  ipcMain.handle('read', (_e, rel) => readAny(rel, true));
  ipcMain.handle('write-file', (_e, rel, content) => {
    if (sshUi.isServerFile(rel)) return sshUi.writeServerFile(rel, String(content));
    return (outside.has(rel) ? local : backend()).invoke('write-file', rel, content);
  });
  ipcMain.handle('run-start', (_e, rel) => {
    if (sshUi.isServerFile(rel)) { send('run-exit', { code: null, error: 'To run this file, open its folder in the SSH window.', problems: [] }); return undefined; }
    runs = outside.has(rel) ? local : backend();
    return runs.invoke('run-start', rel);
  });
  ipcMain.handle('run-stop', () => runs.invoke('run-stop'));
  ipcMain.handle('debuggable', (_e, rel) => !sshUi.isServerFile(rel) && (outside.has(rel) ? local : backend()).invoke('debuggable', rel));
  ipcMain.handle('debug-start', (_e, rel, breakpoints) => { debugs = outside.has(rel) ? local : backend(); return debugs.invoke('debug-start', rel, breakpoints); });
  for (const channel of ['debug-set-breakpoints', 'debug-resume', 'debug-step-over', 'debug-step-into', 'debug-step-out', 'debug-evaluate', 'debug-stop']) {
    ipcMain.handle(channel, (_e, ...args) => debugs.invoke(channel, ...args));
  }
  ipcMain.handle('collab-live-send', (_e, msg) => (joined ? joined.send(msg) : backend().invoke('collab-live-send', msg)));
  ipcMain.handle('collab-live-sync', () => (joined ? joined.saved() : backend().invoke('collab-live-sync')));
  ipcMain.handle('join-link', () => { const link = askedToJoin; askedToJoin = null; return link; });
  ipcMain.handle('join-start', (_e, link, name) => joinShare(link, name));
  ipcMain.handle('join-cancel', () => { if (joining) joining.leave(); });
  ipcMain.handle('join-leave', () => { leaveJoined(); });
  ipcMain.handle('collab-status', async () => (joined ? { joined: { host: joined.host, readOnly: joined.readOnly, ended: joined.ended, folder: joined.root } } : shareHere(await backend().invoke('collab-status'))));
  ipcMain.handle('collab-start', async (_e, { readOnly, port }) => {
    if (joined) throw new Error('This is somebody else\'s shared project. Only they can share it.');
    saveCollab({ port: collab.parsePort(port) });
    const status = await backend().invoke('collab-start', { readOnly, approve: settings.collab.approve, port: settings.collab.port });
    try { return await shareHere(status); } catch (err) { await backend().invoke('collab-stop'); throw err; }
  });

  ipcMain.handle('explain', (_e, id) => renderMarkdown(explainRule(id)
    .replace(/\[(CWE-\d+)\]\([^)]*\)/g, '$1')
    .replace(/the `codeprotection\.disabledRules` setting/, 'the "disabled rules" field in the Settings window')));

  // Settings
  ipcMain.handle('settings-get', () => settings);
  ipcMain.handle('new-window', newWindow);
  let secretsBefore = JSON.stringify(settings.collab.secrets);
  const settingsApplied = async (hadServers) => {
    applyAppearance(); if (settings.editor.languageServers !== hadServers) resetLsp(); if (remote) remote.settingsChanged(); if (settings.noAi) await stopAi(); if (!settings.vix.show && vixAsking) vixAsking.abort.abort(); await local.invoke('collab-vix'); await backend().invoke('collab-set-approve', settings.collab.approve).catch(() => { /* a server that is gone shares nothing */ }); if (JSON.stringify(settings.collab.secrets) !== secretsBefore) { secretsBefore = JSON.stringify(settings.collab.secrets); await backend().invoke('collab-secrets-changed').catch(() => { /* the same */ }); } applyDiscord();
  };
  store.watch((next) => { // changed in another CodeSec window
    const hadServers = settings.editor.languageServers;
    settings = next;
    send('settings-changed', settings);
    settingsApplied(hadServers).catch((err) => send('problem', err.message));
  });
  ipcMain.handle('settings-set', async (_e, next) => { if (next.appearance !== settings.appearance && next.extensions.theme === settings.extensions.theme) next.extensions.theme = ''; // light or dark was chosen instead
    const hadServers = settings.editor.languageServers;
    settings = store.write(next); await settingsApplied(hadServers); return settings; });

  // Language servers and ghost text
  ipcMain.handle('lsp-sync', (_e, rel, language, text) => lsp.sync(String(rel), String(language), String(text)));
  ipcMain.handle('lsp-close', (_e, rel) => lsp.close(rel));
  ipcMain.handle('lsp-ask', (_e, rel, kind, params) => lsp.ask(rel, kind, params));
  ipcMain.handle('lsp-hover-named', (_e, rel, name) => (/^[\w$]{2,100}$/.test(name) ? lsp.hoverNamed(rel, name) : null));
  ipcMain.handle('lsp-place', (_e, uri) => { const p = lsp.placeOf(String(uri)); return p && p.rel ? { rel: p.rel } : null; }); // a link in a docstring may only lead into the project
  ipcMain.handle('lsp-allow', async (_e, id) => {
    if (await ask({ message: `Start ${lsp.nameOf(id)} for this project?`, detail: `${lsp.nameOf(id)} runs build tools that the project can choose itself, so a hostile project could run its own programs on this computer. Only start it for a project you trust.`, buttons: ['Start', 'Cancel'] })) lsp.allow(id);
  });
  ipcMain.handle('lsp-outside', (_e, full) => {
    if (!namedByServer.has(full)) throw new Error('That file is outside the open project.');
    return outside.add(full);
  });
  let ghostContext = null; // kept a while: the model has then read it already, which is most of the work
  const contextFor = async (rel, place) => {
    if (!open || !rel || outside.has(rel)) return [];
    const key = `${open.root}\n${rel}\n${focusOf(place.before)}`;
    if (!ghostContext || ghostContext.key !== key || Date.now() - ghostContext.at > 20000) {
      const files = await Promise.race([backend().invoke('ghost-context', rel, place), new Promise((_r, no) => setTimeout(no, 400, new Error('slow')))]);
      ghostContext = { key, at: Date.now(), files };
    }
    return ghostContext.files;
  };
  aiHandle('ghost-text', async (_e, { before, after, file, recent }) => {
    if (ghostAbort) ghostAbort.abort();
    // OpenMythos may fill the graphics card, and chat and generate come first.
    if (!settings.editor.ghostText || answering || mythos.active() || mythos.isMythos(settings.ai.model)) return '';
    const mine = ghostAbort = new AbortController();
    try {
      return await ghost.complete({ provider: settings.ai.provider, endpoint: settings.ai.endpoint, model: settings.ai.model, ghostModel: settings.ai.ghostModel, chatting: Date.now() - answered < 120000, allowRemote: settings.ai.allowRemoteEndpoint }, { before: String(before), after: String(after), file: file ? String(file) : '', context: () => contextFor(file && String(file), { before: String(before), after: String(after), recent: (Array.isArray(recent) ? recent : []).slice(0, 6).map(String) }) }, { signal: mine.signal });
    } finally { if (ghostAbort === mine) ghostAbort = null; }
  });
  ipcMain.handle('fixes', (_e, rel, text) => {
    if (!open || excluder(settings.exclude)(rel)) return [];
    return fixesFor(String(rel), String(text), { disabledRules: settings.disabledRules, minSeverity: settings.minimumSeverity });
  });
  ipcMain.handle('ghost-cancel', () => { if (ghostAbort) ghostAbort.abort(); });

  // Project map
  ipcMain.handle('project-map', () => {
    if (!open || !open.info) return null;
    const { buildProjectMap } = require('./engine/project');
    return { html: renderMarkdown(buildProjectMap(fullInfo())), info: open.info, portLive: open.portLive };
  });

  // Dependency CVE check (online, opt-in)
  ipcMain.handle('check-cves', async (_e, { confirmed } = {}) => {
    if (!open || !open.info) throw new Error('Open a project first.');
    if (!settings.cve.enableOnline) {
      if (!confirmed) return { needsConfirm: true };
      settings = store.write({ ...settings, cve: { ...settings.cve, enableOnline: true } });
    }
    const queryable = osv.queryableDeps(open.info.deps);
    if (!queryable.length) return { html: renderMarkdown('No dependencies had a concrete version to check (manifests use ranges), or none were found.') };
    const results = await osv.queryOsv(open.info.deps, { endpoint: settings.cve.endpoint });
    return { html: renderMarkdown(osv.toMarkdown(results, queryable.length)), scanned: queryable.length, total: results.reduce((n, r) => n + r.vulns.length, 0) };
  });

  // PentAGI / HexStrike handoff
  aiHandle('export-targets', async () => {
    if (!open || !open.info) throw new Error('Open a project first.');
    const handoff = bridge.buildHandoff(fullInfo(), { baseUrl: settings.integrations.baseUrl });
    const files = {
      'codesec-targets.json': JSON.stringify(handoff.json, null, 2),
      'codesec-hexstrike.md': handoff.hexstrike,
      'codesec-pentagi.md': handoff.pentagi,
    };
    const [first] = await backend().invoke('write-files', files);
    if (!remote) shell.showItemInFolder(first);
    return { html: renderMarkdown(handoff.markdown), written: Object.keys(files) };
  });
  aiHandle('launch-pentagi', () => launchTool({
    name: 'PentAGI', command: settings.integrations.pentagiCommand.trim(), cwd: settings.integrations.pentagiPath.trim() || undefined,
    blurb: 'PentAGI runs as its own Docker stack with a web UI. To use a local model, configure its Ollama provider; it expects a strong tool-calling model (32B-class).',
    settingHint: 'Integrations → PentAGI command / path',
  }));
  aiHandle('launch-hexstrike', () => launchTool({
    name: 'HexStrike AI', command: settings.integrations.hexstrikeCommand.trim(), cwd: settings.integrations.hexstrikePath.trim() || undefined,
    blurb: 'HexStrike AI is an MCP server that drives offensive tools. Start it here, then connect it to your MCP client and paste the exported HexStrike briefing.',
    settingHint: 'Integrations → HexStrike command / path',
  }));

  // Fuzzing
  ipcMain.handle('fuzz-build', async (_e, { rel, finding }) => {
    const lines = (await backend().invoke('read', rel)).split(/\r?\n/);
    const ctx = { lines, language: languageFor(rel) || 'text', fileName: rel };
    let cases = fuzz.corpus(finding);
    let aiNote = 'deterministic corpus only';
    if (settings.ai.enable && !settings.noAi) {
      try {
        const reply = await ai.chat(
          { provider: settings.ai.provider, endpoint: settings.ai.endpoint, model: settings.ai.model, allowRemote: settings.ai.allowRemoteEndpoint },
          fuzz.buildFuzzMessages(finding, ctx),
          { timeoutMs: settings.ai.timeoutSeconds * 1000, maxTokens: settings.ai.maxTokens },
        );
        const extra = fuzz.parseAiInputs(reply.text);
        cases = fuzz.mergeCorpus(cases, extra, settings.fuzz.maxCases);
        aiNote = `${extra.length} model input(s) added`;
      } catch (e) {
        cases = cases.slice(0, settings.fuzz.maxCases);
        aiNote = `model skipped: ${String(e.message).slice(0, 100)}`;
      }
    } else {
      cases = cases.slice(0, settings.fuzz.maxCases);
    }
    const harness = fuzz.harnessScript(finding, ctx, cases, { delivery: settings.fuzz.delivery, command: settings.fuzz.command, url: settings.fuzz.url, timeoutMs: settings.fuzz.timeoutMs });
    return { harness, cases, aiNote, category: fuzz.category(finding) };
  });
  ipcMain.handle('fuzz-save', async (_e, harness, suggestedName) => {
    // It tests a program on the server, so that is where it belongs.
    if (remote) return (await remote.invoke('write-files', { [path.basename(String(suggestedName || 'codesec_fuzz.py'))]: String(harness) }, true))[0];
    const picked = await dialog.showSaveDialog(win, { defaultPath: path.join(open.root, suggestedName || 'codesec_fuzz.py'), filters: [{ name: 'Python', extensions: ['py'] }] });
    if (picked.canceled) return null;
    fs.writeFileSync(picked.filePath, harness);
    return picked.filePath;
  });

  // AI chat
  ipcMain.handle('models', async () => {
    if (settings.noAi) return [];
    const gb = (n) => `${n.toFixed(1)} GB`;
    const found = await model.list(ai.normalizeEndpoint(settings.ai.endpoint, settings.ai.provider)) || []; // none if Ollama is not running
    const names = found.map((m) => full(m.name));
    // What can be downloaded from the list, see model-download.
    const offers = !modelEndpoint() ? [] : [
      { name: `${model.NAME}:latest`, info: `CodeSec's own, ${gb(3.4)}` },
      { name: 'vix:latest', info: `Vix, ${gb(vixSize().gb)}`, there: found.some(isVix) },
      ...Object.entries(model.OTHERS).map(([name, o]) => ({ name, info: `${o.about}, ${gb(o.gb)}` })),
    ].filter((o) => !(o.there === undefined ? names.includes(o.name) : o.there));
    return [
      ...found.map((m) => ({ name: m.name, info: [m.details && m.details.parameter_size, m.size && gb(m.size / 1e9)].filter(Boolean).join(', ') })),
      ...(await mythos.models()).map((name) => ({ name, info: '' })),
      ...offers.map(({ name, info }) => ({ name, info, offer: true })),
    ];
  });
  // The on-device model (see model.js)
  const modelEndpoint = () => (settings.ai.provider === 'ollama' ? ollamaAt() : null); // others, such as LM Studio, download models themselves
  const vixSize = () => SIZES[sizeFor(settings.vix.size)];
  // For the Vix tab. offer: she is not there, or not in the size chosen in Settings.
  ipcMain.handle('vix-status', async () => {
    if (settings.noAi) return { offer: false };
    const s = await vix.status();
    return { ...s, offer: !s.ready || (settings.vix.size !== 'auto' && s.packed !== vixSize().packed), gb: vixSize().gb, downloading: !!modelAbort };
  });
  /** Makes Vix from vix.Modelfile. A model of the user's that has her name is kept under another one. */
  async function getVix(endpoint, names, options) {
    if ((await vix.status()).old) {
      let kept = 'vix-old';
      for (let n = 2; names.some((name) => full(name) === `${kept}:latest`); n++) kept = `vix-old-${n}`;
      await client(endpoint, { signal: options.signal }).copy({ source: 'vix', destination: kept });
    }
    await model.download({ ...options, endpoint, name: 'vix', base: vixSize().base, recipe: fs.readFileSync(path.join(__dirname, 'vix.Modelfile'), 'utf8') });
    await vix.status();
  }
  ipcMain.handle('model-status', async () => {
    const endpoint = settings.noAi ? null : modelEndpoint();
    if (!endpoint) return { offer: false };
    return { offer: !((await model.installed(endpoint)) || []).some(model.isOurs), downloading: !!modelAbort };
  });
  aiHandle('model-download', async (_e, wanted = `${model.NAME}:latest`) => {
    if (modelAbort) return { error: 'already downloading' };
    const forVix = wanted === 'vix:latest';
    if (!forVix && !model.isOurs(wanted) && !Object.hasOwn(model.OTHERS, wanted)) throw new Error('That model is not offered here.');
    const endpoint = forVix ? ollamaAt() : modelEndpoint();
    if (!endpoint) throw new Error('The model is downloaded with Ollama. Set the provider and endpoint for it in Settings.');
    const mine = modelAbort = new AbortController();
    try {
      const names = await model.installed(endpoint);
      if (!names) {
        if (await ask({ type: 'info', message: 'Ollama is needed first', detail: `The model runs in Ollama, a free program, which is not running at ${endpoint}.\n\nIf it is installed, start it. Otherwise install it from ollama.com. Then click download again.`, buttons: ['Open the download page', 'Close'] })) shell.openExternal('https://ollama.com/download');
        return { error: 'Ollama is not running.' };
      }
      const options = { signal: mine.signal, onProgress: (p) => send('model-progress', { ...p, name: wanted }) };
      if (forVix) await getVix(endpoint, names, options);
      else if (!names.some((name) => full(name) === wanted)) await model.download({ ...options, endpoint, name: model.isOurs(wanted) ? model.NAME : wanted, recipe: model.isOurs(wanted) ? fs.readFileSync(path.join(__dirname, 'engine', 'Modelfile'), 'utf8') : undefined });
      return { ok: true };
    } catch (err) {
      return mine.signal.aborted ? { cancelled: true } : { error: err.message };
    } finally { modelAbort = null; }
  });
  const trainingState = () => { const { folder, files, entries } = training.load(); return { folder, files, count: entries.length }; };
  aiHandle('training-status', trainingState);
  aiHandle('training-open', async () => {
    const failed = await shell.openPath(training.prepare());
    if (failed) throw new Error(failed);
    return trainingState();
  });
  // User-typed training text, persisted in the user data folder
  const trainingTextFile = path.join(app.getPath('userData'), 'training-text.json');
  try { training.setStoredText(fs.readFileSync(trainingTextFile, 'utf8')); } catch { /* none saved */ }
  ipcMain.handle('training-text-get', () => {
    try { return fs.readFileSync(trainingTextFile, 'utf8'); } catch { return ''; }
  });
  ipcMain.handle('training-text-set', (_e, text) => {
    try { fs.writeFileSync(trainingTextFile, String(text || ''), 'utf8'); } catch (err) { throw err; }
    training.setStoredText(String(text || ''));
    return trainingState();
  });
  ipcMain.handle('model-cancel', () => { if (modelAbort) modelAbort.abort(); });
  // Mythos on-device backend: SmolLM2 weights inside OpenMythos, run by Python (engine/mythos.js).
  // Its context is small (MAX_CONTEXT in server/mythos/server.py), so it gets shorter instructions.
  const SMALL = { maxCodeChars: 3000, maxExamples: 0 };
  const askMythos = async (where, model, messages, signal) => {
    const ollama = modelEndpoint();
    if (mythos.isLarge(model) && ollama && ai.isLoopback(ollama)) await modelTools.unload(ollama);
    const reply = await mythos.chat({
      model, messages, signal, maxTokens: settings.ai.maxTokens || 1024,
      onProgress: (p) => send('mythos-progress', { where, ...p }),
    });
    return reply.truncated ? `${reply.text}${(reply.text.match(/```/g) || []).length % 2 ? '\n```' : ''}\n\n(Cut off: the answer reached the length limit.)` : reply.text;
  };
  aiHandle('chat', async (_e, { model, rel, history, text }) => {
    const file = open && rel ? open.results.find((r) => r.file === rel) : null;
    const findings = file ? file.findings : [];
    const code = rel ? await readAny(rel) : '';
    const small = mythos.isMythos(model);
    const messages = ai.buildChatMessages({
      // The absolute path, not just the project-relative one, so the model's
      // own words (and anything it quotes back to the user) name the file the
      // same way the user would find it outside CodeSec, too.
      fileName: rel ? fullName(rel) : null, language: rel ? path.extname(rel).slice(1) : '', code, maxCodeChars: small ? SMALL.maxCodeChars : 12000, historyTurns: small ? 4 : 8,
      project: open ? (small ? open.summary.slice(0, 600) : open.summary) : '',
      findingsList: findings.slice(0, small ? 8 : undefined).map((f) => `- line ${f.line + 1}: ${f.ruleId} ${f.title} (${f.severity})`).join('\n'),
      knowledge: small ? knowledge.knowledgeFor([...new Set(findings.map((f) => f.ruleId))].slice(0, 2)) : [knowledge.knowledgeFor(findings.map((f) => f.ruleId)), knowledge.techniques()].join('\n\n'),
      training: training.relevant([text, ...findings.map((f) => f.title)].join(' '), rel ? path.extname(rel).slice(1) : '', small ? 1500 : undefined),
      allowActions: !!settings.agent.enableActions,
    }, history, text);
    chatAbort = new AbortController();
    if (!small) mythos.release();
    const { signal } = chatAbort;
    const ask = (msgs) => ai.chat({ provider: settings.ai.provider, endpoint: settings.ai.endpoint, model, allowRemote: settings.ai.allowRemoteEndpoint }, msgs, { signal, timeoutMs: 300000, maxTokens: 4096, fetchImpl: modelTools.roomFor(model) }); // now and then a small model never stops by itself
    const reply = small ? { text: await askMythos('chat', model, messages, signal) } : settings.web.enable
      ? await web.chatWithWeb({
        ask, messages, signal,
        userTexts: [text, ...(history || []).filter((m) => m.role === 'user').map((m) => m.content)],
        onLookup: (label) => send('chat-lookup', label),
      })
      : await ask(messages);
    const action = settings.agent.enableActions ? agentModule.extractAction(reply.text) : null;
    return { text: reply.text, html: renderMarkdown(reply.text), lookups: reply.lookups || [], action, actionLabel: action ? agentModule.describeAction(action, open && !remote ? open.root : null) : null };
  });
  // Web access for Chat (see web.js). Returns whether it is on.
  aiHandle('web-set', async (_e, enable) => {
    if (enable && !settings.web.enable) {
      const ok = await confirmTool('Let the chat use the internet?',
        "The model still runs on this computer, but it can search the web and read public pages through Exa (mcp.exa.ai), an outside service. Exa receives the search queries and page addresses.\n\nYour files are not sent, but the model writes the queries itself and could put details from your project in one. Every lookup is listed in the chat.", 'Allow');
      if (!ok) return false;
    }
    settings = store.write({ ...settings, web: { ...settings.web, enable: !!enable } });
    return settings.web.enable;
  });
  ipcMain.handle('stop', () => { if (chatAbort) chatAbort.abort(); });

  // Vix, beside the editor. In a folder of this computer she has her tools, and asks before she changes
  // or runs anything (vix-answer). Elsewhere she only talks, about the text of the open file.
  aiHandle('vix-ask', async (_e, { text, rel, project }) => {
    if (!settings.vix.show) throw new Error('Vix is hidden. You can show her again in Settings.');
    if (vixAsking) throw new Error('Vix is still answering.');
    const root = open && !remote && !open.only ? open.root : null;
    const mine = vixAsking = { abort: new AbortController(), id: null };
    let tool = '';
    let changed = false; // whether files may differ now
    try {
      const inside = root && rel && !outside.has(rel) && !sshUi.isServerFile(rel);
      const question = { session: 'host', text: String(text) };
      if (root) Object.assign(question, { root, project: !!project, path: inside ? resolveInside(root, rel) : undefined });
      else if (rel) question.file = { name: rel, text: String(await readAny(rel)).slice(0, 20000) };
      if (root && rel && !inside) send('vix-event', { type: 'note', text: `${rel} is not part of this project, so Vix does not see it.` });
      await askVix(question, {
        signal: mine.abort.signal,
        onEvent: (e) => {
          mine.id = e.id;
          if (e.type === 'tool') tool = e.name;
          if (e.type === 'result' && (!e.error || VIX_RUNS.has(tool)) && (VIX_EDITS.has(tool) || VIX_RUNS.has(tool))) changed = true;
          if (e.type === 'text') send('vix-event', { type: 'text', html: renderMarkdown(e.text) });
          else if (e.type === 'tool') send('vix-event', { type: 'tool', id: e.id, needs: e.needs, ...vixAction(e, root) });
          else send('vix-event', e);
        },
      });
      return { stopped: mine.abort.signal.aborted, canWork: !!root };
    } finally {
      vixAsking = null;
      // Not without need: a rescan stops a program that is being run or debugged.
      if (changed && open && open.root === root && !remote) local.invoke('rescan').catch(() => { /* reported by itself */ });
    }
  });
  ipcMain.handle('discord-file', (_e, rel) => { discordFile = rel ? path.posix.basename(String(rel).replace(/\\/g, '/')) : ''; showOnDiscord(); });
  ipcMain.handle('discord-status', () => ({ state: discord.state(), refused: discord.refused(), notBoth: discord.notBoth(), local: !!sharing && !sharing.publicUrl && !sharing.domainUrl }));
  ipcMain.handle('vix-answer', (_e, id, answer) => { if (vixAsking && vixAsking.id === id) vix.answer(id, typeof answer === 'string' ? answer.slice(0, 4000) : answer === true); });
  // Whether she may use the internet. Returns whether it is on.
  aiHandle('vix-web', async (_e, enable) => {
    if (enable && !settings.vix.web) {
      const ok = await confirmTool('Let Vix use the internet?',
        'Vix still runs on this computer, but she can search the web and read public pages through Exa (mcp.exa.ai), an outside service. Exa receives the search queries and page addresses.\n\nYour files are not sent, but she reads them and writes the queries herself, so she could put details from your project in one. Every lookup is listed in the conversation.', 'Allow');
      if (!ok) return false;
    }
    settings = store.write({ ...settings, vix: { ...settings.vix, web: !!enable } });
    return settings.vix.web;
  });
  ipcMain.handle('vix-stop', () => { if (vixAsking) vixAsking.abort.abort(); });
  ipcMain.handle('vix-reset', resetVix);

  // The VixCode screen. Whatever sends the user's code there is started by a click on it.
  const taskHtml = (task) => ({ ...task, turns: (task.turns || []).map((t) => ({ ...t, html: renderMarkdown(String(t.text || '')) })) });
  /** What is uploaded of the open project: { files, leftOut, excluded }. `pickAll`: also what the user has excluded. Never what looks like a secret, or what guests of a share do not get either. */
  function uploadFiles(root, pickAll = false) {
    const secrets = createSecrets(root, () => settings.collab.secrets);
    const skip = excluder(settings.exclude);
    const mine = pickAll ? () => false : uploadRules.matcher(leaveOut.get(root));
    const files = [];
    const leftOut = [];
    const excluded = [];
    const all = projectFiles(root, 5000, leftOut);
    for (const name of all) {
      if (skip(name)) continue; // of the scan settings, and so not in the list to choose from
      if (mine(name)) { excluded.push(name); continue; }
      if (secrets.hides(name)) { leftOut.push(name); continue; }
      let code = null;
      try {
        const full = path.join(root, name);
        if (fs.statSync(full).size <= 1600000) code = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(full)); // as it is, so that it comes back the same
      } catch { /* not text, or it cannot be read */ }
      if (code === null || code.includes('\0')) leftOut.push(name); else files.push({ path: name, code });
    }
    return { files, leftOut, excluded, more: all.length >= 5000 };
  }
  const leaveOut = uploadRules.createRules(path.join(app.getPath('userData'), 'vixcode-exclude.json'));
  let choice = null; // { root, names } of the list to choose from that is on screen
  const localRoot = () => { if (!open || remote || open.only) throw new Error('Open a folder of this computer first.'); return open.root; };
  function choices() {
    const rules = leaveOut.get(choice.root);
    const out = uploadRules.matcher(rules);
    return { rules, files: choice.names.map((name) => [name, !out(name)]) };
  }
  const listed = (names, max = 15) => `${names.slice(0, max).join('\n')}${names.length > max ? `\nand ${names.length - max} more` : ''}`;
  const codeOf = async (rel) => {
    if (isSecret(String(rel))) throw new Error('This file looks like it holds secrets, so it is not sent.');
    const code = String(await readAny(String(rel)));
    if (code.length > 400000) throw new Error('This file is too long for VixCode, which takes up to 400,000 characters.');
    return code;
  };
  const vixcodeDoes = {
    async status() {
      const s = { ready: vixcode.ready(), signedIn: vixcode.signedIn() };
      if (!s.signedIn) return s;
      try { const { user, premium } = await vixcode.me(); return { ...s, user: String(user), premium: !!premium, problem: vixcodeHere ? 'This system cannot encrypt your sign-in, so it is forgotten when CodeSec closes.' : '' }; } catch (err) { return { ...s, signedIn: !err.signedOut, problem: err.message }; }
    },
    async signIn() {
      await vixcode.signIn();
      const [win] = BrowserWindow.getAllWindows();
      if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    },
    code: (text) => vixcode.code(text),
    cancel: () => vixcode.cancel(),
    signOut() { if (vixcodeUpload) vixcodeUpload.abort(); return vixcode.signOut(); },
    // Tasks: on this computer (see tasks.js), without an account.
    tasks: () => tasks.list(),
    task: (key) => taskHtml(tasks.get(key)),
    start: (q) => tasks.start(q),
    message: ({ key, ...q }) => tasks.message(key, q),
    fix: ({ key, model }) => tasks.fix(key, model),
    stop: (key) => tasks.stop(key),
    async remove(key) {
      if (!await confirmTool('Delete this task?', 'It is deleted from this computer, with its code. Files that you put in your project stay, and so does what you uploaded.', 'Delete')) return false;
      tasks.remove(key);
      return true;
    },
    links: async () => groupLinks((await vixcode.links()).filter((l) => isKey(l.key))).map((l) => ({ ...l, links: l.keys.map((k) => vixcode.link(k)) })),
    async unlink({ title, keys }) {
      if (!await confirmTool(`Delete ${title || 'this upload'} from VixCode?`, `${keys.length > 1 ? 'Its links stop' : 'Its link stops'} working. The files on this computer stay.`, 'Delete')) return false;
      for (const key of keys) try { await vixcode.unlink(key); } catch (err) { if (err.status !== 404) throw err; }
      return true;
    },
    /** The project's files that can be uploaded: { rules, files: [[path, whether it will be]] }. */
    files() { const root = localRoot(); choice = { root, names: uploadFiles(root, true).files.map((f) => f.path) }; return choices(); },
    /** Changes what is left out: all `rules`, or one file or folder. */
    exclude({ root, rules, rel, on }) {
      if (!choice || choice.root !== localRoot() || (root && root !== choice.root)) throw new Error('Another project was opened. Choose the files again.');
      leaveOut.set(choice.root, rel ? uploadRules.toggled(leaveOut.get(choice.root), String(rel), !!on) : rules);
      return choices();
    },
    uploadStop() { if (vixcodeUpload) vixcodeUpload.abort(); },
    /** Uploads the open project, or the file `rel`: { files, links }, or null if the user said no. All of it, or nothing. */
    async upload({ rel, task: key, keep }) {
      if (vixcodeUpload) throw new Error('Another upload is still going on.');
      const mine = vixcodeUpload = new AbortController();
      const done = [];
      let titles = [];
      let kept = false;
      try {
        let name;
        let parts;
        if (rel) {
          const file = String(rel).replace(/\\/g, '/');
          name = path.posix.basename(file);
          if (open && !remote && !open.only && uploadRules.matcher(leaveOut.get(open.root))(file) && !await confirmTool(`Upload ${name} anyway?`, `You excluded ${file} from uploads of this project. Whoever has the link can read it.`, 'Upload anyway')) return null;
          parts = [[{ path: name, code: await codeOf(rel) }]];
        } else if (key) {
          const task = tasks.get(key);
          name = task.title.replace(/[()]/g, ' ').trim() || 'Task';
          const made = splitUpload(task.contents);
          parts = made.parts;
          if (!parts.length) throw new Error('This task has no files to share.');
          if (!vixcode.signedIn()) throw new Error('Sign in to VixCode first, under Projects. The task itself stays on this computer until you share it.');
          const text = [`Files:\n${listed(parts.flat().map((f) => f.path))}`, made.leftOut.length && `Left out, because they are too long:\n${listed(made.leftOut)}`, `${keep ? 'VixCode keeps this for 7 days.' : 'VixCode keeps this until its server restarts.'} Whoever has the link can read it. What you asked for is only in the title.`].filter(Boolean).join('\n\n');
          if (!await confirmTool('Share the files of this task by link?', text, 'Upload')) return null;
        } else {
          const root = localRoot();
          name = path.basename(root);
          const { files, leftOut, excluded, more } = uploadFiles(root);
          const made = splitUpload(files);
          parts = made.parts;
          const out = [...leftOut, ...made.leftOut];
          const n = parts.reduce((sum, p) => sum + p.length, 0);
          if (!n) throw new Error(excluded.length ? 'There is nothing left to upload. Tick some files under "choose files".' : 'There is no code to upload.');
          if (parts.length > 40) throw new Error(`This project is too big for VixCode: it would need ${parts.length} uploads. Leave some out with "choose files", or open a smaller folder of it.`);
          const bytes = parts.flat().reduce((sum, f) => sum + Buffer.byteLength(f.code), 0);
          const text = [`${n} file${n === 1 ? '' : 's'}, ${bytes < 1e5 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`}:\n${listed(parts.flat().map((f) => f.path))}`,
            excluded.length && `Excluded by you:\n${listed(excluded, 10)}`,
            out.length && `Left out, because they look like secrets, are not text, or are too long:\n${listed(out, 10)}`,
            `Folders with these names are not uploaded: ${[...SKIP_DIRS].join(', ')}.`,
            more && 'Only the first 5000 files were looked at.',
            `${keep ? 'VixCode keeps this for 7 days.' : 'VixCode keeps this until its server restarts.'} Whoever has the link can read it${parts.length > 1 ? `. It takes ${parts.length} links, because one holds up to 50 files` : ''}.`].filter(Boolean).join('\n\n');
          if (!await confirmTool(`Upload ${name} to VixCode?`, text, 'Upload')) return null;
        }
        const when = new Date();
        if (!rel) { // titles that no other upload has, so that stopping this one cannot take another's parts away
          const used = new Set((await vixcode.links()).map((l) => l.title));
          const make = () => parts.map((_, i) => titleOf(name, when, i, parts.length));
          while (make().some((t) => used.has(t))) when.setSeconds(when.getSeconds() + 1);
          titles = make();
        }
        let allowSecrets = false;
        for (const [i, files] of parts.entries()) {
          if (parts.length > 1) send('vixcode-event', { type: 'upload', text: `uploading part ${i + 1} of ${parts.length}…` });
          const question = { title: rel ? name.slice(0, 100) : titles[i], files, keep: !!keep };
          let r;
          try { r = await vixcode.shareFiles({ ...question, allowSecrets }, mine.signal); } catch (err) {
            if (!err.secrets) throw err;
            // The site found a password or key in the code itself, so the user decides, once for all of it.
            if (!await confirmTool('Upload this code anyway?', `There seems to be a password or key in it:\n\n${listed(err.secrets.map((s) => `${s.path}, line ${s.line + 1}`))}\n\nWhoever has the link can read it.${parts.length > i + 1 ? ' This also counts for the parts that follow.' : ''}`, 'Upload anyway')) return null;
            allowSecrets = true;
            r = await vixcode.shareFiles({ ...question, allowSecrets }, mine.signal);
          }
          if (!isKey(r && r.key)) throw new Error('VixCode did not send a link.');
          done.push(r.key);
        }
        kept = true;
        return { files: parts.flat().length, links: done.map((k) => vixcode.link(k)) };
      } catch (err) {
        if (mine.signal.aborted) return null;
        throw err;
      } finally {
        vixcodeUpload = null;
        if (!kept) { // no half project; the part that was under way may have arrived as well
          if (titles.length) await vixcode.links().then((all) => { for (const l of all) if (titles.includes(l.title) && isKey(l.key) && !done.includes(l.key)) done.push(l.key); }).catch(() => { /* then only the parts that are known */ });
          for (const key of done) await vixcode.unlink(key).catch(() => { /* it is in the list, to delete there */ });
        }
      }
    },
    /** Saves an upload in a new folder where the user wants it. Resolves with the folder, or null. */
    async download({ title, keys, missing }) {
      if (missing && !await confirmTool('Download what is left?', `${missing} part${missing === 1 ? '' : 's'} of this project ${missing === 1 ? 'is' : 'are'} not on VixCode any more, so files will be missing.`, 'Download')) return null;
      const files = [];
      for (const key of keys) files.push(...((await vixcode.shared(key)).contents || []).map((f) => ({ path: String(f.path).replace(/\\/g, '/'), code: String(f.code) })));
      if (!files.length) throw new Error('There are no files in it.');
      const picked = await dialog.showOpenDialog(win, { title: 'Where should the project go?', buttonLabel: 'Save here', properties: ['openDirectory', 'createDirectory'] });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const name = String(title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').replace(/^\.+/, '').slice(0, 80) || 'project';
      let to = path.join(picked.filePaths[0], name);
      for (let n = 2; fs.existsSync(to); n++) to = path.join(picked.filePaths[0], `${name}-${n}`);
      fs.mkdirSync(to);
      try {
        for (const f of files) {
          if (/[:\0]/.test(f.path) || f.path.split('/').some((p) => /^\.git[. ]*$/i.test(p))) throw new Error(`${f.path} is not a file name CodeSec saves, so nothing was saved.`);
          const full = resolveNewInside(to, f.path);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, f.code, { flag: 'wx' });
        }
      } catch (err) { fs.rmSync(to, { recursive: true, force: true }); throw err; } // the folder is new, so only these files are in it
      return to;
    },
    scan: async (rel) => vixcode.scan(path.posix.basename(String(rel).replace(/\\/g, '/')).slice(-200), await codeOf(rel)),
    /** CodeSec has the same rules as the site, so it is only asked about one that is newer. */
    rule: async (rule) => { const text = explainRule(rule); return renderMarkdown(/^Unknown rule/.test(text) ? await vixcode.rule(rule) : text); },
    /** Puts a task's files in the open project, after showing which. Resolves with their names, or null. */
    async save(key) {
      if (!open || remote || open.only) throw new Error('Open a folder of this computer first. The files are put there.');
      const { root } = open;
      const files = tasks.get(key).contents.map((f) => ({ path: String(f.path).replace(/\\/g, '/'), code: String(f.code) }));
      if (!files.length) throw new Error('This task has no files.');
      for (const f of files) { // all are looked at before the first is written
        if (/[:\0]/.test(f.path)) throw new Error(`${f.path} is not a file name CodeSec can save, so nothing was saved.`);
        f.full = resolveNewInside(root, f.path);
        if (f.path.split('/').some((p) => /^\.git[. ]*$/i.test(p))) throw new Error(`${f.path} would change Git's own files, so nothing was saved.`);
        f.there = fs.existsSync(f.full);
        if (f.there && !fs.statSync(f.full).isFile()) throw new Error(`${f.path} is a folder in your project, so nothing was saved.`);
      }
      const old = files.filter((f) => f.there);
      const names = (list) => `${list.slice(0, 20).map((f) => f.path).join('\n')}${list.length > 20 ? `\nand ${list.length - 20} more` : ''}`;
      const fresh = files.filter((f) => !f.there);
      const text = [fresh.length && `New:\n${names(fresh)}`, old.length && `REPLACED, what they hold now is lost:\n${names(old)}`, 'Code from an AI can be wrong. Check it before you run it.'].filter(Boolean).join('\n\n');
      if (!await confirmTool(`Put ${files.length === 1 ? 'this file' : `these ${files.length} files`} in ${path.basename(root)}?`, text, old.length ? 'Replace and save' : 'Save')) return null;
      if (!open || open.root !== root) throw new Error('Another project was opened meanwhile, so nothing was saved.');
      for (const f of files) { fs.mkdirSync(path.dirname(f.full), { recursive: true }); fs.writeFileSync(f.full, f.code); }
      local.invoke('rescan').catch(() => { /* reported by itself */ });
      return files.map((f) => f.path);
    },
  };
  /** One answer for a task, from a model on this computer. */
  async function askForTask(messages, { model, signal, onText }) {
    if (ghostAbort) ghostAbort.abort();
    answering++;
    try {
      if (mythos.isMythos(model)) { const text = await askMythos('tasks', model, messages, signal); return { text, cut: /\(Cut off: the answer reached the length limit\.\)$/.test(text) }; }
      mythos.release();
      if (settings.ai.provider !== 'ollama') return { text: (await ai.chat({ provider: settings.ai.provider, endpoint: settings.ai.endpoint, model, allowRemote: settings.ai.allowRemoteEndpoint }, messages, { signal, timeoutMs: 600000, maxTokens: 8192 })).text };
      const endpoint = ollamaAt();
      if (!endpoint) throw new Error('The address of Ollama in Settings is not on this computer, so nothing was sent.');
      const num_ctx = taskContext();
      let text = '';
      let cut = false;
      try {
        for await (const part of await client(endpoint, { signal }).chat({ model, messages, stream: true, think: false, options: { temperature: 0.2, num_ctx, num_predict: num_ctx / 2 } })) {
          text += (part.message && part.message.content) || '';
          onText(text);
          if (part.done) cut = part.done_reason === 'length';
        }
      } catch (err) {
        if (signal.aborted) throw err;
        throw new Error(/fetch failed|ECONNREFUSED/i.test(`${err.message} ${err.cause && err.cause.code}`) ? `Ollama is not running at ${endpoint}. Start it and try again.` : `The model on this computer: ${err.message}`);
      }
      if (!text.trim()) throw new Error('The model gave no answer. Try again, or another model.');
      return { text, cut };
    } finally { answering--; answered = Date.now(); }
  }
  /** Tokens for the question and the answer together; more needs more memory. */
  const taskContext = () => (sizeFor(settings.vix.size) === 'light' ? 8192 : 16384);
  const taskText = new Map(); // task -> the newest text that is still to be drawn
  tasks = createTasks({
    dir: path.join(app.getPath('userData'), 'tasks'),
    ask: askForTask,
    room: (model) => (mythos.isMythos(model) ? 3000 : (taskContext() / 2) * 3), // about three characters to a token
    /** What CodeSec's own scanner says, with nothing sent anywhere. */
    scan(files) {
      const known = files.filter((f) => languageFor(f.path));
      const findings = known.flatMap((f) => scanCode(f.code, { fileName: f.path, disabledRules: settings.disabledRules, minSeverity: settings.minimumSeverity }).map(({ ruleId, title, severity, why, advice, line }) => ({ path: f.path, ruleId, title, severity, why, advice, line })));
      return { verdict: findings.some((f) => ['high', 'critical'].includes(f.severity)) ? 'serious' : findings.length ? 'review' : known.length ? 'passed' : 'unchecked', findings, unchecked: files.filter((f) => !known.includes(f)).map((f) => f.path) };
    },
    onEvent(e) {
      if (e.type !== 'text') { taskText.delete(e.key); send('vixcode-event', e.type === 'task' ? { ...e, task: taskHtml(e.task) } : e); return; }
      if (!taskText.has(e.key)) setTimeout(() => { if (!taskText.has(e.key)) return; const text = taskText.get(e.key); taskText.delete(e.key); send('vixcode-event', { type: 'text', key: e.key, html: renderMarkdown(text) }); }, 80);
      taskText.set(e.key, e.text);
    },
  });
  const VIXCODE_PLAIN = ['status', 'signIn', 'code', 'cancel', 'signOut', 'links', 'unlink', 'files', 'exclude', 'upload', 'uploadStop', 'download', 'scan', 'rule']; // work with all AI turned off too
  ipcMain.handle('vixcode', (_e, what, arg) => {
    if (!Object.hasOwn(vixcodeDoes, what)) throw new Error('Unknown request.');
    if (settings.noAi && !VIXCODE_PLAIN.includes(what)) throw new Error('AI is turned off in Settings.');
    return vixcodeDoes[what](arg);
  });

  // Claude: edits and commands are approved one by one in the Claude tab (see claude.js).
  aiHandle('claude-send', async (_e, { text, mode }) => {
    if (!open) throw new Error('Open a project first.');
    // Anthropic does not let an app like this one run its own Claude features on other
    // people's Claude plans, so the installed app needs a key here. Claude accounts
    // work in the Claude Code terminal instead (see claude-terminal.js).
    if (app.isPackaged && !readClaudeKey() && !process.env.ANTHROPIC_API_KEY) {
      throw new Error('This panel needs an Anthropic API key. To use your Claude account instead, switch to the Claude Code terminal above.');
    }
    if (!settings.claude.enable) {
      const ok = await confirmTool('Turn on Claude?',
        'Unlike the on-device chat, this sends your messages, and the project files Claude reads, to Anthropic over the internet. Usage is billed to your Anthropic account.\n\nClaude asks before it changes a file or runs a command. You can turn this off again in Settings.', 'Turn on');
      if (!ok) return { cancelled: true };
      settings = store.write({ ...settings, claude: { ...settings.claude, enable: true } });
    }
    const { root } = open;
    const on = backend();
    let spawn;
    if (remote) {
      const key = readClaudeKey() || process.env.ANTHROPIC_API_KEY || '';
      if (!claudeOnServer.has(remote)) {
        await remote.needClaude();
        const ok = await confirmTool(`Run Claude on ${on.id}?`, `Claude works directly on the server, with the Claude Code program installed there.${key ? '\n\nYour Anthropic API key is passed to it for each message. It is not saved there, but an administrator of that server could read it while Claude runs.' : ''}`, 'Run there');
        if (!ok) return { cancelled: true };
        claudeOnServer.add(on);
      }
      spawn = on.spawnClaude(key);
    }
    const { panel } = memory.get(claudeProject);
    if (panel && !await claudeSessions().exists(panel)) { // Claude Code deletes old ones by itself
      claude.resume(null);
      memory.update(claudeProject, { panel: null });
      send('claude-event', { type: 'tool', text: 'Claude no longer has the earlier conversation, so this starts a new one.' });
    }
    memory.add(claudeProject, { type: 'you', text });
    try {
      return await claude.send({ root, text, mode, model: settings.claude.model, apiKey: readClaudeKey(), spawn });
    } finally {
      // Whatever it changed, even in a turn that failed or was stopped.
      if (mode === 'ask' && on === backend() && open && open.root === root) on.invoke('rescan').catch(() => { /* reported by itself */ });
    }
  });
  ipcMain.handle('claude-answer', (_e, id, reply) => claude.answer(id, reply));
  ipcMain.handle('claude-stop', () => claude.stop());
  ipcMain.handle('claude-reset', () => { claude.reset(); if (claudeProject) memory.update(claudeProject, { panel: null, log: [] }); });
  ipcMain.handle('claude-forget', () => forgetClaude('panel'));
  ipcMain.handle('claude-has-key', () => fs.existsSync(claudeKeyFile));
  ipcMain.handle('claude-set-key', (_e, key) => {
    if (!key) { fs.rmSync(claudeKeyFile, { force: true }); return; }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('This system cannot encrypt the key. Set the ANTHROPIC_API_KEY environment variable instead.');
    fs.writeFileSync(claudeKeyFile, safeStorage.encryptString(String(key)));
  });

  // Claude Code itself, in a terminal: it has its own sign-in, folder trust prompt and approvals.
  aiHandle('claude-term-start', (_e, { cols, rows }) => {
    if (!open) throw new Error('Open a project first.');
    return claudeTerm.start({ cols, rows });
  });
  ipcMain.handle('claude-term-write', (_e, data) => claudeTerm.write(data));
  ipcMain.handle('claude-term-resize', (_e, { cols, rows }) => claudeTerm.resize(cols, rows));
  ipcMain.handle('claude-term-stop', () => claudeTerm.stop());

  // Code generation — "write me X", grounded by real examples (engine/codegen-examples.json)
  const mythosCode = async (model, ctx) => {
    const text = await askMythos('generate', model, codegen.buildGenerateMessages({ ...ctx, training: training.relevant(ctx.prompt, ctx.lang, 1500), ...SMALL }), genAbort.signal);
    const { code, lang } = codegen.extractCode(text);
    return { code, lang, notes: /```/.test(text) ? text.replace(/```[\s\S]*?```/, '').trim() : '', text };
  };
  aiHandle('generate-code', async (_e, { model, rel, prompt, lang }) => {
    const currentCode = rel ? await readAny(rel) : '';
    genAbort = new AbortController();
    if (!mythos.isMythos(model)) mythos.release();
    const result = mythos.isMythos(model) ? await mythosCode(model, { prompt, lang, fileName: rel, currentCode }) : await ai.generateCode(
      { provider: settings.ai.provider, endpoint: settings.ai.endpoint, model, allowRemote: settings.ai.allowRemoteEndpoint },
      { prompt, lang, fileName: rel, currentCode, training: training.relevant(prompt, lang), allowActions: !!settings.agent.enableActions },
      { signal: genAbort.signal, timeoutMs: 300000, fetchImpl: modelTools.roomFor(model) },
    );
    const action = settings.agent.enableActions ? agentModule.extractAction(result.text) : null;
    return { ...result, notesHtml: renderMarkdown(result.notes), action, actionLabel: action ? agentModule.describeAction(action, open && !remote ? open.root : null) : null };
  });
  aiHandle('generate-scaffold', async (_e, { model, prompt, lang }) => {
    genAbort = new AbortController();
    if (!mythos.isMythos(model)) mythos.release();
    if (mythos.isMythos(model)) {
      const text = await askMythos('generate', model, codegen.buildScaffoldMessages({ prompt, lang, training: training.relevant(prompt, lang, 1500), ...SMALL, maxFiles: 4 }), genAbort.signal);
      const { files, notes } = codegen.extractFiles(text);
      return { files, notes, text, notesHtml: renderMarkdown(files.length ? notes : text) };
    }
    const result = await ai.scaffoldProject(
      { provider: settings.ai.provider, endpoint: settings.ai.endpoint, model, allowRemote: settings.ai.allowRemoteEndpoint },
      { prompt, lang, training: training.relevant(prompt, lang) },
      { signal: genAbort.signal, timeoutMs: 300000, fetchImpl: modelTools.roomFor(model) },
    );
    return { ...result, notesHtml: renderMarkdown(result.notes) };
  });
  ipcMain.handle('generate-stop', () => { if (genAbort) genAbort.abort(); });

  ipcMain.handle('explorer-context-menu', (_e, { rel, isDir }) => explorerMenu(rel, isDir));

  ipcMain.handle('lint-text', (_e, rel, text) => (open && settings.lint.enable ? lint(String(text), String(rel), { godot: open.godot }) : []));

  // Extensions imported from VS Code (data only, see vscode-import.js)
  const editorSettings = makeEditorSettings(path.join(app.getPath('userData'), 'editor'));
  editorSettings.watch((name, text) => send('vscode-file', { name, text })); // changed in another CodeSec window
  ipcMain.handle('vscode-files', () => Object.entries(editorSettings.read()).filter(([, text]) => text !== null).map(([name, text]) => ({ name, text })));
  ipcMain.handle('vscode-file-set', (_e, name, text) => editorSettings.write(String(name), text));
  ipcMain.handle('vscode-start', async (_e, { light, ai, vix: withVix } = {}) => {
    if (!vscodePage) { vscodePage = vscodeHost.startPage({ dir: __dirname }); vscodePage.catch(() => { vscodePage = null; }); }
    const page = await vscodePage;
    const extra = { light: !!light, ai: !!ai, vix: !!withVix, shared: editorSettings.read() };
    if (remote) {
      const mine = remote;
      const { root, label } = open;
      let there;
      try { there = await vscodeOnServer(mine); } catch (err) {
        if (remote !== mine) return { stale: true };
        return { server: true, why: `The new editor could not start on ${mine.id}, so this is the classic one. ${err.message}` };
      }
      if (remote !== mine) return { stale: true };
      if (!there) return { server: true };
      return { url: page.url({ ...there, commit: vscodeHost.product(vscodeHome).commit }, root, { ...extra, where: mine.id }), origin: page.origin, root: label };
    }
    const root = open ? open.root : null;
    const file = open && open.only ? path.relative(open.root, open.only).split(path.sep).join('/') : undefined;
    if (!vscodeRunning) {
      vscodeRunning = vscodeHost.start({ home: vscodeHome, data: path.join(app.getPath('userData'), 'vscode-server'), onExit: () => { vscodeRunning = null; if (!remote) send('vscode-stopped', {}); } });
      vscodeRunning.catch(() => { vscodeRunning = null; });
    }
    const host = await vscodeRunning;
    vscodeStop = host.stop;
    return { url: page.url(host, root, { ...extra, file }), origin: page.origin, root };
  });
  ipcMain.handle('ext-list', () => {
    const versions = extensionStore.versions();
    return vscodeImport.findExtensions().map(({ dir, ...e }) => ({ ...e, imported: versions[e.id] || null }));
  });
  ipcMain.handle('ext-import', (_e, ids) => {
    const done = [];
    for (const e of vscodeImport.findExtensions().filter((x) => x.usable && ids.includes(x.id))) {
      try { done.push({ id: e.id, name: e.name, problems: extensionStore.import(e.dir).problems }); } catch (err) { done.push({ id: e.id, name: e.name, problems: [err.message], failed: true }); }
    }
    applyAppearance();
    return done;
  });
  ipcMain.handle('ext-remove', (_e, id) => { extensionStore.remove(String(id)); applyAppearance(); });
  ipcMain.handle('ui-theme', () => uiTheme);
  ipcMain.handle('ext-load', () => {
    const extensions = extensionStore.all();
    const wasm = extensions.some((e) => e.grammars.length) ? fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')) : null;
    return { extensions, wasm };
  });

  ipcMain.handle('git-normalize-url', (_e, input) => git.normalizeGithubUrl(input));

  ipcMain.handle('collab-ngrok', async () => {
    if (!sharing) throw new Error('Start sharing first.');
    if (ngrokProc) return { error: 'already starting/running' };
    const cmd = resolveNgrok((settings.collab && settings.collab.ngrokCommand) || 'ngrok');
    try {
      ngrokProc = cp.spawn(cmd, ['http', String(sharing.port), '--log=stdout'], { windowsHide: true });
    } catch (err) {
      ngrokProc = null;
      return { error: `Could not start "${cmd}": ${err.message}` };
    }
    ngrokProc.on('error', () => { ngrokProc = null; });
    ngrokProc.on('exit', () => { ngrokProc = null; });
    // ngrok exposes its own assigned public URL via a local web API once up.
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (!ngrokProc) return { error: `"${cmd}" exited before it came up. Is ngrok installed and on PATH, or signed in (ngrok config add-authtoken)?` };
      try {
        // The second ngrok, of another CodeSec window, is at 4041, and so on.
        const answers = await Promise.all(Array.from({ length: 10 }, (_, n) => fetch(`http://127.0.0.1:${4040 + n}/api/tunnels`, { signal: AbortSignal.timeout(2000) }).then((res) => res.json()).catch(() => null)));
        const publicUrl = sharing && tunnelFor(answers, sharing.port);
        if (publicUrl) {
          sharing.publicUrl = publicUrl;
          showOnDiscord();
          return { publicUrl };
        }
      } catch { /* ngrok's local API isn't up yet; keep waiting */ }
    }
    return { error: 'Timed out waiting for ngrok to report its public URL.' };
  });

  ipcMain.handle('collab-domain', async (_e, input) => {
    if (!sharing) throw new Error('Start sharing first.');
    if (domainTunnel) return { error: 'already starting/running' };
    const domain = cloudflared.normalizeDomain(input);
    if (routeClearing) await routeClearing; // the last one, which may be the same
    if (!sharing) return { stopped: true };
    if (domainTunnel) return { error: 'already starting/running' };
    // They would use the same tunnel, and Cloudflare would send guests to either project.
    const release = await claim('domain', app.getPath('userData'));
    if (!release) return { error: 'Another CodeSec window is sharing on your domain. Stop sharing there first, or use a public link (ngrok) here.' };
    if (!sharing || domainTunnel) { release(); return sharing ? { error: 'already starting/running' } : { stopped: true }; }
    domainClaim = release;
    saveCollab({ domain });
    const mine = sharing;
    const tunnel = cloudflared.createDomainTunnel({
      dir: path.join(app.getPath('userData'), 'cloudflared'), domain, port: mine.port, command: settings.collab.cloudflaredCommand,
      onStatus: (text) => { if (domainTunnel === tunnel) send('collab-domain-status', { text }); },
      onExit: () => {
        if (domainTunnel !== tunnel) return;
        domainTunnel = null;
        mine.domainUrl = null;
        showOnDiscord();
        clearRoute(tunnel, `cloudflared stopped, so ${domain} no longer works. `);
      },
    });
    domainTunnel = tunnel;
    try {
      mine.domainUrl = await tunnel.start();
      showOnDiscord();
      return { domainUrl: mine.domainUrl };
    } catch (err) {
      if (tunnel.stopped) return { stopped: true };
      if (domainTunnel === tunnel) domainTunnel = null;
      await clearRoute(tunnel);
      return { error: err.message };
    }
  });

  // MCP server: exposes the open project to an external MCP client (Claude
  // Desktop, Claude Code, etc.) - list/read/write/move/copy/delete files, run
  // shell commands, and run CodeSec's own scanner. Loopback-only, token-gated,
  // off by default; starting it always goes through confirmTool(), since an
  // external program driving real commands and file changes on this machine
  // is at least as consequential as anything else gated that way here.
  ipcMain.handle('mcp-status', () => mcpSession ? { port: mcpSession.port, token: mcpSession.token } : null);
  aiHandle('mcp-start', async () => {
    if (mcpSession) return { port: mcpSession.port, token: mcpSession.token };
    const ok = await confirmTool('Start the MCP server?',
      "Lets an MCP client you configure (Claude Desktop, Claude Code, etc.) list, read, write, move, copy and delete files in whichever project is open here, and run commands there, through a token you give it. For a project on a server, that means on the server.\n\nIt only listens on this computer (127.0.0.1) - nothing is exposed to your network or the internet.");
    if (!ok) return null;
    let token = settings.mcp.token;
    if (!token) { token = mcpModule.randomToken(); settings = store.write({ ...settings, mcp: { ...settings.mcp, token } }); }
    let handle;
    try {
      handle = await mcpModule.createServer({
        token, port: settings.mcp.port,
        tools: Object.fromEntries(Object.keys(mcpModule.makeTools()).map((name) => [name, (args) => backend().invoke('tool', name, args)])),
      });
    } catch (err) {
      return { error: `Could not start the MCP server: ${err.message}` };
    }
    mcpSession = handle;
    return { port: handle.port, token: handle.token };
  });
  ipcMain.handle('mcp-stop', async () => { if (mcpSession) { await mcpSession.close(); mcpSession = null; } });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 900, title: 'CodeSec', backgroundColor: windowColor(), autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // The workbench has unsaved files that it could not put aside. Without this, the window would silently not close.
  win.webContents.on('will-prevent-unload', (e) => {
    const leave = dialog.showMessageBoxSync(win, { type: 'warning', message: 'Some files have unsaved changes.', detail: 'They are lost if you leave now.', buttons: ['Stay', 'Leave without saving'], defaultId: 0, cancelId: 0 });
    if (leave === 1) e.preventDefault();
  });
  // Nothing in an opened project may navigate the window or open another one.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Electron shows no context menu of its own anywhere by default - without
  // this, right-clicking the code editor, chat/generate input, commit
  // message box, or any Settings field does nothing at all. The Explorer
  // tree builds its own richer menu (explorerMenu, above) and calls
  // preventDefault() on that DOM event, which suppresses this one for it, so
  // there's no double menu there.
  win.webContents.on('context-menu', (_event, params) => {
    const items = [];
    if (params.isEditable) {
      items.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText) {
      items.push({ role: 'copy' });
    } else {
      return; // nothing useful to offer here
    }
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.on('closed', () => sshUi.closeWindows()); // they are of no use without the editor
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

/** Discord started CodeSec for an accepted game invite: that opens in the browser, and no window of CodeSec does. */
const forInvite = process.argv.map((a) => /^discord-(\d{17,20}):/.exec(a)).find(Boolean);
function onlyInvite(clientId) {
  if (!app.requestSingleInstanceLock({ extra: true })) { app.quit(); return; } // the one that is open hears of it too
  app.releaseSingleInstanceLock(); // a file opened meanwhile must not end up here
  const link = createDiscord({ clientId, retryMs: 1000, onJoin: (secret) => { openInvite(secret).catch(() => {}).finally(() => app.quit()); } });
  app.on('before-quit', () => link.stop());
  link.start();
  setTimeout(() => app.quit(), 60000);
}
const cwd = process.cwd();
const first = targetFrom(process.argv, cwd);
/** Starts another CodeSec, which has its own project, terminals and sharing. */
function newWindow() {
  const child = cp.spawn(process.env.APPIMAGE || process.execPath, [...(app.isPackaged ? [] : [__dirname]), '--new-window'], { detached: true, stdio: 'ignore', cwd: app.getPath('home') });
  child.on('error', (err) => send('problem', `Could not open another window: ${err.message}`));
  child.unref();
}
// Every start opens a window of its own, except for a single file, which belongs in one that is open.
// A link that joins a project gets a window of its own too; one that only opens CodeSec shows the one that is there.
const byLink = appLink.linkFrom(process.argv);
let askedToJoin = byLink && !byLink.open ? { link: byLink.join || '' } : null; // until the page asks for it
const joins = (byLink && byLink.open) || (!process.argv.includes('--new-window') && first && fs.statSync(first).isFile());
const isFirst = !forInvite && app.requestSingleInstanceLock(joins ? { target: byLink ? null : first } : { extra: true });
if (forInvite) {
  app.whenReady().then(() => onlyInvite(forInvite[1]));
} else if (!isFirst && joins) {
  app.quit();
} else {
  if (!isFirst) app.setPath('sessionData', sessionFolder(app.getPath('temp'), app.getPath('userData')));
  app.on('second-instance', (_e, _argv, _cwd, data) => {
    if (!win || (data && data.extra)) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    if (data && data.target) openPath(data.target);
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'File', submenu: [
        { label: 'New Window', accelerator: 'Ctrl+Shift+N', click: newWindow },
        { label: 'Open Folder…', accelerator: 'Ctrl+O', click: () => choose(['openDirectory']) },
        { label: 'Open File…', click: () => choose(['openFile']) },
        { label: 'Open Remote Folder…', accelerator: 'Ctrl+Shift+O', click: () => sshUi.openWindow() },
        { label: 'Rescan', accelerator: 'F5', click: () => { backend().invoke('rescan').catch((err) => send('problem', err.message)); } },
        { label: 'Export Report…', accelerator: 'Ctrl+E', click: exportReport },
        { type: 'separator' },
        // The page listens for the keys itself, so that they work the same everywhere in it.
        { label: 'Command Palette…', accelerator: 'Ctrl+Shift+P', registerAccelerator: false, click: () => send('command-palette', {}) },
        { type: 'separator' }, { role: 'quit' },
      ] },
      { role: 'editMenu' }, { role: 'viewMenu' },
    ]));
    handlers();
    // Windows 11 keeps its first right-click menu to registered packages (explorer-menu.js).
    if (isFirst && app.isPackaged && process.platform === 'win32' && Number(require('os').release().split('.')[2]) >= 22000) {
      setTimeout(() => windowsMenu.register({ resources: process.resourcesPath, data: path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'CodeSec', 'explorer-menu'), exe: process.execPath }).catch((err) => console.error(`Explorer menu: ${err.message}`)), 3000);
    }
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      try { appLink.registerOnLinux({ exe: process.env.APPIMAGE, home: app.getPath('home') }); } catch (err) { console.error(`codesec:// links: ${err.message}`); }
    }
    clearEmpty(path.join(app.getPath('userData'), 'joined'));
    createWindow();
    applyDiscord();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (e) => {
    if (remote) { // it may have to save shared edits over there first
      e.preventDefault();
      leaveRemote().catch(() => { remote = null; }).finally(() => app.quit());
      return;
    }
    mythos.stop();
    vix.stop();
    discord.stop();
    lsp.stop();
    vscodeStop();
    stopVscodeThere();
    claude.stop();
    claudeTerm.stop();
    local.close();
    leaveJoined();
    if (joining) joining.leave();
    endSharing();
    sshUi.stop();
    if (mcpSession) { try { mcpSession.close(); } catch { /* ignore */ } }
    if (routeClearing) { // give Cloudflare a moment, then quit either way
      e.preventDefault();
      Promise.race([routeClearing, new Promise((r) => setTimeout(r, 15000))]).then(() => { routeClearing = null; app.quit(); });
    }
  });
}
