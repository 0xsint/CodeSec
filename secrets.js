'use strict';
// Which files of a shared project stay with the host (collab.js). Guests see that they are there,
// never what is in them, and cannot write or create them.
const fs = require('fs');
const path = require('path');
const { globToRegExp } = require('./files');

const FOLDERS = /^(?:\.ssh|\.aws|\.azure|\.gcloud|\.gnupg|\.kube|\.docker|\.secrets?|secrets)$/;
const FILES = new RegExp(`^(?:${[
  String.raw`\.env(?:[-_.].+)?|\.envrc|.+\.env`, // .env, .env.local, prod.env
  String.raw`\.npmrc|\.yarnrc\.yml|\.pypirc|[._]netrc|\.pgpass|pgpass\.conf|\.my\.cnf|\.git-credentials|\.htpasswd|\.dockercfg|\.vault-token|\.terraformrc|\.s3cfg|\.boto`,
  String.raw`id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx?|gpg|pgp|ovpn|mobileprovision)`,
  String.raw`.+\.tfstate|.+\.tfvars(?:\.json)?`,
  String.raw`\.?(?:secrets?|credentials?)(?:[-_.][\w-]+)?\.(?:json|ya?ml|toml|ini|xml|txt|cfg|conf|properties|csv)|\.?credentials`,
  String.raw`client_secret.*\.json|.*service[-_]?account.*\.json|.*firebase-adminsdk.*\.json`,
  String.raw`wp-config\.php|local\.settings\.json`,
].join('|')})$`);
// Made to be shared: they show which settings there are, without the values.
const EXAMPLES = /(?:^|[-_.])(?:example|sample|template|dist|defaults?|schema)(?:\.[a-z]+)?$/;
const COPY = /(?:~|\.(?:bak|backup|old|orig|save|copy|tmp|sw[op]|\d+)|[-_ ]copy|\s?\(\d+\))$/; // what editors and people leave behind

/** Whether a file or folder with this name (lower case) is secret. */
function secretName(name) {
  if (FOLDERS.test(name)) return true;
  let bare = name;
  for (let was = ''; was !== bare;) { was = bare; bare = bare.replace(COPY, ''); }
  if (/\.sw[op]$/.test(name)) bare = bare.replace(/^\.(?=\.)/, ''); // Vim's copy of .env is ..env.swp
  return !EXAMPLES.test(bare) && FILES.test(bare);
}

/** getRules(): the user's own globs, one that starts with "!" shares what it names after all. */
function createSecrets(root, getRules = () => []) {
  let from = null;
  let rules = [];
  function own() {
    const now = (getRules() || []).map((r) => String(r).trim().toLowerCase()).filter((r) => r.replace('!', ''));
    if (JSON.stringify(now) !== from) {
      from = JSON.stringify(now);
      rules = now.map((r) => { const share = r[0] === '!'; const glob = r.slice(share ? 1 : 0).replace(/\\/g, '/').replace(/^\.?\/|\/$/g, ''); return { share, whole: glob.includes('/'), re: globToRegExp(glob) }; });
    }
    return rules;
  }

  /** By its path alone, as it is written in the project. */
  function named(rel) {
    const parts = rel.toLowerCase().split('/').filter(Boolean);
    let secret = false;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '.git') return true; // has every earlier version, sometimes a password, and programs Git runs
      const so = parts.slice(0, i + 1).join('/');
      if (secretName(parts[i])) secret = true;
      for (const r of own()) if (r.re.test(r.whole ? so : parts[i])) secret = !r.share;
    }
    return secret;
  }

  /** For a path that a guest sent: also when it is another way to say it, or a link to it. */
  function hides(rel) {
    const asked = String(rel);
    if (process.platform === 'win32' && asked.includes(':')) return true; // ".env::$DATA" is .env
    const full = path.resolve(root, asked);
    const inside = (base, target) => path.relative(base, target).split(path.sep).join('/');
    if (named(inside(path.resolve(root), full))) return true;
    // The part that exists, by its real name: without links, "ENV~1" and dots at the end.
    let there = full;
    const rest = [];
    for (;;) {
      try { there = fs.realpathSync.native(there); break; } catch {
        const up = path.dirname(there);
        if (up === there) return true;
        rest.unshift(path.basename(there).replace(/[. ]+$/, ''));
        there = up;
      }
    }
    const real = inside(fs.realpathSync.native(root), path.join(there, ...rest));
    return real.startsWith('..') || path.isAbsolute(real) || named(real);
  }

  /** The tree as guests get it: secrets are marked, and folders of them stay closed. */
  function mark(node) {
    if (node.path && named(node.path)) return { name: node.name, path: node.path, type: node.type, secret: true, ...(node.type === 'dir' ? { children: [] } : {}) };
    return node.children ? { ...node, children: node.children.map(mark) } : node;
  }
  /** The marked paths in such a tree. */
  const list = (node) => (node.secret ? [node.path + (node.type === 'dir' ? '/' : '')] : (node.children || []).flatMap(list));

  return { named, hides, mark, list };
}

module.exports = { createSecrets };
