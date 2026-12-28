'use strict';
const api = window.sshApi;
const $ = (id) => document.getElementById(id);
const plain = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const join = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

let id = null;   // the connected server
let dir = '/';   // the folder shown
let busy = false;
let direct = false; // a folder of this computer (Windows share, Google Drive, transfer folder), not a server
let container = false; // a container or WSL

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, onclick, title) {
  const b = el('button', '', text);
  b.type = 'button';
  b.onclick = onclick;
  if (title) b.title = title;
  return b;
}
function say(text, isError = false) { $('message').textContent = text; $('message').classList.toggle('error', isError); }

/** Runs one action at a time. `fn` returns the text to show when it is done. */
async function run(doing, fn) {
  if (busy) return;
  busy = true;
  document.body.classList.add('busy');
  say(doing);
  try { say(await fn() || ''); } catch (err) { say(plain(err), true); } finally { busy = false; document.body.classList.remove('busy'); }
}
api.onProgress(({ done, total, line }) => { if (busy) say(line || `${done} of ${total} files…`); });

/* ---------------- signing in ---------------- */
function showAuth() {
  document.querySelectorAll('[data-auth]').forEach((l) => { l.hidden = l.dataset.auth !== $('auth').value; });
}
$('auth').onchange = showAuth;
$('pick-key').onclick = async () => { const p = await api.pickKey(); if (p) $('key-path').value = p; };

async function showSaved() {
  const rows = (await api.profiles()).map((p) => {
    const row = el('div', 'row');
    row.append(button(p.id, () => {
      if (p.connected) return run('opening…', async () => { enter({ id: p.id, ...await api.list(p.id, '.') }); await showServerTools(); });
      $('host').value = p.host; $('port').value = p.port; $('user').value = p.user;
      $('auth').value = p.auth; $('key-path').value = p.keyPath || '';
      $('password').value = $('passphrase').value = '';
      showAuth();
      if (p.auth === 'agent') $('connect-form').requestSubmit();
      else $(p.auth === 'key' ? 'passphrase' : 'password').focus();
    }), el('span', 'tokens', p.connected ? 'connected' : ''), button('forget', async () => { await api.forget(p.id); showSaved(); }));
    return row;
  });
  $('saved').replaceChildren(...rows);
}

$('connect-form').onsubmit = (e) => {
  e.preventDefault();
  run('connecting…', async () => {
    const r = await api.connect({
      host: $('host').value, port: Number($('port').value) || 22, user: $('user').value, auth: $('auth').value,
      password: $('password').value, keyPath: $('key-path').value, passphrase: $('passphrase').value,
    });
    $('password').value = $('passphrase').value = '';
    enter(r);
    await showServerTools();
  });
};
/** Shows what was just connected to. */
function enter(r) {
  id = r.id;
  direct = !!r.direct;
  container = !!r.container;
  for (const b of ['terminal', 'setup-server', 'server-tools']) $(b).hidden = direct;
  $('disconnect').textContent = direct ? 'close' : 'disconnect';
  const inPlace = direct || (container ? features.containers : features.server);
  $('open-folder').hidden = !inPlace;
  $('open-folder').title = direct ? 'Edit this folder where it is, in the main window' : 'Edit this folder where it is. Scans, runs, builds, the terminal and Git work there too.';
  $('open-copy').hidden = direct || container;
  $('shell').hidden = true;
  render(r);
}
$('disconnect').onclick = () => run('', async () => {
  await api.disconnect(id);
  id = null;
  $('shell').hidden = true;
  $('browser').hidden = true;
  $('signin').hidden = false;
  document.title = 'CodeSec - Remote';
  await showSaved();
  showKind(kind);
});

/* ---------------- browsing ---------------- */
async function show(where) { render(await api.list(id, where)); }

const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function render(listing) {
  dir = listing.dir;
  closeName();
  $('signin').hidden = true;
  $('browser').hidden = false;
  $('path').value = dir;
  $('up').disabled = dir === '/';
  document.title = direct ? `${id} ${dir}` : `${id}:${dir}`;
  const rows = listing.entries.map((entry) => {
    const isDir = entry.type === 'dir';
    const row = el('div', 'row');
    const open = button(`${isDir ? '📁 ' : ''}${entry.name}${entry.link ? ' ↗' : ''}`, () => (isDir
      ? run('opening…', () => show(join(dir, entry.name)))
      : run('opening…', async () => {
        const r = await api.openFile(id, join(dir, entry.name));
        return r.direct || r.inPlace ? `${entry.name} is open in the main window. Saving it changes it here.` : r.conflict ? `${entry.name}: opened your copy on this computer; the server's version is different.` : `${entry.name} is open in the main window. Saving it uploads it.`;
      })), isDir ? 'Open' : 'Edit in the main window');
    open.className = 'name';
    open.disabled = !isDir && entry.type !== 'file';
    row.append(open, el('span', 'tokens', isDir ? '' : size(entry.size)), el('span', 'tokens', new Date(entry.mtime * 1000).toLocaleString()),
      button('download', () => run('downloading…', async () => {
        const r = await api.download(id, dir, entry.name);
        return r ? `${r.files} file(s) downloaded to ${r.target}.${r.skipped.length ? ` Left out: ${r.skipped.slice(0, 5).join(', ')}` : ''}` : 'cancelled.';
      })),
      button('rename', () => askName('rename to', entry.name, (name) => api.rename(id, dir, entry.name, name))),
      button('delete', () => run('', async () => { if (await api.remove(id, dir, { name: entry.name, type: entry.type, link: !!entry.link })) { await show(dir); return `${entry.name} deleted.`; } })));
    return row;
  });
  $('files').replaceChildren(...(rows.length ? rows : [el('p', 'empty', 'This folder is empty.')]));
  $('files').scrollTop = 0;
}

$('up').onclick = () => run('opening…', () => show(join(dir, '..')));
$('refresh').onclick = () => run('refreshing…', () => show(dir));
$('path-form').onsubmit = (e) => { e.preventDefault(); run('opening…', () => show($('path').value.trim() || '/')); };

const openFolder = (copy) => run(copy ? 'reading the folder…' : 'opening…', async () => {
  const r = await api.openFolder(id, dir, copy);
  if (!r) return 'cancelled.';
  if (r.inPlace) { await showServerTools(); return `${r.root} is open in the main window, and stays where it is: saving, scanning, running and Git all happen there.`; }
  if (r.direct) return `${r.root} is open in the main window. Saving changes the files there.`;
  const notes = [`${r.downloaded} file(s) downloaded to ${r.root}.`];
  if (r.conflicts.length) notes.push(`Kept your version of ${r.conflicts.length} file(s) that also changed on the server: ${r.conflicts.slice(0, 5).join(', ')}${r.conflicts.length > 5 ? '…' : ''}`);
  if (r.skipped.length) notes.push(`Not downloaded: ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? ` and ${r.skipped.length - 5} more` : ''}`);
  return notes.join('\n');
});
$('open-folder').onclick = () => openFolder(false);
$('open-copy').onclick = () => openFolder(true);
$('send-project').onclick = () => run('checking the project…', async () => {
  const r = await api.sendProject(id, dir);
  if (!r) return 'cancelled.';
  await show(dir);
  return `${r.uploaded} file(s) sent to ${r.target}.${r.left ? ` ${r.left} left as they are on the server.` : ''}`;
});
const upload = (kind) => run('uploading…', async () => {
  const r = await api.upload(id, dir, kind);
  if (!r) return 'cancelled.';
  await show(dir);
  return `${r.files} file(s) uploaded.${r.skipped.length ? ` Left out (links): ${r.skipped.slice(0, 5).join(', ')}` : ''}`;
});
$('upload').onclick = () => upload('files');
$('upload-folder').onclick = () => upload('folder');

/* ---------------- terminal, and CodeSec on the server ---------------- */
setTimeout(() => api.theme().then(setUiTheme)); // the one the main window uses
api.onTheme(setUiTheme);
let term = null;
let fit = null;
async function openShell() {
  $('shell').hidden = false;
  if (!term) {
    term = new Terminal({ fontSize: 13, fontFamily: 'Cascadia Code, Consolas, monospace' });
    themeTerminal(term);
    copySelection(term);
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('shell'));
    term.onData((d) => api.shellWrite(d));
    term.onResize((s) => api.shellResize({ cols: s.cols, rows: s.rows }));
    new ResizeObserver(() => { if (!$('shell').hidden) fit.fit(); }).observe($('shell'));
  }
  fit.fit();
  await api.shell(id, { cols: term.cols, rows: term.rows });
  term.focus();
}
api.onShellData((d) => { if (term) term.write(d); });
api.onShellEnd(() => { $('shell').hidden = true; });
$('terminal').onclick = () => { if ($('shell').hidden) run('', openShell); else $('shell').hidden = true; };

let serverBin = null; // the codesec command on the server, once it is set up
async function showServerTools() {
  const there = await api.serverReady(id);
  serverBin = there && there.bin;
  $('setup-server').hidden = !(container ? features.containers : features.server) || !!(there && there.current);
  $('setup-server').textContent = there ? 'update CodeSec here' : 'set up CodeSec here';
  $('server-tools').hidden = !serverBin;
}
$('setup-server').onclick = () => run('setting up…', async () => {
  const r = await api.setupServer(id);
  if (!r) return 'cancelled.';
  await showServerTools();
  return `CodeSec is ready on the server, with your settings. In its terminal it is ${r.bin}`;
});
const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
$('server-tools').onclick = (e) => {
  const what = e.target.dataset.run;
  // Typed into the terminal, so its output and Ctrl+C work as usual there.
  if (what) run('', async () => { await openShell(); await api.shellWrite(`${quote(serverBin)} ${what} ${quote(dir)}\r`); });
};

/* ---------------- containers, WSL and Google Drive ---------------- */
const KINDS = { docker: 'Docker', podman: 'Podman', wsl: 'WSL' };
const showContainers = () => run('looking for containers…', async () => {
  const { items, notes, folder } = await api.containers();
  $('ct-up').hidden = !folder;
  $('ct-up').title = folder || '';
  $('ct-list').replaceChildren(...items.map((item) => {
    const row = el('div', 'row');
    const open = button(item.name, () => run(item.running ? 'opening…' : 'starting the container…', async () => { enter(await api.enterContainer(item)); await showServerTools(); }), item.folder || item.image);
    open.className = 'name';
    row.append(open, el('span', 'tokens', item.folder ? 'dev container' : item.image), el('span', 'tokens', KINDS[item.kind]), el('span', 'tokens', item.running ? '' : 'stopped'));
    return row;
  }), ...(items.length ? [] : [el('p', 'empty', 'No containers or WSL distributions were found.')]));
  return notes.join('\n');
});
$('ct-refresh').onclick = showContainers;
$('ct-up').onclick = () => run('building the dev container…', async () => {
  const r = await api.startDevContainer();
  if (!r) return 'cancelled.';
  enter(r);
  await showServerTools();
});
const showDrives = () => run('looking for Google Drive…', async () => {
  const list = await api.drives();
  $('drive-list').replaceChildren(...list.map((d) => {
    const row = el('div', 'row');
    const name = button(d.name, () => run('opening…', async () => { enter(await api.openDrive(d.path, true)); }), d.path);
    name.className = 'name';
    row.append(name, el('span', 'tokens', d.path), button('open all of it in editor', () => run('opening…', async () => `${(await api.openDrive(d.path, false)).opened} is open in the main window.`)));
    return row;
  }), ...(list.length ? [] : [el('p', 'empty', 'Google Drive was not found. Install Google Drive for desktop (google.com/drive/download), sign in there, then refresh.')]));
});
$('drive-refresh').onclick = showDrives;

/* ---------------- Windows shares and Remote Desktop ---------------- */
let features = { ssh: true, server: true, network: true, containers: true, drives: [] };
let kind = 'ssh'; // the tab shown
function showKind(next) {
  kind = next;
  document.querySelectorAll('#kinds button').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
  document.querySelectorAll('#signin > [data-kind]').forEach((x) => { x.hidden = x.dataset.kind !== kind; });
  say('');
  if (kind === 'ct') showContainers();
  if (kind === 'drive') showDrives();
}
$('kinds').onclick = (e) => { if (e.target.dataset.kind) showKind(e.target.dataset.kind); };
$('smb-form').onsubmit = (e) => {
  e.preventDefault();
  const browse = e.submitter === $('smb-browse');
  run('opening the share…', async () => {
    const r = await api.openShare({ share: $('smb-share').value, user: $('smb-user').value.trim(), password: $('smb-password').value, browse });
    $('smb-password').value = '';
    if (r.opened) return `${r.opened} is open in the main window.`;
    enter(r);
  });
};
$('rdp-form').onsubmit = (e) => {
  e.preventDefault();
  run('starting Remote Desktop…', async () => {
    const r = await api.startRdp({ host: $('rdp-host').value, port: Number($('rdp-port').value), user: $('rdp-user').value, drive: $('rdp-drive').value });
    if (!r) return 'cancelled.';
    if (r === true) return 'Remote Desktop was started.';
    enter(r);
    return `Remote Desktop was started. This folder is ${r.there} on the server while you are connected: upload here to send files, and copy files into it there to read them here (then refresh). On this computer it is ${r.folder}`;
  });
};
$('rdp-files').onclick = () => {
  const host = $('rdp-host').value.trim();
  showKind('smb');
  $('smb-share').value = host ? `\\\\${host}\\C$` : '';
  $('smb-user').value = $('rdp-user').value;
  $('smb-share').focus();
};

/* A name is asked for inline: Electron has no window.prompt(). */
let onName = null;
function askName(label, value, fn) {
  if (busy) return;
  onName = fn;
  $('name-label').textContent = label;
  $('name').value = value;
  $('name-form').hidden = false;
  $('name').focus();
  $('name').select();
}
function closeName() { $('name-form').hidden = true; onName = null; }
$('name-cancel').onclick = closeName;
$('name').onkeydown = (e) => { if (e.key === 'Escape') closeName(); };
$('name-form').onsubmit = (e) => {
  e.preventDefault();
  const fn = onName;
  const name = $('name').value.trim();
  if (fn && name) run('', async () => { await fn(name); await show(dir); });
};
$('new-folder').onclick = () => askName('new folder', '', (name) => api.mkdir(id, dir, name));

showAuth();
showSaved();
(async () => {
  features = await api.features();
  for (const b of document.querySelectorAll('#kinds button')) b.hidden = !{ ssh: features.ssh, ct: features.containers, drive: true, smb: features.network, rdp: features.network }[b.dataset.kind];
  for (const d of features.drives) { const o = el('option', '', d); o.value = d; $('rdp-drive').append(o); }
  showKind(features.ssh ? 'ssh' : features.containers ? 'ct' : 'drive');
})();
