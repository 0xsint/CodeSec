'use strict';
// Visual Studio's C++ compiler. It is not on the PATH: a script of Visual Studio sets it up for one window, so that
// script is asked once what it sets, and the compiler then runs with that.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

let found; // a promise of { cl, env }, or of null

function output(bin, args, options = {}) {
  return new Promise((resolve) => {
    cp.execFile(bin, args, { windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 4e6, ...options }, (err, out) => resolve(err ? '' : out));
  });
}
async function look() {
  if (process.platform !== 'win32') return null;
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) return null;
  const vs = (await output(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8'])).trim().split(/\r?\n/)[0];
  const script = vs && path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  if (!script || !fs.existsSync(script)) return null;
  const text = await output(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"chcp 65001 >nul & call "${script}" >nul 2>&1 && set"`], { windowsVerbatimArguments: true });
  const env = {};
  for (const line of text.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1); }
  const paths = Object.entries(env).find(([k]) => /^path$/i.test(k));
  const cl = paths && paths[1].split(';').map((dir) => path.join(dir, 'cl.exe')).find((f) => fs.existsSync(f));
  if (!cl) return null;
  env.VSLANG = '1033'; // messages in English
  return { cl, env };
}
/** { cl, env } of the newest Visual Studio with C++, or null. It is looked for once. */
const find = () => { found = found || look(); return found; };

/** What every call gets: exceptions as the standard has them, UTF-8, and C++20. */
const FLAGS = ['/nologo', '/EHsc', '/utf-8', '/permissive-'];
const standard = (file) => (/\.c$/i.test(file) ? ['/std:c17'] : ['/std:c++20']);

const SOURCE = /\.(?:c|cc|cpp|cxx|c\+\+|ino)$/i;
/**
 * How to make a program from a C or C++ file: { bin, args(exe), env }, with gcc or clang if they are installed, else with
 * Visual Studio. null without any of them.
 */
async function compiler(file, which, vs = find) {
  for (const name of /\.c$/i.test(file) ? ['gcc', 'clang'] : ['g++', 'clang++']) {
    const bin = which(name);
    if (bin) return { bin, args: (exe) => [...(/\.c$/i.test(file) ? [] : ['-std=c++20']), file, '-o', exe, ...(process.platform === 'win32' ? [] : ['-lm', '-pthread'])] };
  }
  const got = await vs();
  return got && { bin: got.cl, env: got.env, args: (exe) => [...FLAGS, ...standard(file), file, `/Fe:${exe}`, `/Fo:${path.dirname(exe)}${path.sep}`] };
}

module.exports = { find, compiler, SOURCE, FLAGS, standard };
