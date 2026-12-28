'use strict';
// Git operations for the open project: status, stage/commit, pull/push/fetch/sync,
// branches, merge, and cloning (including "open from a GitHub URL"). Everything
// shells out to the user's own `git` - same binary, same credential helper (Git
// Credential Manager's browser/GUI prompt on Windows) a normal terminal would use,
// so no separate GitHub auth flow is implemented here. Kept free of Electron so it
// is plain and testable; the caller supplies `cwd`/`onLine` and owns the process
// table for cancellation.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { openConsole } = require('./console-window');

function isRepo(root) {
  try { return fs.existsSync(path.join(root, '.git')); } catch { return false; }
}

function mergeInProgress(root) {
  return fs.existsSync(path.join(root, '.git', 'MERGE_HEAD'));
}

/** Runs `bin <args>` in `cwd`, streaming output lines via onLine(line, stream). Returns the child (for cancellation) with a `.done` promise resolving { code, stdout, stderr }. */
function run(args, cwd, onLine, bin = 'git') {
  const child = cp.spawn(bin, args, { cwd, windowsHide: true });
  let stdout = '';
  let stderr = '';
  const pipe = (streamName) => (d) => {
    const text = d.toString();
    (streamName === 'stdout' ? (stdout += text) : (stderr += text));
    String(text).split(/\r?\n/).forEach((l, i, arr) => { if (l || i < arr.length - 1) onLine && onLine(l, streamName); });
  };
  child.stdout.on('data', pipe('stdout'));
  child.stderr.on('data', pipe('stderr'));
  child.done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: null, stdout, stderr: stderr + String(e.message || e) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return child;
}

/** `bin <args>` without streaming - for the small, parsed-output commands. */
function runCaptured(args, cwd, bin = 'git') {
  return new Promise((resolve, reject) => {
    cp.execFile(bin, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code !== 1) return reject(new Error(stderr || err.message)); // exit 1 is a normal "no match" for some commands
      resolve({ stdout, stderr, code: err ? err.code : 0 });
    });
  });
}

function isGitAvailable() {
  return runCaptured(['--version']).then(() => true).catch(() => false);
}

/**
 * Finds the `gh` (GitHub CLI) binary even when it was installed after this
 * process started — PATH is a snapshot from launch time, so installing `gh`
 * doesn't help a long-running CodeSec until it's relaunched. Checked only
 * when `cmd` is the plain default; anything else is assumed deliberate
 * (a custom Settings path) and used as-is.
 */
function resolveGh(cmd) {
  if (cmd && cmd !== 'gh') return cmd;
  const candidates = ['C:\\Program Files\\GitHub CLI\\gh.exe', 'C:\\Program Files (x86)\\GitHub CLI\\gh.exe'];
  const links = path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'gh.exe');
  candidates.push(links);
  for (const c of candidates) { if (fs.existsSync(c)) return c; }
  return 'gh';
}

function ghAvailable(cmd) {
  return runCaptured(['--version'], process.cwd(), resolveGh(cmd)).then(() => true).catch(() => false);
}

/** Who (if anyone) `gh` is signed in as, per host. `gh auth status` writes its report to stderr. */
async function ghAuthStatus(cmd) {
  const { stdout, stderr } = await runCaptured(['auth', 'status'], process.cwd(), resolveGh(cmd)).catch((e) => ({ stdout: '', stderr: e.message }));
  const text = stdout + stderr;
  const loggedIn = /Logged in to/.test(text);
  const m = /Logged in to ([^\s]+) account ([^\s]+)/.exec(text);
  return { loggedIn, host: m ? m[1] : null, user: m ? m[2] : null, raw: text.trim() };
}

/** Opens a visible terminal running `gh auth login`, since it's an interactive wizard (browser device-code flow). */
function ghLoginLaunch(cmd) {
  const bin = resolveGh(cmd);
  openConsole({ title: 'gh auth login', command: `"${bin}" auth login` });
}

/**
 * Creates a new GitHub repository for `root` under the signed-in account and
 * adds it as the `origin` remote (does not push — call push() separately so
 * failures are easy to tell apart: "couldn't create the repo" vs "created it,
 * but nothing to push yet").
 */
function ghPublish(root, { name, visibility, description }, onLine, cmd) {
  const args = ['repo', 'create', name, `--${visibility}`, '--source=.', '--remote=origin'];
  if (description) args.push('--description', description);
  return run(args, root, onLine, resolveGh(cmd)).done;
}

/**
 * Parses `git status --porcelain=v2 --branch` into:
 * { branch, upstream, ahead, behind, staged: [{path,status}], unstaged: [...], untracked: [path], conflicted: [path] }
 */
function parseStatus(stdout) {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const out = { branch: null, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [] };
  for (const line of lines) {
    if (line.startsWith('# branch.head ')) out.branch = line.slice(14);
    else if (line.startsWith('# branch.upstream ')) out.upstream = line.slice(19);
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); }
    } else if (line[0] === '1' || line[0] === '2') {
      // "1 XY sub mH mI mW hH hI path"  or  "2 XY sub mH mI mW hH hI score path\torigPath"
      const fields = line.split(' ');
      const xy = fields[1];
      const pathField = (line[0] === '1' ? fields.slice(8) : fields.slice(9)).join(' ');
      const p = pathField.split('\t')[0];
      if (xy[0] !== '.') out.staged.push({ path: p, status: xy[0] });
      if (xy[1] !== '.') out.unstaged.push({ path: p, status: xy[1] });
    } else if (line[0] === 'u') {
      // "u XY sub m1 m2 m3 mW h1 h2 h3 path"
      const p = line.split(' ').slice(10).join(' ');
      out.conflicted.push(p);
    } else if (line[0] === '?') {
      out.untracked.push(line.slice(2));
    }
  }
  return out;
}

async function status(root) {
  const { stdout } = await runCaptured(['status', '--porcelain=v2', '--branch'], root);
  return parseStatus(stdout);
}

async function branches(root) {
  const { stdout } = await runCaptured(['for-each-ref', 'refs/heads', '--format=%(refname:short)|%(HEAD)'], root);
  const all = stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [name, head] = l.split('|'); return { name, current: head === '*' }; });
  return all;
}

function init(root, onLine) { return run(['init'], root, onLine).done; }
function stage(root, paths, onLine) { return run(['add', '--', ...paths], root, onLine).done; }
// `reset` (not `restore --staged`) because restore needs a HEAD to restore from
// and fails on a brand-new repo with no commits yet; reset unstages either way.
function unstage(root, paths, onLine) { return run(['reset', '--', ...paths], root, onLine).done; }
function discard(root, paths, onLine) { return run(['checkout', '--', ...paths], root, onLine).done; }
function commit(root, message, onLine) { return run(['commit', '-m', message], root, onLine).done; }
function concludeMerge(root, onLine) { return run(['commit', '--no-edit'], root, onLine).done; }

/** These return the child itself (not just .done), so the caller can cancel a slow network op. */
function pull(root, onLine) { return run(['pull'], root, onLine); }
/**
 * Pushes the current branch. A brand-new repo (just `git init`ed, or just
 * `gh repo create`d - that only adds the remote, it never pushes) has no
 * upstream tracking branch yet, so a bare `git push` fails outright with
 * "no upstream branch" and nothing goes to the remote. Retrying once with
 * --set-upstream, instead of making the user do that by hand, is what "Sync
 * Changes"-style buttons in other editors already do silently.
 * `onChild`, if given, is told about each child process actually spawned
 * (the first attempt, and the retry if there is one) so the caller can wire
 * up cancellation against whichever one is currently running.
 */
function push(root, onLine, onChild) {
  const first = run(['push'], root, onLine);
  if (onChild) onChild(first);
  const done = first.done.then((r) => {
    if (r.code !== 0 && /has no upstream branch/i.test(r.stderr)) {
      const retry = run(['push', '--set-upstream', 'origin', 'HEAD'], root, onLine);
      if (onChild) onChild(retry);
      return retry.done;
    }
    return r;
  });
  first.done = done;
  return first;
}
function fetch(root, onLine) { return run(['fetch'], root, onLine); }
/** Pull then push, like a VS Code "Sync Changes". `onChild` is told about each step's process so the caller can offer to cancel it. */
async function sync(root, onLine, onChild) {
  const p = pull(root, onLine);
  if (onChild) onChild(p);
  const r = await p.done;
  if (r.code !== 0) return r;
  return push(root, onLine, onChild).done;
}
function checkout(root, branch, onLine) { return run(['checkout', branch], root, onLine).done; }
function newBranch(root, name, onLine) { return run(['checkout', '-b', name], root, onLine).done; }
function merge(root, branch, onLine) { return run(['merge', branch], root, onLine).done; }
function clone(url, dest, onLine) { return run(['clone', url, dest], process.cwd(), onLine); }

/**
 * Recognises a raw git URL, an owner/repo shorthand, or a github.com page URL
 * (repo root, or a /tree/<branch>[/...] / /blob/<branch>/... path) and returns
 * { url, branch } - url is a clonable https URL, branch is null unless the
 * input named one.
 */
function normalizeGithubUrl(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('Enter a GitHub or git URL.');
  if (/^git@[\w.-]+:.+\.git$/.test(s) || /^[\w+.-]+:\/\/.+\.git$/.test(s)) return { url: s, branch: null };
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return { url: `https://github.com/${s}.git`, branch: null };
  let u;
  try { u = new URL(s); } catch { throw new Error(`"${s}" is not a recognizable GitHub or git URL.`); }
  if (!/(^|\.)github\.com$/.test(u.hostname)) {
    // Any other https URL is passed through as-is: could be GitLab, a self-hosted
    // Gitea/Bitbucket instance, or already a plain .git URL on some other host.
    return { url: s.replace(/\/$/, ''), branch: null };
  }
  const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length < 2) throw new Error('That GitHub URL does not name a repository.');
  const [owner, repoRaw] = parts;
  const repo = repoRaw.replace(/\.git$/, '');
  let branch = null;
  if (parts[2] === 'tree' || parts[2] === 'blob') branch = parts[3] || null;
  return { url: `https://github.com/${owner}/${repo}.git`, branch };
}

/* ---------------- what stays off GitHub: .gitignore ---------------- */

/** A .gitignore line matching exactly `rel` (and, for a folder, everything in it). */
function ignoreLine(rel, isDir) {
  return `/${rel.replace(/[\\*?[\]]/g, '\\$&').replace(/ +$/, (s) => '\\ '.repeat(s.length))}${isDir ? '/' : ''}`;
}
function cleanRel(root, rel) {
  const p = path.posix.normalize(String(rel || '').trim().replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '');
  if (!p || p === '.' || p.startsWith('..') || /[\r\n]/.test(p) || path.isAbsolute(p)) throw new Error('Enter a file or folder of this project.');
  let isDir = false;
  try { isDir = fs.lstatSync(path.join(root, p)).isDirectory(); } catch { throw new Error(`${p} is not in this project.`); }
  return { p, isDir };
}
function readIgnore(root) {
  try { return fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
}
function addIgnoreLine(root, line) {
  const text = readIgnore(root);
  if (text.split(/\r?\n/).includes(line)) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(path.join(root, '.gitignore'), `${text}${text && !text.endsWith('\n') ? eol : ''}${line}${eol}`);
}
/** The rule that ignores `p`, as { source, line, pattern }, or null when it is not ignored. */
async function ignoredBy(root, p) {
  // --no-index: the rules alone decide, whether or not git tracks the file already.
  const { stdout } = await runCaptured(['check-ignore', '-v', '--no-index', '--', p], root);
  const m = /^(.*?):(\d+):(.*)\t/.exec(stdout);
  return m && !m[3].startsWith('!') ? { source: m[1], line: Number(m[2]), pattern: m[3] } : null;
}

/** Keeps a file or folder out of commits from now on. It stays on disk, and in commits made before. Resolves { wasTracked }. */
async function exclude(root, rel) {
  const { p, isDir } = cleanRel(root, rel);
  const off = `!${ignoreLine(p, isDir)}`;
  const text = readIgnore(root);
  if (text.split(/\r?\n/).includes(off)) fs.writeFileSync(path.join(root, '.gitignore'), text.split(/(?<=\n)/).filter((l) => l.replace(/\r?\n$/, '') !== off).join(''));
  if (!await ignoredBy(root, p)) addIgnoreLine(root, ignoreLine(p, isDir));
  const { stdout } = await runCaptured(['--literal-pathspecs', 'ls-files', '-z', '--', p], root);
  if (!stdout) return { wasTracked: false };
  await runCaptured(['--literal-pathspecs', 'rm', '-r', '--cached', '--quiet', '-f', '--', p], root);
  return { wasTracked: true };
}

/** Lets a file or folder into commits again. */
async function include(root, rel) {
  const { p, isDir } = cleanRel(root, rel);
  const own = ignoreLine(p, isDir);
  const text = readIgnore(root);
  if (text.split(/\r?\n/).includes(own)) fs.writeFileSync(path.join(root, '.gitignore'), text.split(/(?<=\n)/).filter((l) => l.replace(/\r?\n$/, '') !== own).join(''));
  if (await ignoredBy(root, p)) addIgnoreLine(root, `!${own}`); // a wider rule such as *.log still matches
  const rule = await ignoredBy(root, p);
  if (rule) throw new Error(`${p} is still excluded by "${rule.pattern}" (${rule.source}, line ${rule.line}). Git cannot include something inside an excluded folder; include that folder or change the rule.`);
}

/** Files and folders the rules keep out, folders as a whole ("logs/"). */
async function excluded(root) {
  const { stdout } = await runCaptured(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], root);
  return stdout.split('\0').filter(Boolean);
}

module.exports = {
  exclude, include, excluded, ignoredBy,
  isRepo, mergeInProgress, isGitAvailable, status, branches,
  init, stage, unstage, discard, commit, concludeMerge,
  pull, push, fetch, sync, checkout, newBranch, merge, clone,
  normalizeGithubUrl, run,
  ghAvailable, ghAuthStatus, ghLoginLaunch, ghPublish,
};
