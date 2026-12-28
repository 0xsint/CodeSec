'use strict';
// Finds commands for what was typed in the palette. Apart from palette.js so it is testable.
(function (root) {
  /**
   * The commands that hold every word of `query`, best first: earlier match, then
   * recently used, then those that work (`off` ones only show up when searched for).
   */
  function match(commands, query, recent = [], limit = 200) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = [];
    for (const [at, c] of commands.entries()) {
      if (!words.length && (c.off || c.searchOnly)) continue;
      const title = c.title.toLowerCase();
      const all = `${title} ${(c.from || '').toLowerCase()}`;
      if (!words.every((w) => all.includes(w))) continue;
      let score = 0;
      for (const w of words) {
        const i = title.indexOf(w);
        score += i === 0 ? 0 : i < 0 ? 4 : /[^a-z0-9]/.test(title[i - 1]) ? 1 : 2;
      }
      const used = recent.indexOf(c.id);
      found.push({ c, at, key: [c.off ? 1 : 0, words.length ? score : 0, used < 0 ? recent.length : used, c.searchOnly ? 1 : 0] });
    }
    found.sort((a, b) => { for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i]; return a.at - b.at; });
    return found.slice(0, limit).map((f) => f.c);
  }
  if (typeof module !== 'undefined') module.exports = { match }; else root.matchCommands = match;
}(typeof window === 'undefined' ? null : window));
