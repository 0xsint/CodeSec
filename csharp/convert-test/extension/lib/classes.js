class Animal {
  static count = 0;
  static #secret = 'hush';
  legs = 4;
  #name;
  sounds = [];
  constructor(name) { this.#name = name; Animal.count++; }
  get name() { return this.#name; }
  set name(v) { this.#name = v.trim(); }
  speak(what = 'nothing') { this.sounds.push(what); return `${this.#name} says ${what}`; }
  #private() { return 'private ' + this.#name; }
  reveal() { return this.#private() + ' ' + Animal.#secret + ' ' + (#name in this); }
  static make(...a) { return new this(...a); }
  static { this.ready = true; }
  toString() { return `Animal(${this.name})`; }
  *[Symbol.iterator]() { yield this.name; yield this.legs; }
}
class Dog extends Animal {
  tail = this.legs + 1;
  handler = () => this.name;
  constructor(name, breed) { super(name); this.breed = breed; }
  speak() { return super.speak('woof') + '!'; }
  get name() { return super.name.toUpperCase(); }
  set name(v) { super.name; this.renamed = v; }
  static make(n) { return super.make(n, 'made'); }
  ['com' + 'puted']() { return 'computed'; }
}
class Puppy extends Dog {}
class Oops extends Error {
  constructor(message, code) { super(message); this.name = 'Oops'; this.code = code; }
}
class Plain extends Error {}
const Mixin = (Base) => class extends Base { mixed() { return 'mixed ' + this.name; } };

module.exports = (say) => {
  const a = new Animal('Cat');
  const d = Dog.make('Rex');
  say(a.name, d.name, a.speak(), d.speak(), d.sounds, Animal.count, Dog.count, Animal.ready);
  a.name = '  Tom ';
  say(a.name, a.reveal(), `${a}`, a + '', [...a], Object.keys(a), JSON.stringify(d));
  say(d instanceof Dog, d instanceof Animal, a instanceof Dog, d.constructor.name, d.tail, d.handler(), d.computed(), d.breed);
  const p = new Puppy('Bit', 'mutt');
  say(p.speak(), p.breed, p instanceof Animal, Object.getPrototypeOf(p) === Puppy.prototype);
  try { throw new Oops('broken', 42); } catch (e) { say(e.name, e.message, e.code, e instanceof Oops, e instanceof Error, String(e), typeof e.stack); }
  try { throw new Plain('p'); } catch (e) { say(e.name, e instanceof Plain, e instanceof TypeError, `${e}`); }
  const M = new (Mixin(Animal))('Mix');
  say(M.mixed(), M instanceof Animal);
  try { Animal(); } catch (e) { say(e.name); }
  const Expr = class Inner { static n = 2; who() { return Inner.n + Inner.name; } };
  say(new Expr().who(), Expr.name);
  const err = new Error('outer', { cause: new Error('inner') });
  say(err.cause.message, Object.keys(err));
  const proto = Object.create({ inherited: 1 }, { own: { value: 2, enumerable: true } });
  proto.x = 3;
  const seen = [];
  for (const k in proto) seen.push(k);
  say(seen, Object.keys(proto), proto.hasOwnProperty('inherited'), Object.hasOwn(proto, 'own'));
  class Tagged { get [Symbol.toStringTag]() { return 'Tagged'; } [Symbol.toPrimitive](hint) { return hint; } }
  say(Symbol.toStringTag in new Tagged(), Symbol.toStringTag === Symbol.toStringTag, typeof Symbol.toStringTag, new Tagged()[Symbol.toStringTag]);
  const o = {};
  Object.defineProperty(o, 'calc', { get() { return 5; }, enumerable: false });
  say(o.calc, Object.keys(o), Object.isFrozen(Object.freeze({ a: 1 })));
};
