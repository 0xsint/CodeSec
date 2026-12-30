const fs = require('fs');
const path = require('node:path');
const os = require('os');
const { EventEmitter } = require('events');
const { promisify } = require('util');
const cp = require('child_process');

class Bus extends EventEmitter {
  constructor() { super(); this.log = []; this.on('x', (v) => this.log.push(v)); }
  send(v) { return this.emit('x', v); }
}

module.exports = async (say) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-'));
  const file = path.join(dir, 'a.txt');
  try {
    fs.writeFileSync(file, 'one\ntwo\nthree');
    say(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.length), fs.existsSync(file), path.basename(file), path.extname(file));
    say(fs.readdirSync(dir).filter((f) => f.endsWith('.txt')).map((f) => f.toUpperCase()), fs.statSync(file).isFile(), fs.statSync(file).size);
    say(await fs.promises.readFile(file, 'utf8').then((t) => t.length), (await promisify(fs.stat)(file)).size);
    say(await new Promise((ok) => fs.readFile(path.join(dir, 'none'), (err, data) => ok([err.code, data === undefined, err instanceof Error]))));
    try { fs.readFileSync(path.join(dir, 'none')); } catch (e) { say(e.code, e.syscall, e instanceof Error); }
    const buf = Buffer.from('héllo');
    say(buf.length, buf[1], buf.toString('hex'), Buffer.concat([buf, Buffer.from([33])]).toString(), Buffer.isBuffer(buf), [...buf.subarray(0, 2)]);
    const bus = new Bus();
    bus.once('y', function (a, b) { this.log.push(a + b); });
    say(bus.send(1), bus.emit('y', 2, 3), bus.emit('y', 1, 1), bus.log, bus instanceof EventEmitter, bus instanceof Bus, bus.listenerCount('x'));
    say(cp.execFileSync(process.execPath, ['-e', 'console.log(1+1)'], { encoding: 'utf8' }).trim(), process.platform.length > 0, typeof process.env.PATH, process.env.NOT_THERE_X);
    const out = await new Promise((ok) => { let s = ''; const c = cp.spawn(process.execPath, ['-p', '"hey"']); c.stdout.on('data', (d) => { s += d; }); c.on('close', (code) => ok(`${code} ${s.trim()}`)); });
    say(out, path.basename(__dirname), path.basename(__filename), require('crypto').createHash('md5').update('a').digest('hex'));
    const list = Object.freeze(['c', 'a', 'b']);
    say([...list].sort(), list.slice().sort((a, b) => (a < b ? 1 : -1)), util(list));
    const args = process.argv.slice(0, 1).map((x) => typeof x);
    say(args, Object.keys(fs.constants).includes('F_OK'), new Intl.NumberFormat('en-US').format(1234.5));
  } finally { fs.rmSync(dir, { recursive: true }); }
};
const util = (l) => require('util').inspect(l);
