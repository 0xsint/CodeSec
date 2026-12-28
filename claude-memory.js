'use strict';
// Remembers, for each project, its conversations with Claude: the one in the panel and the
// one in the Claude Code terminal. Opening another project puts them aside, opening the first
// one again brings them back, and /forget deletes them. Claude Code keeps the conversations
// themselves (~/.claude/projects, on the computer it runs on); this keeps their ids and what
// the panel showed, in CodeSec's own data and never in the project.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { replaceFile } = require('./files');

const MAX_ENTRIES = 200;
const MAX_TEXT = 20000;
const isId = (id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || '');
const newId = () => crypto.randomUUID();

/** `project`: its folder, or for one on a server the label that names both. */
function createMemory(dir) {
  const fileOf = (project) => path.join(dir, `${crypto.createHash('sha256').update(process.platform === 'win32' && /^([a-z]:|\\\\)/i.test(project) ? project.toLowerCase() : project).digest('hex').slice(0, 24)}.json`);
  function get(project) {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(fileOf(project), 'utf8')) || {}; } catch { /* nothing yet */ }
    return { panel: isId(saved.panel) ? saved.panel : null, terminal: isId(saved.terminal) ? saved.terminal : null, log: Array.isArray(saved.log) ? saved.log : [] };
  }
  function update(project, change) {
    const next = { ...get(project), ...change };
    const file = fileOf(project);
    if (!next.panel && !next.terminal && !next.log.length) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(file, JSON.stringify({ project, ...next }));
  }
  return {
    get, update,
    /** Adds what the panel showed: { type: 'you' | 'text' | 'tool', text }. */
    add: (project, { type, text }) => update(project, { log: [...get(project).log, { type, text: String(text).slice(0, MAX_TEXT) }].slice(-MAX_ENTRIES) }),
  };
}

/* ---------------- Claude Code's own copy, on this computer ---------------- */
const home = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
function filesOf(id, base) {
  if (!isId(id)) return [];
  const projects = path.join(base, 'projects');
  let folders = [];
  try { folders = fs.readdirSync(projects); } catch { /* never used here */ }
  return folders.map((f) => path.join(projects, f, `${id}.jsonl`)).filter((f) => fs.existsSync(f));
}
const localSessions = {
  exists: async (id, base = home()) => filesOf(id, base).length > 0,
  async forget(id, base = home()) {
    for (const file of filesOf(id, base)) {
      fs.rmSync(file, { force: true });
      fs.rmSync(file.replace(/\.jsonl$/, ''), { recursive: true, force: true }); // its subagents and long outputs
    }
  },
};

/** The same on a server; `sh(script)` runs it there and resolves { code }. */
const remoteSessions = (sh) => {
  const each = (id, what) => sh(`for f in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/${id}.jsonl; do [ -f "$f" ] && ${what}; done`);
  return {
    exists: async (id) => isId(id) && (await each(id, 'exit 7')).code === 7,
    forget: async (id) => { if (isId(id)) await each(id, 'rm -rf -- "$f" "${f%.jsonl}"'); },
  };
};

/**
 * Notices "/forget" typed into the Claude Code terminal, which has no such command. The
 * returned function takes what was typed and says whether Enter was just pressed on it.
 */
function forgetTyped() {
  let line = ''; // null: edited in a way not followed here
  return (data) => {
    if (data.startsWith('\x1b')) {
      if (/^\x1b(\[|O)([\d;]*[ABCDHF~]|200~)/.test(data)) line = null; // moved around or pasted; other codes come from the terminal itself
      return false;
    }
    for (const c of data) {
      if (c === '\r') { const hit = line !== null && line.trim() === '/forget'; line = ''; if (hit) return true; }
      else if (c === '\x03' || c === '\x15') line = '';
      else if (c === '\x7f') line = line && line.slice(0, -1);
      else if (c < ' ') line = null;
      else if (line !== null) line += c;
    }
    return false;
  };
}

module.exports = { createMemory, localSessions, remoteSessions, forgetTyped, newId };
