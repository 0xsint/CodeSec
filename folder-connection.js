'use strict';
// A folder Windows can reach by itself (a network share, or the transfer folder of a
// Remote Desktop session), offered the way ssh.js offers a server, so that the same
// window browses it and the same code copies files to and from it.
const fs = require('fs');
const path = require('path');
const { safeName } = require('./ssh');

const fsp = fs.promises;
const attrs = (st) => ({ mode: st.mode, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
const kindOf = (e) => (e.isDirectory() ? 0o040000 : e.isSymbolicLink() ? 0o120000 : e.isFile() ? 0o100000 : 0);

class FolderConnection {
  constructor(base, id = base) { this.base = base; this.id = id; this.direct = true; this.sftp = true; }

  /** The Windows path of `p`, a path like "/src/a.js" below the folder. */
  at(p) {
    const parts = path.posix.resolve('/', String(p)).split('/').filter(Boolean);
    for (const part of parts) if (!safeName(part)) throw new Error(`"${part}" is not a possible name.`);
    return path.join(this.base, ...parts);
  }

  async call(name, ...args) {
    try { return await this[`do_${name}`](...args); } catch (err) {
      const p = args.find((a) => typeof a === 'string' && a.startsWith('/')) || '';
      const e = new Error(err.code === 'ENOENT' ? `Not found: ${p}`
        : err.code === 'EACCES' || err.code === 'EPERM' ? `Windows was refused access: ${p}`
          : err.code === 'EBUSY' ? `In use by another program: ${p}` : err.message);
      e.code = err.code;
      throw e;
    }
  }
  async do_readdir(p) {
    const dir = this.at(p);
    return Promise.all((await fsp.readdir(dir, { withFileTypes: true })).map(async (e) => {
      // Files in use, such as pagefile.sys, are listed but tell nothing about themselves.
      const st = await fsp.lstat(path.join(dir, e.name)).catch(() => null);
      return { filename: e.name, attrs: st ? attrs(st) : { mode: kindOf(e), size: 0, mtime: 0 } };
    }));
  }
  do_mkdir(p) { return fsp.mkdir(this.at(p)); }
  do_rename(from, to) { return fsp.rename(this.at(from), this.at(to)); }
  do_unlink(p) { return fsp.unlink(this.at(p)); }
  do_rmdir(p) { return fsp.rmdir(this.at(p)); }
  do_fastGet(p, local) { return fsp.copyFile(this.at(p), local); }
  do_fastPut(local, p) { return fsp.copyFile(local, this.at(p)); }

  async stat(p) {
    try {
      const st = await fsp.stat(this.at(p));
      return { type: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs / 1000) };
    } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  }
  async mkdirp(p) { await fsp.mkdir(this.at(p), { recursive: true }); }

  async list(dir) {
    const full = path.posix.resolve('/', String(dir || '.'));
    const entries = await Promise.all((await this.call('readdir', full)).map(async ({ filename: name, attrs: a }) => {
      const kind = a.mode & 0o170000;
      if (kind !== 0o120000) return { name, type: kind === 0o040000 ? 'dir' : kind === 0o100000 ? 'file' : 'other', size: a.size, mtime: a.mtime };
      const to = await this.stat(path.posix.join(full, name)).catch(() => null);
      return { name, ...(to || { type: 'other', size: 0, mtime: a.mtime }), link: true };
    }));
    entries.sort((a, b) => (b.type === 'dir') - (a.type === 'dir') || a.name.localeCompare(b.name));
    return { dir: full, entries };
  }
  close() { /* Windows keeps the share itself */ }
}

module.exports = { FolderConnection };
