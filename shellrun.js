'use strict';
// Runs an arbitrary shell command in a project folder - used by the Chat
// assistant's agentic actions and by the MCP server's run_command tool, both
// of which execute real commands on the user's machine. Kept free of Electron
// so it is plain and testable; the caller is responsible for authorization
// (confirmation dialogs, settings gates, tokens) before ever calling run().
const cp = require('child_process');
const fs = require('fs');

const SHELLS = {
  powershell: (command) => ({ bin: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] }),
  cmd: (command) => ({ bin: 'cmd.exe', args: ['/d', '/s', '/c', command] }),
  bash: (command) => ({ bin: 'bash', args: ['-lc', command] }),
};

const unix = process.platform !== 'win32';
/** The settings may name a Windows shell; elsewhere commands go to bash, or to sh where there is none. */
const unixShell = () => ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find((f) => fs.existsSync(f)) || '/bin/sh';
const live = new Set(); // what is running now

/** Remembers a child so stopAll() can end it. Outside Windows it leads a process group, and kill() ends all of that. */
function track(child) {
  live.add(child);
  child.on('close', () => live.delete(child));
  child.on('error', () => live.delete(child));
  if (unix) child.kill = (signal = 'SIGTERM') => { try { return process.kill(-child.pid, signal); } catch { return false; } };
  return child;
}
function stopAll() { for (const child of live) { try { child.kill(); } catch { /* it had ended */ } } }

// A hidden Windows shell gets no Ctrl+C. This ends what shares its console instead: the
// programs it runs and theirs, but not apps with a window of their own that it opened.
const END_OTHERS = (shell) => `
Add-Type -Namespace CodeSec -Name Con -MemberDefinition '
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] list, uint size);'
[void][CodeSec.Con]::FreeConsole()
if (-not [CodeSec.Con]::AttachConsole(${shell})) { exit 1 }
$list = New-Object 'uint32[]' 1024
$n = [CodeSec.Con]::GetConsoleProcessList($list, 1024)
foreach ($p in $list) { if ($p -and $p -ne ${shell} -and $p -ne $PID) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } }`;

/**
 * A shell that reads its commands from stdin, for the integrated terminal. interrupt() is
 * Ctrl+C: it ends the running command and leaves the shell. end() ends both.
 */
function interactive(cwd) {
  if (!unix) {
    const shell = cp.spawn('cmd.exe', ['/q', '/k'], { cwd: cwd || undefined, windowsHide: true });
    const helper = (bin, args) => new Promise((resolve) => { cp.spawn(bin, args, { windowsHide: true, stdio: 'ignore' }).on('error', resolve).on('exit', resolve); });
    shell.interrupt = () => helper('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(END_OTHERS(shell.pid), 'utf16le').toString('base64')]);
    shell.end = () => helper('taskkill', ['/pid', String(shell.pid), '/T', '/F']);
    return shell;
  }
  const bin = unixShell();
  const bash = bin.endsWith('bash');
  // The prompt shows the whole folder, which complete.js reads back from it.
  const env = { ...process.env, TERM: 'dumb', PS1: '$PWD$ ', PROMPT_COMMAND: "PS1='$PWD$ '" };
  const child = track(cp.spawn(bin, bash ? ['--noediting', '-i'] : ['-i'], { cwd: cwd || undefined, env, detached: true }));
  const { kill } = child;
  child.kill = () => kill('SIGHUP'); // an interactive shell ignores SIGTERM
  child.interrupt = async () => { kill('SIGINT'); }; // to the whole group; the shell itself stays
  child.end = async () => { child.kill(); };
  return child;
}

/** Ends these interactive() shells with all they run, before it returns: also right when the app exits. */
function endAll(shells) {
  if (!shells.length) return;
  if (unix) for (const s of shells) s.kill();
  else cp.spawnSync('taskkill', ['/T', '/F', ...shells.flatMap((s) => ['/pid', String(s.pid)])], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
}

/** Runs `command` through `shellName` (default powershell) in `cwd`, streaming output lines via onLine(line, stream). Returns the child (for cancellation) with a `.done` promise resolving { code, stdout, stderr }. */
function run(shellName, command, cwd, onLine) {
  const build = SHELLS[shellName] || SHELLS.powershell;
  const { bin, args } = unix ? { bin: unixShell(), args: ['-lc', command] } : build(command);
  const child = track(cp.spawn(bin, args, { cwd, windowsHide: true, detached: unix }));
  let stdout = '';
  let stderr = '';
  const pipe = (streamName) => (d) => {
    const text = d.toString();
    (streamName === 'stdout' ? (stdout += text) : (stderr += text));
    text.split(/\r?\n/).forEach((l, i, arr) => { if (l || i < arr.length - 1) onLine && onLine(l, streamName); });
  };
  child.stdout.on('data', pipe('stdout'));
  child.stderr.on('data', pipe('stderr'));
  child.done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: null, stdout, stderr: stderr + String(e.message || e) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return child;
}

/** run(), without streaming: resolves once the command has finished. */
function runCaptured(shellName, command, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = run(shellName, command, cwd);
    const timer = timeoutMs > 0 ? setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs) : null;
    child.done.then((result) => { if (timer) clearTimeout(timer); resolve(result); });
  });
}

module.exports = { run, runCaptured, interactive, endAll, stopAll, SHELL_NAMES: Object.keys(SHELLS) };
