'use strict';

/** Everything about values, operators and statements. */
module.exports = (say) => {
  const a0 = [4].pop();
  say(1 / 2, 7 % 3, -7 % 3, 2 ** 10, 1 / 0, 0.1 + 0.2, 1e21, 1e-7, 123456789012, 5 / 3, 1.5e300 * 1e10);
  say(String(1 / 0), String(NaN), String(-0), `${0.000001} ${1e-7} ${1e21} ${100000000000000000000} ${1.7976931348623157e308} ${5e-324}`);
  say('a' + 1 + 2, 1 + 2 + 'a', 1 + null, 1 + undefined + '', true + 1, [] + {}, [1, 2] + '', '5' * '2', '5' - 2, +'0x1f', +' 12 ', +'1a' + '');
  say(1 < 2 < 3, 3 > 2 > 1, 'b' > 'a', '10' < '9', 10 < '9', null >= 0, undefined == null, null == 0, '1' == 1, NaN === NaN, '' == 0, [1] == 1);
  say(1 << a0, 256 >> a0, -1 >>> a0, 5 & 3, 5 | 3, 5 ^ 3, ~5, 1 << 31, -1 >>> 0, -1 >> 1, 2 ** 32 | 0, 4294967295 & 0xff, 1 << 33);
  let u;
  let zero = 0;
  let text = '';
  say(zero || 'or', zero ?? 'or', text && 'and', text ?? 'x', u ?? 'none', u || null, !u, !!'a', zero && u);
  say(typeof u, typeof null, typeof 1, typeof 'a', typeof {}, typeof (() => 1), typeof notThere, typeof Symbol('x'), void 0);
  let a = 1, b = 2;
  [a, b] = [b, a];
  say(a, b, (a++, a), a++ + ++a, a--, --a, (a += 5, a *= 2), a **= 2, a %= 7, a <<= 3);
  const o = { x: 1, 'y z': 2, 3: 'three', [`k${1}`]: 4, nested: { deep: [1, { v: 5 }] }, a, f() { return this.x; }, get twice() { return this.x * 2; }, set twice(v) { this.x = v / 2; } };
  say(o, o['y z'], o[3], o.k1, o.nested.deep[1].v, o.f(), o.twice, (o.twice = 10), o.x, 'x' in o, delete o.x, 'x' in o, o.nope);
  say(u?.a.b.c, o?.nested?.deep?.[1]?.v, u?.(), o.nope?.(1), o.f?.(), o?.['nested'].deep.length, delete u?.x);
  let m = { n: null, z: 0, s: 's' };
  m.n ??= 'set'; m.z ||= 7; m.s &&= 'changed'; m.n ??= 'again'; u ??= 'now';
  say(m, u);
  const { x: gone = 'default', nested: { deep: [first, { v }, third = 'none'] }, ...rest } = o;
  say(gone, first, v, third, rest);
  const [p, , q = 9, ...more] = 'abcdef';
  say(p, q, more);
  let r, s;
  say(({ r, s = 4 } = { r: 3 }), r, s);
  say({ ...m, z: 1, ...{ w: 2 } }, [...'hi', ...[1, 2], 3], Math.max(...[1, 5, 3], 4));

  for (let i = 0, n = 3; i < n; i++) { if (i === 1) continue; say('for', i); }
  for (const k in { a: 1, b: 2 }) say('in', k);
  for (const [k, w] of Object.entries({ a: 1, b: 2 })) say('of', k, w);
  for (let c of 'ab') { c += '!'; say(c); }
  var made = [];
  for (let i = 0; i < 3; i++) made.push(() => i);
  for (var j = 0; j < 3; j++) made.push(() => j);
  say(made.map((f) => f()));
  outer: for (let i = 0; i < 3; i++) {
    for (let k = 0; k < 3; k++) {
      if (k === 1) continue outer;
      if (i === 2) break outer;
      say('label', i, k);
    }
  }
  let w2 = 3;
  while (w2) w2--;
  do { w2++; } while (w2 < 5);
  say(w2);
  const which = (x) => {
    const got = [];
    switch (x) {
      case 1: got.push('one');
      case 2: got.push('two'); break;
      case 'three': { got.push('3'); break; }
      default: got.push('default');
      case 4: case 5: got.push('4or5');
    }
    switch (true) { case x > 3: return got.concat('big'); case x < 3: got.push('small'); }
    return got;
  };
  say(which(1), which(2), which('three'), which(4), which(9), which('1'));
  const attempt = (f) => { try { return f(); } catch ({ name, message }) { return `${name}: ${message}`; } finally { made.length = 0; } };
  say(attempt(() => u.a.b), attempt(() => { throw new RangeError('no'); }), attempt(() => null.x), attempt(() => o.nope()).split(':')[0], attempt(() => 'fine'), made);
  try { throw { code: 5 }; } catch (e) { say(e.code, e instanceof Error); }
  say(`multi
line ${'nested ' + `${1 + 1}`} {braces} "quotes" \u00e9 \x41 \\`, 'tab\tnul\0' .length, String.raw`a\n${1}b`);
  say(((x, y) => x - y)(5, 3), (function () { return arguments.length; })(1, 2, 3));
  if (a) if (!b) say('no'); else say('else belongs here');
  say(0.1 * 3, 1.005 * 1000, (25).toString(36), (3.14159).toFixed(2), 1_000_000, 0b101, 0o17, 1.0, (12.5).toString());
  say(hoisted(), typeof later);
  var later = 1;
  function hoisted() { return typeof later; }
  say([3, 1, 2].sort(), [, 1].length, [1, [2, [3]]].flat(Infinity), null ?? 'x' + 'y', a ? b ? 1 : 2 : 3, -(-1), - -1, +true);
};
