'use strict';
// The "open-remote" windows: signing in to a server, a container or a share, browsing its
// files, and opening them in the main window. A server's folder is edited over there, by
// CodeSec's own backend on it (remote.js), or on request as a local copy linked to it.
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { windowColor } = require('./window-color');
const fs = require('fs');
const path = require('path');
const ssh = require('./ssh');
const network = require('./network');
const serverKit = require('./server-kit');
const containers = require('./containers');
const { googleDrives } = require('./drives');
const { MAX_BYTES } = require('./files');
const { FolderConnection } = require('./folder-connection');

const MANY_FILES = 1000;
const MANY_BYTES = 50 * 1024 * 1024;
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const some = (list, n = 15) => list.slice(0, n).join('\n') + (list.length > n ? `\n… and ${list.length - n} more` : '');

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

/**
 * getMain: the main window. getOpen: the open project if it is on this computer; getRemote: its
 * backend if it is not. openTarget, openRemote: open a project in the main window.
 * openFile: opens a file of this computer in a tab there, whatever project is open.
 * send: an event to the main window. editing: resolves to the files below a folder with unsaved edits.
 */
function createSsh({ getMain, getOpen, getRemote, openTarget, openRemote, openFile, send, editing, getSettings, features }) {
  const data = app.getPath('userData');
  const profilesFile = path.join(data, 'ssh-connections.json');
  const hostsFile = path.join(data, 'ssh-hosts.json');
  const links = ssh.createLinks(path.join(data, 'ssh-links'));
  const copies = path.join(app.getPath('home'), 'CodeSec-SSH');
  const connections = new Map(); // profile id -> Connection
  const windows = new Set();
  const shells = new Map(); // web contents id -> the terminal's stream
  const serverFiles = new Map(); // name in the editor -> { id, file, seen }: single files edited on a server

  const profiles = () => { const p = readJson(profilesFile, []); return Array.isArray(p) ? p : []; };
  const saveProfiles = (list) => fs.writeFileSync(profilesFile, JSON.stringify(list, null, 1));
  const windowOf = (e) => BrowserWindow.fromWebContents(e.sender) || getMain();
  const ask = async (parent, opts) => (await dialog.showMessageBox(parent, { noLink: true, defaultId: 1, cancelId: 1, ...opts })).response === 0;

  function connection(id) {
    const c = connections.get(id);
    if (!c) throw new Error('Not connected to this server.');
    return c;
  }

  /** Asks about a server seen for the first time, and warns loudly when a known one has a different key. */
  async function checkHost(parent, { host, port }, { type, fingerprint }) {
    const name = `${host}:${port}`;
    const known = readJson(hostsFile, {});
    const before = Object.prototype.hasOwnProperty.call(known, name) ? known[name] : null;
    if (before && before.fingerprint === fingerprint) return true;
    const ok = await ask(parent, before ? {
      type: 'warning', buttons: ['Trust the new key', 'Cancel'],
      message: `The identity of ${name} has changed`,
      detail: `Someone may be intercepting the connection, or the server was reinstalled. Only continue if you know why it changed.\n\nNow:    ${type} ${fingerprint}\nBefore: ${before.type} ${before.fingerprint}`,
    } : {
      type: 'question', buttons: ['Connect', 'Cancel'],
      message: `First connection to ${name}`,
      detail: `Check that this is the fingerprint of your server's key:\n\n${type}\n${fingerprint}\n\nIt is remembered, and you are warned if it ever changes.`,
    });
    if (ok) fs.writeFileSync(hostsFile, JSON.stringify({ ...readJson(hostsFile, {}), [name]: { type, fingerprint } }, null, 1));
    return ok;
  }

  /** The link of the open project, if it has one. */
  const openLink = () => { const open = getOpen(); return open ? links.get(open.root) : null; };
  function linkState() {
    const remote = getRemote();
    if (remote) return { root: remote.open.label, label: remote.open.label, inPlace: true, auto: false, connected: connections.has(remote.id) };
    const link = openLink();
    return link ? { root: link.root, label: `${link.profileId}:${link.remoteDir}`, auto: link.auto, connected: connections.has(link.profileId) } : null;
  }
  const announce = () => send('ssh-link', linkState());
  const editingIn = async (link) => new Set(await editing(link.root));

  function linkFor(id, dir) {
    // The open project may itself be linked to this place (a local project sent there earlier).
    const now = openLink();
    if (now && now.profileId === id && now.remoteDir === dir) return now;
    const root = ssh.localFolderFor(copies, id, dir);
    fs.mkdirSync(root, { recursive: true });
    return links.set(root, id, dir);
  }

  function showInEditor(link, rel) {
    openTarget(link.root);
    send('ssh-opened', { rel: rel || null });
    announce();
    focusMain();
  }
  function focusMain() {
    const main = getMain();
    if (main) { if (main.isMinimized()) main.restore(); main.focus(); }
  }

  /** The codesec command on a server or in a container, put there or updated first if needed; null when the user says no. */
  async function kitOn(id, parent, onProgress, { ask: always = false } = {}) {
    const conn = connection(id);
    if (!(conn.container ? features.containers : features.server)) throw new Error('This part was not chosen when CodeSec was installed.');
    const there = await serverKit.installed(conn);
    if (there && there.current && !always) return { bin: there.bin };
    if ((!there || always) && !await ask(parent, {
      type: 'question', buttons: ['Set up', 'Cancel'], message: `Set up CodeSec on ${id}?`,
      detail: 'Copies CodeSec without its window, and your scan settings, into ~/.codesec there. With it, the files are edited where they are, and scans, runs, builds, the terminal and Git work there too. API keys, tokens and passwords are not copied.',
    })) return null;
    return serverKit.install(conn, getSettings(), onProgress, (major) => ask(parent, {
      type: 'question', buttons: ['Add Node.js', 'Cancel'], message: major ? `Node.js ${major} on ${id} is too old for CodeSec` : `${id} has no Node.js`,
      detail: 'CodeSec can put the official Node.js 22 into ~/.codesec/node there. It is downloaded from nodejs.org to this computer first and checked. Nothing else on the server changes.',
    }));
  }

  /** Opens a folder where it is. */
  async function openInPlace(id, root, parent, onProgress) {
    const now = getRemote();
    if (now && now.id === id && now.open.root === root) await now.invoke('rescan');
    else {
      const kit = await kitOn(id, parent, onProgress);
      if (!kit) return null;
      await openRemote({ id, root, bin: kit.bin, getConn: () => connection(id) });
    }
    send('ssh-opened', { rel: null });
    announce();
    focusMain();
    return { inPlace: true, root };
  }

  /* Single files on a server, edited there without any setup. */
  async function readServerFile(name, forTab) {
    const f = serverFiles.get(name);
    const conn = connection(f.id);
    const st = await conn.stat(f.file);
    if (!st) throw new Error(`${name} is no longer there.`);
    if (st.type !== 'file') throw new Error(`${name} is not a regular file.`);
    if (st.size > MAX_BYTES) throw new Error('File is too large to show.');
    const bytes = await conn.call('readFile', f.file);
    if (bytes.includes(0)) throw new Error(`${path.posix.basename(f.file)} is not a text file.`);
    if (forTab) f.seen = st; // what the user edits from; the chat reading the file does not count
    return bytes.toString('utf8');
  }
  async function writeServerFile(name, text) {
    const f = serverFiles.get(name);
    const conn = connection(f.id);
    const st = await conn.stat(f.file);
    if (st && f.seen && (st.mtime !== f.seen.mtime || st.size !== f.seen.size) && !await ask(getMain(), {
      type: 'warning', buttons: ['Overwrite', 'Cancel'], message: `${name} was changed there since you opened it`, detail: 'Overwriting replaces that version with yours.',
    })) throw new Error(`${path.posix.basename(f.file)} was not saved.`);
    f.seen = await conn.write(f.file, Buffer.from(text));
  }

  /** Uploads several files, asking once about those that changed on the server. */
  async function pushMany(parent, conn, link, rels, onProgress = () => {}) {
    const conflicts = [];
    let uploaded = 0;
    let done = 0;
    for (const rel of rels) {
      const r = await ssh.push(conn, link, rel);
      if (r.conflict) conflicts.push(rel); else if (r.uploaded) uploaded++;
      onProgress({ done: ++done, total: rels.length });
    }
    if (conflicts.length && await ask(parent, {
      type: 'warning', buttons: ['Overwrite on server', 'Leave them'],
      message: `${conflicts.length} file(s) on the server are different and were not last changed from here. Overwrite them?`, detail: some(conflicts),
    })) {
      for (const rel of conflicts.splice(0)) { await ssh.push(conn, link, rel, { force: true }); uploaded++; }
    }
    return { uploaded, left: conflicts.length };
  }

  /** Copies the project into a share or transfer folder. It is not linked: saving goes on here only. */
  async function sendToFolder(parent, conn, root, target, onProgress) {
    const { changed, skipped } = ssh.localChanges({ root, files: {} });
    const there = await conn.stat(target);
    if (!await ask(parent, {
      type: there ? 'warning' : 'question', buttons: [there ? 'Overwrite' : 'Send', 'Cancel'],
      message: `Copy ${changed.length} file(s) to ${conn.at(target)}?`,
      detail: `${there ? 'That folder is already there. Files of the same name are overwritten.\n\n' : ''}${some(changed)}${skipped.length ? `\n\nLeft out (dependency and build folders, very large files):\n${some(skipped, 8)}` : ''}`,
    })) return null;
    for (const d of new Set(['', ...changed.map((rel) => path.posix.dirname(rel))])) await conn.mkdirp(path.posix.join(target, d));
    let done = 0;
    await ssh.mapLimit(changed, 6, async (rel) => {
      await conn.call('fastPut', path.join(root, rel), path.posix.join(target, rel));
      onProgress({ done: ++done, total: changed.length });
    });
    return { uploaded: done, left: 0, target, direct: true };
  }

  /** Makes a folder of Windows' browsable in the SSH window. */
  async function browseFolder(folder, id) {
    const conn = new FolderConnection(folder, id);
    const home = await conn.list('/');
    connections.set(id, conn);
    return { id, direct: true, ...home };
  }

  function endShell(id) { const s = shells.get(id); shells.delete(id); if (s) s.end(); }

  function openWindow() {
    const w = new BrowserWindow({
      width: 900, height: 640, title: 'CodeSec - Remote', backgroundColor: windowColor(), autoHideMenuBar: true,
      icon: path.join(__dirname, 'build', 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'ssh-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    windows.add(w);
    const { id } = w.webContents;
    w.on('closed', () => { windows.delete(w); endShell(id); });
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.loadFile(path.join(__dirname, 'ui', 'ssh.html'));
  }

  function handlers() {
    const progressTo = (e) => (p) => { if (!e.sender.isDestroyed()) e.sender.send('ssh-progress', p); };

    // From the main window
    ipcMain.handle('ssh-window', () => openWindow());
    ipcMain.handle('ssh-link', () => linkState());
    ipcMain.handle('ssh-auto', (_e, on) => { const link = openLink(); if (link) { link.auto = !!on; link.save(); } announce(); });
    ipcMain.handle('ssh-push', async (e, root, rel) => {
      const link = links.get(root);
      if (!link) throw new Error('This project is not linked to a server.');
      const conn = connections.get(link.profileId);
      if (!conn) return { offline: true };
      const parent = windowOf(e);
      let r = await ssh.push(conn, link, rel);
      if (r.conflict && await ask(parent, {
        type: 'warning', buttons: ['Overwrite on server', 'Cancel'],
        message: `${rel} is different on the server`, detail: 'It was not last changed from here. Overwriting replaces the server\'s version with yours. Your version is saved on this computer either way.',
      })) r = await ssh.push(conn, link, rel, { force: true });
      return r;
    });
    ipcMain.handle('ssh-push-all', async (e) => {
      const link = openLink();
      if (!link) throw new Error('This project is not linked to a server.');
      const conn = connections.get(link.profileId);
      if (!conn) return { offline: true };
      const { changed } = ssh.localChanges(link);
      if (!changed.length) return { uploaded: 0, left: 0 };
      const parent = windowOf(e);
      if (!await ask(parent, { type: 'question', buttons: ['Upload', 'Cancel'], message: `Upload ${changed.length} changed file(s) to ${link.profileId}:${link.remoteDir}?`, detail: some(changed) })) return { cancelled: true };
      return pushMany(parent, conn, link, changed);
    });

    // From an SSH window
    ipcMain.handle('ssh-profiles', () => profiles().map((p) => ({ ...p, connected: connections.has(p.id) })));
    ipcMain.handle('ssh-forget', (_e, id) => saveProfiles(profiles().filter((p) => p.id !== id)));
    ipcMain.handle('ssh-pick-key', async (e) => {
      const r = await dialog.showOpenDialog(windowOf(e), { title: 'Choose a private key', defaultPath: path.join(app.getPath('home'), '.ssh'), properties: ['openFile', 'showHiddenFiles'] });
      return r.canceled ? null : r.filePaths[0];
    });
    ipcMain.handle('ssh-connect', async (e, input) => {
      const profile = ssh.normalizeProfile(input);
      const parent = windowOf(e);
      const conn = new ssh.Connection(profile, {
        password: String(input.password || ''), passphrase: String(input.passphrase || ''),
        checkHost: (key) => checkHost(parent.isDestroyed() ? getMain() : parent, profile, key),
      });
      let home;
      try { home = await conn.list('.'); } catch (err) { conn.close(); throw err; }
      const old = connections.get(profile.id);
      if (old) old.close();
      connections.set(profile.id, conn);
      saveProfiles([profile, ...profiles().filter((p) => p.id !== profile.id)]);
      announce();
      return { id: profile.id, ...home };
    });
    ipcMain.handle('ssh-disconnect', (e, id) => { endShell(e.sender.id); const c = connections.get(id); connections.delete(id); if (c) c.close(); announce(); });
    ipcMain.handle('ssh-list', (_e, id, dir) => connection(id).list(String(dir || '.')));

    ipcMain.handle('ssh-open-folder', async (e, id, dir, copy) => {
      const conn = connection(id);
      if (conn.direct) { // edited in place, so there is nothing to copy
        const root = conn.at(dir);
        openTarget(root);
        send('ssh-opened', { rel: null });
        focusMain();
        return { direct: true, root };
      }
      const remoteDir = (await conn.list(dir)).dir;
      const parent = windowOf(e);
      if (!copy) return openInPlace(id, remoteDir, parent, progressTo(e));
      if (conn.container) throw new Error('A container\'s folder is edited in the container.');
      const link = linkFor(id, remoteDir);
      const r = await ssh.pull(conn, link, {
        editing: await editingIn(link), onProgress: progressTo(e),
        confirm: async ({ count, bytes }) => (count <= MANY_FILES && bytes <= MANY_BYTES) || ask(parent, {
          type: 'question', buttons: ['Download', 'Cancel'], message: `Download ${count} files (${mb(bytes)})?`, detail: `${remoteDir} is copied to this computer for editing. A folder further down is quicker to open.`,
        }),
      });
      if (!r) return null;
      showInEditor(link, null);
      return { ...r, root: link.root };
    });
    ipcMain.handle('ssh-open-file', async (_e, id, file) => {
      const conn = connection(id);
      if (conn.direct) { openFile(conn.at(file)); focusMain(); return { direct: true }; }
      const below = (dir) => file.startsWith(dir === '/' ? '/' : `${dir}/`);
      const remote = getRemote();
      const link = openLink();
      if (remote && remote.id === id && below(remote.open.root)) { // a file of the open project
        send('file-opened', { rel: path.posix.relative(remote.open.root, file) });
        focusMain();
        return { inPlace: true };
      }
      if (!link || link.profileId !== id || !below(link.remoteDir)) {
        const name = `${id}:${file}`;
        if (!serverFiles.has(name)) serverFiles.set(name, { id, file, seen: null });
        await readServerFile(name); // so that a problem shows here
        send('file-opened', { rel: name, outside: { server: true } });
        focusMain();
        return { inPlace: true };
      }
      const rel = path.posix.relative(link.remoteDir, file);
      const r = await ssh.pullFile(conn, link, rel, { editing: await editingIn(link) });
      showInEditor(link, rel);
      return r;
    });

    ipcMain.handle('ssh-send-project', async (e, id, dir) => {
      const open = getOpen();
      if (getRemote()) throw new Error('The open project is on a server already. Open a folder of this computer in the main window first.');
      if (!open || open.only) throw new Error('Open a project folder in the main window first.');
      const conn = connection(id);
      const parent = windowOf(e);
      const target = path.posix.join((await conn.list(dir)).dir, path.basename(open.root).replace(/[\\/:]/g, '') || 'project');
      if (conn.direct) return sendToFolder(parent, conn, open.root, target, progressTo(e));
      const old = links.get(open.root);
      const { root } = open;
      const { changed, skipped } = ssh.localChanges(old && old.profileId === id && old.remoteDir === target ? old : { root, files: {} });
      if (!await ask(parent, {
        type: 'question', buttons: ['Send', 'Cancel'],
        message: `Send ${changed.length} file(s) to ${id}:${target}?`,
        detail: `${some(changed)}\n\n${skipped.length ? `Left out (dependency and build folders, very large files):\n${some(skipped, 8)}\n\n` : ''}From then on, saving a file of this project also uploads it there.${old && old.remoteDir !== target ? `\nThis replaces its link to ${old.profileId}:${old.remoteDir}.` : ''}`,
      })) return null;
      const link = links.set(root, id, target);
      await conn.mkdirp(target);
      const r = await pushMany(parent, conn, link, changed, progressTo(e));
      announce();
      return { ...r, target };
    });

    ipcMain.handle('ssh-upload', async (e, id, dir, kind) => {
      const conn = connection(id);
      const parent = windowOf(e);
      const picked = await dialog.showOpenDialog(parent, { title: `Upload to ${dir}`, properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'multiSelections'] });
      if (picked.canceled) return null;
      const there = new Set((await conn.list(dir)).entries.map((x) => x.name));
      const clash = picked.filePaths.map((f) => path.basename(f)).filter((n) => there.has(n));
      if (clash.length && !await ask(parent, { type: 'warning', buttons: ['Overwrite', 'Cancel'], message: 'Already on the server. Overwrite files of the same name?', detail: some(clash) })) return null;
      return ssh.uploadTo(conn, picked.filePaths, dir, progressTo(e));
    });
    ipcMain.handle('ssh-download', async (e, id, dir, name) => {
      const conn = connection(id);
      const picked = await dialog.showOpenDialog(windowOf(e), { title: `Download ${name} into…`, properties: ['openDirectory', 'createDirectory'] });
      if (picked.canceled) return null;
      return ssh.downloadTo(conn, path.posix.join(dir, plainName(name)), picked.filePaths[0], progressTo(e));
    });

    // A terminal on the server, one per window
    ipcMain.handle('ssh-shell', async (e, id, size) => {
      const { sender } = e;
      const old = shells.get(sender.id);
      if (old) return;
      const stream = await connection(id).shell(size);
      if (sender.isDestroyed()) return stream.end();
      shells.set(sender.id, stream);
      const show = (d) => { if (!sender.isDestroyed()) sender.send('ssh-shell-data', d); };
      const text = new TextDecoder();
      stream.on('data', (d) => show(text.decode(d, { stream: true })));
      stream.on('close', () => { if (shells.get(sender.id) === stream) shells.delete(sender.id); show('\r\n[the terminal was closed]\r\n'); if (!sender.isDestroyed()) sender.send('ssh-shell-end'); });
    });
    ipcMain.handle('ssh-shell-write', (e, data) => { const s = shells.get(e.sender.id); if (s) s.write(String(data)); });
    ipcMain.handle('ssh-shell-resize', (e, { cols, rows }) => { const s = shells.get(e.sender.id); if (s) s.setWindow(rows, cols, 0, 0); });

    ipcMain.handle('ssh-setup-server', async (e, id) => {
      return kitOn(id, windowOf(e), progressTo(e), { ask: true });
    });
    ipcMain.handle('ssh-server-ready', async (_e, id) => {
      const conn = connection(id);
      if (conn.direct || !(conn.container ? features.containers : features.server)) return null;
      return serverKit.installed(conn);
    });

    // Containers and WSL
    const needContainers = () => { if (!features.containers) throw new Error('This part was not chosen when CodeSec was installed.'); };
    async function enterContainer({ conn, dir }) {
      const old = connections.get(conn.id);
      const use = conn.same(old) ? old : conn;
      // A folder that is not there (a WORKDIR never made, say) must not keep one out.
      const home = await use.list(dir).catch(() => use.list('.'));
      if (use !== old) { if (old) old.close(); connections.set(use.id, use); }
      announce();
      return { id: use.id, container: true, ...home };
    }
    ipcMain.handle('ct-list', async () => {
      needContainers();
      const open = getOpen();
      return { ...await containers.discover(), folder: open && !open.only && containers.hasConfig(open.root) ? open.root : null };
    });
    ipcMain.handle('ct-connect', async (_e, item) => {
      needContainers();
      return enterContainer(await containers.connect({ kind: String(item.kind), id: String(item.id), name: String(item.name) }));
    });
    ipcMain.handle('ct-up', async (e) => {
      needContainers();
      const open = getOpen();
      if (!open || open.only || !containers.hasConfig(open.root)) throw new Error('Open a folder with a .devcontainer in the main window first.');
      if (!await ask(windowOf(e), {
        type: 'question', buttons: ['Build and start', 'Cancel'], message: 'Start the dev container of this project?',
        detail: `${open.root}\n\nThis runs the Dev Containers tool (@devcontainers/cli, downloaded through npm if needed) with Docker. The project's configuration decides what is built, and its commands can also run on this computer, so only do this for projects you trust.`,
      })) return null;
      return enterContainer(await containers.up(open.root, (line) => { if (!e.sender.isDestroyed()) e.sender.send('ssh-progress', { line: line.slice(0, 300) }); }));
    });

    // Google Drive, through the folder its own program keeps here
    ipcMain.handle('drive-list', () => googleDrives());
    ipcMain.handle('drive-open', async (_e, folder, browse) => {
      if (!googleDrives().some((d) => d.path === folder)) throw new Error('That Google Drive folder is not there any more.');
      if (browse) return browseFolder(folder, `Google Drive ${path.basename(folder)}`);
      openTarget(folder);
      send('ssh-opened', { rel: null });
      focusMain();
      return { opened: folder };
    });

    // Windows shares and Remote Desktop
    ipcMain.handle('net-features', () => ({ ...features, network: features.network && process.platform === 'win32', drives: driveLetters() }));
    ipcMain.handle('net-share', async (_e, input) => {
      if (!features.network) throw new Error('This part was not chosen when CodeSec was installed.');
      const folder = await network.openShare(input);
      if (input.browse) return browseFolder(folder, folder);
      openTarget(folder);
      send('ssh-opened', { rel: null });
      return { opened: folder };
    });
    ipcMain.handle('net-rdp', async (e, input) => {
      if (!features.network) throw new Error('This part was not chosen when CodeSec was installed.');
      const { drive } = input;
      network.rdpFile({ ...input, drive: drive === 'folder' ? '' : drive }); // reports a mistyped field before anything is asked
      if (drive === 'folder') {
        const folder = network.transferFolder(path.join(app.getPath('home'), 'CodeSec-RDP'), input.host);
        const letter = await network.startRdpWithFolder(input, data, folder);
        return { ...await browseFolder(folder, `Remote Desktop ${String(input.host).trim()}`), folder, there: `\\\\tsclient\\${letter[0]}` };
      }
      if (input.drive && !await ask(windowOf(e), {
        type: 'warning', buttons: ['Share the drive', 'Cancel'], message: `Let ${input.host} read and write all of drive ${input.drive}?`,
        detail: `While you are connected, programs on that computer can open, change and delete everything on ${input.drive} that you can. It appears there as \\\\tsclient\\${input.drive[0]}.`,
      })) return false;
      await network.startRdp(input, data);
      return true;
    });
    ipcMain.handle('ssh-mkdir', (_e, id, dir, name) => connection(id).call('mkdir', path.posix.join(dir, plainName(name))));
    ipcMain.handle('ssh-rename', async (_e, id, dir, from, to) => {
      const target = path.posix.join(dir, plainName(to));
      if (await connection(id).stat(target)) throw new Error(`${to} already exists on the server.`);
      return connection(id).call('rename', path.posix.join(dir, plainName(from)), target);
    });
    ipcMain.handle('ssh-delete', async (e, id, dir, entry) => {
      const target = path.posix.join(dir, plainName(entry.name));
      const folder = entry.type === 'dir' && !entry.link;
      if (!await ask(windowOf(e), { type: 'warning', buttons: ['Delete', 'Cancel'], message: `Delete ${target} from the server?`, detail: `This cannot be undone.${folder ? ' Only an empty folder can be deleted.' : ''}` })) return false;
      try { await connection(id).call(folder ? 'rmdir' : 'unlink', target); } catch (err) {
        throw folder ? new Error(`Could not delete ${target}. Is it empty?`) : err;
      }
      return true;
    });
  }

  function driveLetters() {
    if (process.platform !== 'win32') return [];
    return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `${c}:`).filter((d) => { try { return fs.existsSync(`${d}\\`); } catch { return false; } });
  }

  function plainName(name) {
    const n = String(name || '').trim();
    if (!ssh.safeName(n, false)) throw new Error('Enter a name without slashes.');
    return n;
  }

  return {
    handlers, openWindow, announce, readServerFile, writeServerFile,
    isServerFile: (name) => serverFiles.has(name),
    closeWindows: () => { for (const w of windows) w.destroy(); },
    stop: () => { for (const c of connections.values()) c.close(); connections.clear(); },
  };
}

module.exports = { createSsh };
