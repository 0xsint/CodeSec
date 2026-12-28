'use strict';
// Which files of a project the user keeps out of uploads to VixCode. One list of rules for each
// project, a rule on each line, and the last one that fits a file decides:
//   *.log        every file or folder with such a name     docs/old   a path from the project's folder
//   /notes.txt   only the one in the project's folder       !keep.log  not left out after all
const fs = require('fs');
const path = require('path');
const { globToRegExp } = require('./files');

const clean = (rules) => [...new Set((Array.isArray(rules) ? rules : String(rules || '').split('\n')).map((r) => String(r).trim().replace(/\\/g, '/')).filter((r) => r.replace(/[!/]/g, '')))];

/** Whether a path of the project is left out by the rules. */
function matcher(rules) {
  const list = clean(rules).map((r) => {
    const keep = r[0] === '!';
    const glob = (keep ? r.slice(1) : r).replace(/^\.\//, '/').replace(/\/+$/, '');
    const whole = glob.includes('/');
    return { keep, whole, re: globToRegExp(glob.replace(/^\/+/, '').toLowerCase()) };
  });
  return (rel) => {
    const parts = rel.toLowerCase().split('/');
    const paths = parts.map((_, i) => parts.slice(0, i + 1).join('/')); // a rule for a folder is one for all that is in it
    let out = false;
    for (const { keep, whole, re } of list) if ((whole ? paths : parts).some((p) => re.test(p))) out = !keep;
    return out;
  };
}

/** Whether a rule may leave out `rel` or something in it. Rules for one path elsewhere cannot. */
const couldFit = (rules, rel) => rules.some((r) => !r.startsWith('!') && (/[*?]/.test(r) || !r.startsWith('/') || matcher([r])(rel)));

/** The rules after the user has ticked (`on`) or unticked a file or folder. */
function toggled(rules, rel, on) {
  const name = `/${rel}`.toLowerCase();
  // What was said about it and what is in it before no longer counts.
  const rest = clean(rules).filter((r) => { const p = r.replace(/^!/, '').replace(/\/+$/, '').toLowerCase(); return p !== name && !p.startsWith(`${name}/`); });
  if (on) return rest.some((r) => !r.startsWith('!')) && couldFit(rest, rel) ? [...rest, `!/${rel}`] : rest;
  return [...rest, `/${rel}`];
}

/** The rules of all projects, in one file. If it cannot be read that is an error: files must not be uploaded because of it. */
function createRules(file) {
  const all = () => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    try { const data = JSON.parse(text); if (data && typeof data === 'object' && !Array.isArray(data)) return data; } catch { /* below */ }
    throw new Error(`The list of files to leave out of uploads is damaged, so nothing is uploaded. Repair or delete ${file}`);
  };
  const key = (root) => { const p = path.resolve(root); return process.platform === 'win32' ? p.toLowerCase() : p; };
  return {
    get: (root) => { const data = all(); return Object.hasOwn(data, key(root)) ? clean(data[key(root)]) : []; },
    set(root, rules) {
      const data = Object.entries(all()).filter(([k]) => k !== key(root));
      const list = clean(rules);
      if (list.length) data.push([key(root), list]);
      fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(Object.fromEntries(data), null, 1));
      fs.renameSync(`${file}.${process.pid}.tmp`, file);
      return list;
    },
  };
}

module.exports = { matcher, toggled, createRules };
