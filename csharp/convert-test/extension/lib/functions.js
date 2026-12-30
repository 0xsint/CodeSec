// Closures, generators, this and the like.
const counter = () => { let n = 0; return { up: () => ++n, get n() { return n; } }; };
const even = (n) => (n === 0 ? true : odd(n - 1));
const odd = (n) => (n === 0 ? false : even(n - 1));
function* numbers(from, to) { for (let i = from; i <= to; i++) yield i; }
function* all() { yield* numbers(1, 2); yield 'x'; yield* 'ab'; }
function Old(name) { this.name = name; }
Old.prototype.hello = function (other = 'you') { return `${this.name} greets ${other}`; };
Old.make = (n) => new Old(n);

module.exports = function (say) {
  const c = counter();
  c.up(); c.up();
  say(c.n, even(10), odd(7));
  say([...numbers(1, 4)], [...all()], Array.from(numbers(2, 3), (x) => x * 2));
  const it = numbers(1, 2);
  say(it.next(), it.next(), it.next());
  const old = Old.make('Ann');
  say(old.hello(), old.hello('Bo'), old instanceof Old, old.constructor === Old, old.constructor.name, Object.keys(old));
  const fact = function self(n) { return n < 2 ? 1 : n * self(n - 1); };
  say(fact(10), fact.name, ((a, b) => a).name, (function named() {}).name);
  const bound = old.hello.bind({ name: 'Cy' }, 'first');
  say(bound('second'), old.hello.call({ name: 'Di' }), old.hello.apply({ name: 'Ed' }, ['Fay']));
  say(((...list) => list)(1, 2, 3), ((a, { b, c: [d] = [7] } = { b: 5 }, ...e) => [a, b, d, e])(1, undefined, 3, 4));
  const o = { n: 5, plain() { return (() => this.n)(); }, late() { return [1, 2].map(function () { return this.n; }, this); } };
  say(o.plain(), o.late());
  function args() { arguments[0] = 9; return [arguments.length, Array.prototype.slice.call(arguments, 1), [...arguments]]; }
  say(args(1, 2, 3));
  const iterable = { *[Symbol.iterator]() { yield 1; yield 2; } };
  const byHand = { [Symbol.iterator]() { let i = 0; return { next: () => ({ done: i >= 3, value: i++ }) }; } };
  say([...iterable], [...byHand], Math.max(...byHand), new Set(byHand).size);
  for (const x of byHand) { if (x === 1) break; say(x); }
  function* talk() { const a = yield 'first'; let b; b = yield a + 1; const c = yield* inner(); return [a, b, c]; }
  function* inner() { const got = yield 'inner'; return `got ${got}`; }
  const chat = talk();
  say(chat.next(), chat.next(5), chat.next(6), chat.next(7), chat.next(8), [...inner()]);
  const closing = (function* () { try { yield 1; yield 2; } finally { say('closed'); } })();
  for (const x of closing) { say(x); break; }
  say(closing.next().done);
  const forever = function* () { let n = 0; while (true) yield n++; };
  const [zero, one] = forever();
  say(zero, one, { __proto__: { up: 1 }, a: 2 }.up, Object.keys({ __proto__: null, b: 1 }));
  const memo = {};
  const fib = (n) => memo[n] ?? (memo[n] = n < 2 ? n : fib(n - 1) + fib(n - 2));
  say(fib(50));
  const curry = (a) => (b) => (c2) => a + b + c2;
  say(curry(1)(2)(3), (() => ({ a: 1 }))(), [1, 2, 3].map((x) => ({ x })));
  const parts = [];
  { let hidden = 'inner'; parts.push(() => hidden); }
  { let hidden = 'other'; parts.push(() => hidden); }
  let hidden = 'outer';
  say(parts.map((f) => f()), hidden);
  const tag = (strings, ...values) => strings.raw.join('|') + values.join(',');
  say(tag`a${1}b${2}c`);
  let x = 1;
  const f2 = (x) => { x += 1; { let x = 5; x++; } return x; };
  say(f2(10), x);
  const string = 'keywords', object = { class: 1, new: 2 }, namespace = [string, object.class, object.new], V = 1, Obj = 2;
  say(namespace, V + Obj);
  if (true) { function inBlock() { return 'block'; } say(inBlock()); }
};
