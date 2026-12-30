'use strict';
// Makes the programs that people get, in dist/: the one for servers, for every kind of them, and the app.
//   node publish.js kit [rid…]     dist/server-kit/<rid>/codesec and its pages
//   node publish.js app [rid]      dist/<rid>/, the app with all it needs (after kit)
//   node publish.js appimage       dist/CodeSec-CSharp-<version>-x86_64.AppImage (after kit; outside of Linux and on it with Docker)
//   node publish.js setup          dist/CodeSec-Setup-<version>.exe, one file with all of dist/win-x64 in it
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const dist = process.env.CODESEC_DIST || path.join(__dirname, 'dist'); // elsewhere if the CodeSec in dist/win-x64 is running
const home = path.join(__dirname, '..');
const publish = (project, rid, out, ...more) => new Promise((yes, no) => {
  const p = cp.spawn('dotnet', ['publish', path.join(__dirname, project), '-c', 'Release', '-r', rid, '--self-contained', '-p:DebugType=none', '-o', out, ...more], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  p.stdout.on('data', (d) => { said += d; });
  p.on('close', (code) => (code ? no(new Error(`${project} for ${rid} failed:\n${said}`)) : yes()));
});

async function kit(rids) {
  for (const rid of rids.length ? rids : ['linux-x64', 'linux-arm64', 'linux-musl-x64', 'linux-musl-arm64']) {
    fs.rmSync(path.join(dist, 'server-kit', rid), { recursive: true, force: true });
    await publish('CodeSec.Cli', rid, path.join(dist, 'server-kit', rid), '-p:PublishSingleFile=true', '-p:EnableCompressionInSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true');
    console.log(`dist/server-kit/${rid}`);
  }
  const ui = path.join(dist, 'server-kit', 'ui');
  fs.mkdirSync(ui, { recursive: true });
  for (const f of ['guest.html', 'live-ot.js', 'invite.png']) fs.copyFileSync(path.join(home, 'ui', f), path.join(ui, f));
}

/** The app's folder: the program, and beside it what it reads. */
async function app([rid = 'win-x64'], own = []) {
  const windows = rid.startsWith('win');
  const out = path.join(dist, rid);
  fs.rmSync(out, { recursive: true, force: true });
  await publish('CodeSec.App', rid, out, '-p:PublishSingleFile=true');
  // In a folder of its own: for Windows, codesec.exe and CodeSec.exe are the same name. The installer puts it on PATH.
  if (windows) await publish('CodeSec.Cli', rid, path.join(out, 'bin'), '-p:PublishSingleFile=true', '-p:EnableCompressionInSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true');
  const kits = fs.readdirSync(path.join(dist, 'server-kit')).filter((n) => n.startsWith('linux-'));
  if (kits.length < 4) throw new Error('First: node publish.js kit');
  const claude = `node_modules/@anthropic-ai/claude-agent-sdk-${windows ? 'win32' : 'linux'}-${rid.split('-').pop()}`;
  const typescript = `node_modules/@typescript/typescript-${windows ? 'win32' : 'linux'}-${rid.split('-').pop()}`;
  const optional = [claude, typescript];
  const all = ['ui', 'preload.js', 'ssh-preload.js', 'vscode-ui-dist', 'vscode-server', 'server/mythos', 'node_modules/@xterm', 'node_modules/vscode-textmate', 'node_modules/vscode-oniguruma', 'node_modules/monaco-editor/min', 'node_modules/monaco-editor/LICENSE', 'node_modules/pyright', ...optional];
  const parts = all.filter((p) => !own.includes(p) && !(own.length && optional.includes(p))); // `own` come from elsewhere
  const skip = /__pycache__|test_parity\.py$|node_modules[\\/]@xterm.*\.map$/;
  for (const p of parts) {
    const from = path.join(home, p);
    if (!fs.existsSync(from)) { if (optional.includes(p)) { console.log(`without ${p}`); continue; } throw new Error(`${p} is missing. Run npm install and npm start once.`); }
    fs.cpSync(from, path.join(out, p), { recursive: true, filter: (f) => !skip.test(f) });
  }
  if (!own.length && !fs.existsSync(path.join(out, 'vscode-server', windows ? 'node.exe' : 'node'))) throw new Error(`vscode-server is not the one for ${rid}.`);
  fs.cpSync(path.join(dist, 'server-kit'), path.join(out, 'server-kit'), { recursive: true });
  fs.mkdirSync(path.join(out, 'build'), { recursive: true });
  fs.copyFileSync(path.join(home, 'build/icon.png'), path.join(out, 'build/icon.png')); // the page shows this one
  if (windows) fs.copyFileSync(path.join(__dirname, 'CodeSec.App/icon.ico'), path.join(out, 'build/icon.ico'));
  console.log(`dist/${rid}`);
}

const versionNow = () => /<Version>([^<]+)/.exec(fs.readFileSync(path.join(__dirname, 'Directory.Build.props'), 'utf8'))[1];

/** A file from the internet, kept once it is here, and only used if it is the one that was meant. */
async function fetched(url, file, algorithm, encoding, sum) {
  const right = (bytes) => crypto.createHash(algorithm).update(bytes).digest(encoding) === sum;
  if (fs.existsSync(file) && right(fs.readFileSync(file))) return;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (!right(bytes)) throw new Error(`${url} is not the file that was expected.`);
  fs.writeFileSync(file, bytes);
}

const RUNTIME = ['https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64', '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d'];
/** The app for Linux in one file. What only exists for Linux is downloaded, and Docker packs it, as Windows cannot keep its rights and links. */
async function appimage() {
  const parts = path.join(dist, 'linux-parts');
  fs.mkdirSync(parts, { recursive: true });
  const locked = JSON.parse(fs.readFileSync(path.join(home, 'package-lock.json'), 'utf8')).packages;
  const npm = ['@anthropic-ai/claude-agent-sdk-linux-x64', '@typescript/typescript-linux-x64'];
  const server = /VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(home, 'scripts/vscode.js'), 'utf8'))[1];
  await Promise.all([
    app(['linux-x64'], ['vscode-server']),
    fetched(RUNTIME[0], path.join(parts, 'runtime'), 'sha256', 'hex', RUNTIME[1]),
    require('../vscode-remote').archive({ version: server, platform: 'linux-x64', cache: parts, tell() {} }),
    ...npm.map((name) => { const { resolved, integrity } = locked[`node_modules/${name}`]; return fetched(resolved, path.join(parts, `${path.basename(name)}.tgz`), 'sha512', 'base64', integrity.replace('sha512-', '')); }),
  ]);
  const name = `CodeSec-CSharp-${versionNow()}-x86_64.AppImage`;
  const r = cp.spawnSync('docker', ['run', '--rm', '-v', `${dist}:/dist`, '-v', `${path.join(__dirname, 'linux')}:/linux:ro`, 'alpine:3', 'sh', '-ec', `
    apk add -q squashfs-tools
    d=/tmp/AppDir; to=$d/usr/lib/codesec; mkdir -p $to $to/vscode-server
    cp -r /dist/linux-x64/. $to/
    tar -xzf /dist/linux-parts/vscodium-reh-linux-x64-${server}.tar.gz -C $to/vscode-server --strip-components=1
    ${npm.map((n) => `mkdir -p $to/node_modules/${n}; tar -xzf /dist/linux-parts/${path.basename(n)}.tgz -C $to/node_modules/${n} --strip-components=1`).join('\n    ')}
    cp /linux/AppRun /linux/codesec-cs.desktop $d/; cp $to/build/icon.png $d/codesec-cs.png; ln -s codesec-cs.png $d/.DirIcon
    sed -i "s/^Name=.*/Name=CodeSec ${versionNow()}/" $d/codesec-cs.desktop
    # Files from Windows carry no rights of their own
    find $d -type d -exec chmod 755 {} +
    find $d -type f ! -perm -u+x -exec chmod 644 {} +
    chmod 755 $d/AppRun $to/CodeSec $to/server-kit/linux-*/codesec $to/vscode-server/node
    find $to/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64 $to/node_modules/@typescript/typescript-linux-x64 -type f | while read -r f; do [ "$(head -c 4 "$f" | od -An -tx1 | tr -d ' ')" != 7f454c46 ] || chmod 755 "$f"; done
    mksquashfs $d /tmp/fs -comp zstd -Xcompression-level 12 -root-owned -noappend -quiet -no-progress
    cat /dist/linux-parts/runtime /tmp/fs > /dist/${name}.part
    chmod 755 /dist/${name}.part
    mv /dist/${name}.part /dist/${name}`], { stdio: 'inherit' });
  if (r.error || r.status) throw new Error('Packing the AppImage failed. Is Docker running?');
  console.log(`dist/${name}  ${(fs.statSync(path.join(dist, name)).size / 2 ** 20).toFixed(0)} MB`);
}

/** The entry in the first right-click menu of Windows 11. The names are those of CodeSec.Setup/ExplorerMenu.cs. */
function menu(out) { require('../scripts/explorer').build({ out, name: 'CodeSec.ExplorerMenu.Cs', publisher: 'CN=CodeSec Explorer Menu CS', id: 'C2A4F7E6-91D3-4B0A-8E5C-3F6B70D9A1C4', title: `Open with CodeSec ${versionNow()}`, version: versionNow() }); }

async function setup() {
  const version = versionNow();
  menu(path.join(dist, 'win-x64', 'explorer'));
  const made = path.join(__dirname, 'CodeSec.Setup', 'obj', 'made'); // without the app in it, so not where people look
  await publish('CodeSec.Setup', 'win-x64', made, '-p:PublishSingleFile=true', '-p:EnableCompressionInSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true');
  const out = path.join(dist, `CodeSec-Setup-${version}.exe`);
  const r = cp.spawnSync(path.join(made, 'CodeSec-Setup.exe'), ['--pack', path.join(dist, 'win-x64'), out], { stdio: 'inherit', env: { ...process.env, __COMPAT_LAYER: 'RunAsInvoker' } }); // packing needs no administrator
  if (r.error || r.status) throw new Error('Packing failed.');
  console.log(`${out}  ${(fs.statSync(out).size / 2 ** 20).toFixed(0)} MB`);
}

module.exports = { publish, menu, dist, home };
if (require.main === module) {
  const [what, ...rest] = process.argv.slice(2);
  ({ kit, app, appimage, setup }[what] || (async () => { throw new Error('node publish.js kit | app | appimage | setup'); }))(rest).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
