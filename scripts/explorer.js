'use strict';
// Builds explorer-dist/, the entry in the first right-click menu of Windows 11 (see explorer/menu.cpp).
// Needs Visual Studio with C++ and a Windows SDK. Without them the installer is made without it, and
// "Open with CodeSec" stays under "Show more options".
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = path.join(__dirname, '..');
const from = path.join(app, 'explorer');
const run = (exe, args, options) => { const r = cp.spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, ...options }); if (r.error) throw r.error; if (r.status) throw new Error(`${path.basename(exe)}: ${(r.stdout + r.stderr).trim().slice(-1500)}`); return r.stdout; };

function tools() {
  const pf = process.env['ProgramFiles(x86)'];
  const vs = run(path.join(pf, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'), ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath']).trim();
  if (!vs) throw new Error('Visual Studio has no C++ tools');
  const kits = path.join(pf, 'Windows Kits', '10', 'bin');
  const kit = fs.readdirSync(kits).filter((v) => fs.existsSync(path.join(kits, v, 'x64', 'makeappx.exe'))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop();
  if (!kit) throw new Error('there is no Windows SDK');
  return { vcvars: path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'), kit: path.join(kits, kit, 'x64') };
}

// The one of the C# version (csharp/publish.js) has names of its own, so that both can be there at once.
const FIRST = { out: path.join(app, 'explorer-dist'), name: 'CodeSec.ExplorerMenu', publisher: 'CN=CodeSec Explorer Menu', id: '5E0C7D1A-3B52-4C8E-9F41-7AC61D28E5B3', title: 'Open with CodeSec' };
const swap = (text, from, to) => { if (!text.includes(from)) throw new Error(`explorer/ has no ${from}`); return text.replaceAll(from, to); };
/** The class id as menu.cpp writes it. */
const inC = (id) => { const h = id.toLowerCase().split('-'); return `{0x${h[0]}, 0x${h[1]}, 0x${h[2]}, {${(h[3] + h[4]).match(/../g).map((b) => `0x${b}`).join(', ')}}}`; };

function build({ out, name, publisher, id, title, version = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version } = FIRST) {
  fs.rmSync(out, { recursive: true, force: true });
  if (process.platform !== 'win32') return;
  let found;
  try { found = tools(); } catch (err) { console.warn(`Explorer menu: left out, ${err.message}.`); return; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-explorer-'));
  try {
    const source = path.join(work, 'menu.cpp');
    fs.writeFileSync(source, swap(swap(fs.readFileSync(path.join(from, 'menu.cpp'), 'utf8'), inC(FIRST.id), inC(id)), `L"${FIRST.title}"`, `L"${title}"`));
    const bat = path.join(work, 'build.bat');
    fs.writeFileSync(bat, `@call "${found.vcvars}" >nul\r\n@cl /nologo /utf-8 /std:c++17 /O1 /W4 /EHsc /MT /LD /DUNICODE "${source}" /Fe:codesec-menu.dll /link /DEF:menu.def /DYNAMICBASE /NXCOMPAT /guard:cf shlwapi.lib shell32.lib ole32.lib user32.lib\r\n`);
    fs.writeFileSync(path.join(work, 'menu.def'), 'EXPORTS\r\n DllGetClassObject PRIVATE\r\n DllCanUnloadNow PRIVATE\r\n');
    run('cmd.exe', ['/d', '/c', bat], { cwd: work });

    const pack = path.join(work, 'pack');
    fs.mkdirSync(pack);
    fs.writeFileSync(path.join(pack, 'AppxManifest.xml'), [['Version="0.0.0.0"', `Version="${version}.0"`], [`"${FIRST.name}"`, `"${name}"`], [`"${FIRST.publisher}"`, `"${publisher}"`], [FIRST.id, id]].reduce((t, [a, b]) => swap(t, a, b), fs.readFileSync(path.join(from, 'AppxManifest.xml'), 'utf8')));
    fs.copyFileSync(path.join(app, 'build', 'icon.png'), path.join(pack, 'icon.png'));
    // /nv: it would miss CodeSec.exe, which is not in the package but beside it.
    const msix = path.join(work, 'menu.msix');
    run(path.join(found.kit, 'makeappx.exe'), ['pack', '/nv', '/o', '/d', pack, '/p', msix]);

    // Windows only registers a signed package. The key is made for this one build and thrown away, so
    // that trusting its certificate, which the installer asks for, can never cover anything else.
    const password = crypto.randomBytes(24).toString('hex');
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'
$rsa = [Security.Cryptography.RSACng]::new(3072)
$req = [Security.Cryptography.X509Certificates.CertificateRequest]::new('${publisher}', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
$use = [Security.Cryptography.OidCollection]::new(); [void]$use.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
$req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($use, $true))
$req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature', $true))
$req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
$cert = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddYears(10))
[IO.File]::WriteAllBytes("$env:WORK\\key.pfx", $cert.Export('Pfx', $env:KEY))
[IO.File]::WriteAllBytes("$env:WORK\\menu.cer", $cert.Export('Cert'))`], { env: { ...process.env, PSModulePath: '', WORK: work, KEY: password } });
    run(path.join(found.kit, 'signtool.exe'), ['sign', '/fd', 'SHA256', '/f', path.join(work, 'key.pfx'), '/p', password, msix]);

    fs.mkdirSync(out);
    for (const name of ['codesec-menu.dll', 'menu.msix', 'menu.cer']) fs.copyFileSync(path.join(work, name), path.join(out, name));
    console.log('Explorer menu: OK.');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

module.exports = { build };
if (require.main === module) build();
