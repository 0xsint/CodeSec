'use strict';
// Builds dist/CodeSec-<version>-x86_64.AppImage. It has to happen on Linux, where node-pty
// is compiled and npm fetches the Linux Claude Code program. Elsewhere this uses Docker.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const app = path.join(__dirname, '..');
const run = (cmd, args, options) => { const r = cp.spawnSync(cmd, args, { stdio: 'inherit', ...options }); if (r.error) throw r.error; if (r.status) process.exit(r.status); };

if (process.platform === 'linux') {
  for (const args of [['scripts/sync.js'], ['scripts/vscode.js'], ['scripts/icon.js'], ['node_modules/electron-builder/cli.js', '--linux', 'AppImage']]) run(process.execPath, args, { cwd: app });
} else {
  // scripts/sync.js takes the engine from ../src and ../training where they are, and else uses the one in here.
  const sources = ['codesec', 'src', 'training/Modelfile'].filter((name) => fs.existsSync(path.join(app, '..', name)));
  // An old Debian, so that node-pty also loads on systems with an older C library.
  // The sources are copied: the node_modules here are for this system. The volume keeps downloads.
  run('docker', ['run', '--rm', '-v', `${path.join(app, '..')}:/src:ro`, '-v', `${path.join(app, 'dist')}:/out`, '-v', 'codesec-linux-build:/work',
    '-e', 'npm_config_cache=/work/cache/npm', '-e', 'ELECTRON_CACHE=/work/cache/electron', '-e', 'electron_config_cache=/work/cache/electron', '-e', 'ELECTRON_BUILDER_CACHE=/work/cache/builder', '-e', 'CODESEC_DOWNLOADS=/work/cache/vscode',
    'node:22-bullseye', 'bash', '-o', 'pipefail', '-ec', `
      mkdir -p /work/p/codesec && cd /work/p
      find codesec -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
      rm -rf src training
      tar -C /src --exclude=codesec/.git --exclude=codesec/node_modules --exclude=codesec/dist --exclude=codesec/csharp --exclude=codesec/vscode-server --exclude=codesec/vscode-ui/node_modules --exclude='*.gguf' -cf - ${sources.join(' ')} | tar -xf -
      cd codesec
      if ! cmp -s package-lock.json node_modules/.built-from; then npm ci --no-audit --no-fund; cp package-lock.json node_modules/.built-from; fi
      node scripts/linux.js
      cp dist/*.AppImage /out/`]);
}
