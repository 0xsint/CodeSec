'use strict';
// Opens a console window of the system's own that runs a command and then stays open,
// for programs that ask questions (gh auth login) or that the user drives themselves.
const cp = require('child_process');
const { which } = require('./lint-tools');

// Linux has no one terminal program. Each entry: its name, and what goes before the command.
const TERMINALS = [
  ['x-terminal-emulator', ['-e']], ['gnome-terminal', ['--']], ['kgx', ['--']], ['ptyxis', ['--']], ['konsole', ['-e']],
  ['xfce4-terminal', ['-x']], ['kitty', []], ['alacritty', ['-e']], ['foot', []], ['wezterm', ['start', '--']], ['xterm', ['-e']],
];

/** The terminal to use and its arguments, or null when none is installed. */
function terminalFor(command, find = which) {
  for (const [name, before] of TERMINALS) {
    const bin = find(name);
    if (bin) return { bin, args: [...before, 'sh', '-c', `${command}\nexec "\${SHELL:-sh}"`] };
  }
  return null;
}

/** `command` is one line for the system's shell: cmd.exe on Windows, sh elsewhere. */
function openConsole({ title, command, cwd }) {
  const options = { cwd: cwd || undefined, detached: true, stdio: 'ignore' };
  let child;
  if (process.platform === 'win32') {
    // One string through shell:true, not a `cmd.exe`+argv-array wrapper: Windows
    // mangles a quoted command (e.g. a path with spaces) once it's embedded
    // inside an outer argv element instead of the shell's own command line, so
    // `start`'s nested `cmd /k <command>` can silently fail to launch at all.
    child = cp.spawn(`start "${title}" cmd.exe /k ${command}`, [], { ...options, shell: true, windowsHide: false });
  } else {
    const t = terminalFor(command);
    if (!t) throw new Error(`No terminal program was found. Run this in a terminal yourself: ${command}`);
    child = cp.spawn(t.bin, t.args, options);
  }
  child.on('error', () => { /* it was there a moment ago */ });
  child.unref();
}

module.exports = { openConsole, terminalFor };
