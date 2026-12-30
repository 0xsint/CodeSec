'use strict';
// Persisted CodeSec settings: one JSON file in the user's profile, read/written
// through here only, so every caller (main process and the scan worker) agrees
// on the defaults. Mirrors the codeprotection.* settings the VS Code extension
// exposes, minus editor-only ones (scanOnType, enable).
const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');

const DEFAULTS = {
  appearance: 'dark', // or 'light', or 'system' for what the computer uses
  noAi: true, // turns off everything that uses AI, whatever the settings below say; off until the user wants it
  minimumSeverity: 'low',
  tasks: [], // the user's own, for the terminals: { project, name, command }
  disabledRules: [],
  exclude: ['**/node_modules/**', '**/vendor/**', '**/dist/**', '**/build/**', '**/out/**', '**/.git/**', '**/.venv/**', '**/venv/**', '**/*.min.js'],
  ai: {
    enable: false, provider: 'ollama', endpoint: 'http://localhost:11434', model: 'codeprotection:latest',
    allowRemoteEndpoint: false, timeoutSeconds: 90, maxTokens: 0,
    ghostModel: '', // for suggestions while typing; '' = an installed model that is made to fill in code, or else `model`
  },
  fuzz: {
    enableRun: false, delivery: 'stdin', command: '', url: 'http://localhost:8000/?input={}',
    maxCases: 60, timeoutMs: 5000, okExitCodes: [0],
  },
  cve: { enableOnline: false, endpoint: 'https://api.osv.dev' },
  integrations: {
    baseUrl: '', pentagiPath: '', pentagiCommand: 'docker compose up -d',
    hexstrikePath: '', hexstrikeCommand: '',
  },
  // approve: everyone who opens a share's link waits until the user lets them in.
  // secrets: more files whose contents guests never get, as globs; one with ! in front is shared after all (secrets.js).
  // name: what hosts see when the user joins their share in CodeSec (joined.js).
  // port: where a share listens on this computer, 0 = any free one. domain: the user's own, for a Cloudflare Tunnel.
  collab: { ngrokCommand: 'ngrok', ghCommand: 'gh', cloudflaredCommand: 'cloudflared', domain: '', port: 0, approve: true, secrets: [], name: '' },
  agent: { enableActions: false, shell: 'powershell' },
  web: { enable: false }, // Chat may search the web and read public pages; off until the user agrees
  // Vix (vix.js). show: on the right side. web: she may search the web and read public pages, once the user agreed. guests: they may talk to her through a Cloud share. size: 'normal', 'light' for little memory, or 'auto'. model: another one in Ollama, '' = her own; only the C# version has a choice
  vix: { show: true, guests: true, size: 'auto', web: false, model: '' },
  vixcode: { clientId: '' }, // CodeSec's app ID on vixcode.demoness.site (vixcode.js); '' = the built-in one
  // Discord (discord.js). enable: show CodeSec on the user's profile. names: with file and project names. invite: people can join a Cloud share from there, joinBy: with a 'button' on the profile, a game 'invite' in a chat, or 'both'
  // The texts are the user's; {file}, {project} and {people} are filled in (activityFor). appId: '' = CodeSec's own
  discord: {
    enable: false, names: false, invite: false, joinBy: 'both', appId: '',
    editing: 'Editing {file}', noFile: 'Editing code', project: 'In {project}', sharing: 'Coding together', button: 'Join in browser',
  },
  mcp: { enable: false, port: 8765, token: '' },
  claude: { enable: false, model: '' }, // sends code to Anthropic, so off until the user agrees; '' = the SDK's default model
  // Problems tab: built-in lint, and syntax checks by compilers found on this machine (these never run project code)
  lint: { enable: true, compilers: true },
  // languageServers: completion, imports and hover from language servers (lsp.js). ghostText: the on-device model
  // suggests what comes next while typing; only while AI is on
  editor: { languageServers: true, ghostText: true },
  extensions: { theme: '' }, // the editor theme, from an imported VS Code extension; '' = CodeSec's own
  build: { command: '' }, // '' = auto-detect (npm run build, go build, cargo build, make, ...)
  test: { command: '' },  // '' = auto-detect (npm test, go test, cargo test, pytest, ...)
};

function merge(base, over) {
  if (!over || typeof over !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const k of Object.keys(base)) {
    if (over[k] === undefined) continue;
    out[k] = typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]) ? merge(base[k], over[k]) : over[k];
  }
  return out;
}

const isGroup = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** `theirs`, with what was changed between `base` and `mine`. */
function applyChanges(base, mine, theirs) {
  const out = { ...theirs };
  for (const k of Object.keys(mine)) {
    if (isGroup(mine[k]) && isGroup(base[k]) && isGroup(theirs[k])) out[k] = applyChanges(base[k], mine[k], theirs[k]);
    else if (JSON.stringify(mine[k]) !== JSON.stringify(base[k])) out[k] = mine[k];
  }
  return out;
}

/** Several CodeSec windows may use the same file, so write() only changes what this one changed. */
function makeStore(dir) {
  const file = path.join(dir, 'codesec-settings.json');
  let known = null; // what this window last read or wrote, as JSON
  /** Null if there is no file, or it cannot be read. */
  function load() {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Saved before this setting existed, when AI was on: do not take it away from them.
      return merge({ ...DEFAULTS, noAi: false }, saved);
    } catch { return null; }
  }
  function read() {
    const settings = load() || JSON.parse(JSON.stringify(DEFAULTS));
    known = JSON.stringify(settings);
    return settings;
  }
  function write(next) {
    let merged = merge(DEFAULTS, next);
    const theirs = known && load();
    if (theirs) merged = applyChanges(JSON.parse(known), merged, theirs);
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(file, JSON.stringify(merged, null, 1));
    known = JSON.stringify(merged);
    return merged;
  }
  /** Calls onChange(settings) when another window changed them. */
  function watch(onChange, interval = 1000) {
    const look = () => {
      const now = load();
      if (!now || JSON.stringify(now) === known) return;
      known = JSON.stringify(now);
      onChange(now);
    };
    fs.watchFile(file, { interval, persistent: false }, look);
    return () => fs.unwatchFile(file, look);
  }
  return { read, write, watch, file };
}

module.exports = { DEFAULTS, merge, makeStore };
