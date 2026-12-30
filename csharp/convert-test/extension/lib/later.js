const wait = (ms, v) => new Promise((ok) => setTimeout(() => ok(v), ms));
const fail = async (m) => { await wait(1); throw new Error(m); };
module.exports = async function (say) {
  say('start');
  const order = [];
  setTimeout(() => order.push('timer'), 0);
  Promise.resolve().then(() => order.push('then'));
  order.push('now');
  await wait(20);
  say(order);
  say(await Promise.all([wait(5, 'a'), 'b', wait(1, 'c')]), await Promise.race([wait(50, 'slow'), wait(1, 'fast')]));
  say(await Promise.allSettled([wait(1, 1), fail('x')]).then((l) => l.map((r) => r.status + (r.value ?? r.reason.message))), await Promise.any([fail('y'), wait(3, 'any')]));
  try { await fail('caught'); } catch (e) { say(e.message); } finally { say('finally'); }
  say(await fail('z').catch((e) => e.message + '!').then((x) => x + '?').finally(() => say('fin')));
  say(await Promise.reject(new TypeError('t')).then(1, (e) => e.name), await { then(ok) { ok('thenable'); } });
  const each = [];
  for (const x of [3, 1, 2]) each.push(await wait(x, x));
  say(each, await Promise.all([3, 1].map(async (x) => (await wait(x), x * 2))));
  const stream = require('stream').Readable.from(['x', 'y']);
  for await (const part of stream) say('part', part);
  for await (const x of [wait(2, 'p'), 'q']) say(x);
  const nested = async () => { try { return await wait(1, 'r'); } finally { say('cleaned'); } };
  say(await nested());
  class A { async m() { return this.v; } v = 4; static async s() { return 's'; } }
  say(await new A().m(), await A.s());
  const cond = (await wait(1, 0)) || (await wait(1, 'second')) || (await wait(1, 'never'));
  say(cond, (await wait(1, { a: { b: 1 } }))?.a?.b);
  let n = 0;
  await new Promise((ok) => { const t = setInterval(() => { if (++n === 3) { clearInterval(t); ok(); } }, 1); });
  say(n);
  const q = [];
  const p1 = (async () => { q.push(1); await null; q.push(3); })();
  q.push(2);
  await p1;
  say(q);
  await fail('last');
};
