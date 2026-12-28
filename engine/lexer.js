'use strict';

/**
 * Produces two same-length views of a source file, so offsets always line up:
 *   text - comments blanked out, strings kept
 *   code - comments AND string contents blanked out, except interpolated
 *          expressions ("$x", `${x}`, f"{x}"), which really are code
 * `regions` lists comments, multi-line strings and inline HTML.
 */
function lex(src, lang) {
  const n = src.length;
  const blanks = []; // [start, end, alsoInText], in increasing order
  const regions = [];
  const isPhp = lang === 'php';
  const isPy = lang === 'python';
  const isJs = lang === 'javascript';
  const isC = lang === 'c';

  const blank = (s, e, alsoInText) => { if (e > s) blanks.push([s, e, alsoInText]); };
  const lineEnd = (i) => { const e = src.indexOf('\n', i); return e < 0 ? n : e; };

  function comment(start, end) {
    blank(start, end, true);
    regions.push([start, end]);
    return end;
  }

  /** Reads a string body from `i`; returns the offset just past the closing delimiter. */
  function string(i, close, { multiline = false, interp = null } = {}) {
    const bodyStart = i;
    let from = i;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '\n' && !multiline) break;
      if (src.startsWith(close, i)) break;
      if (interp === 'js' && c === '$' && src[i + 1] === '{') {
        blank(from, i, false);
        i = code(i + 2, true);
        from = i;
        continue;
      }
      if (interp === 'php') {
        if (c === '{' && src[i + 1] === '$') {
          const e = src.indexOf('}', i);
          if (e > 0) { blank(from, i, false); i = from = e + 1; continue; }
        }
        if (c === '$') {
          const m = /^\$[A-Za-z_]\w*/.exec(src.slice(i, i + 80));
          if (m) { blank(from, i, false); i = from = i + m[0].length; continue; }
        }
      }
      if (interp === 'python' && c === '{') {
        if (src[i + 1] === '{') { i += 2; continue; }
        const e = src.indexOf('}', i);
        if (e > 0) { blank(from, i, false); i = from = e + 1; continue; }
      }
      i++;
    }
    const end = Math.min(i, n);
    blank(from, end, false);
    if (multiline) regions.push([bodyStart, end]);
    return src.startsWith(close, end) ? end + close.length : end;
  }

  function regexAllowed(i) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(src[j])) j--;
    if (j < 0) return true;
    if ('(,=:[!&|?{};+-*%~^'.includes(src[j])) return true;
    if (src[j] === '>' && src[j - 1] === '=') return true;
    return /\b(return|typeof|case|in|of|delete|void|throw)$/.test(src.slice(Math.max(0, j - 9), j + 1));
  }

  /** Skips inline HTML; returns the offset where PHP code starts. */
  function html(i) {
    const re = /<\?(?:php\b|=|(?!xml))/gi;
    re.lastIndex = i;
    const m = re.exec(src);
    const e = m ? m.index : n;
    blank(i, e, false);
    if (e > i) regions.push([i, e]);
    return m ? e + m[0].length : n;
  }

  function code(i, stopAtBrace) {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      const d = src[i + 1];
      if (stopAtBrace) {
        if (c === '{') depth++;
        else if (c === '}' && depth-- === 0) return i + 1;
      }
      if (isPhp && c === '?' && d === '>') { i = html(i + 2); continue; }
      if (!isPy && c === '/' && d === '*') {
        const e = src.indexOf('*/', i + 2);
        i = comment(i, e < 0 ? n : e + 2);
        continue;
      }
      if ((!isPy && c === '/' && d === '/') || (isPy && c === '#') || (isPhp && c === '#' && d !== '[')) {
        let e = lineEnd(i);
        if (isPhp) { const t = src.indexOf('?>', i); if (t >= 0 && t < e) e = t; }
        i = comment(i, e);
        continue;
      }
      if (isPhp && c === '<' && src.startsWith('<<<', i)) {
        const m = /^<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1\r?\n/.exec(src.slice(i, i + 200));
        if (m) {
          const body = i + m[0].length;
          const endRe = new RegExp(`^[ \\t]*${m[2]}\\b`, 'm');
          const rel = endRe.exec(src.slice(body));
          const e = rel ? body + rel.index : n;
          // Heredoc bodies have no closing quote: walk them for interpolation.
          let from = body;
          if (m[1] !== "'") {
            const v = /(\\.)|\{\$[^}\n]*\}|\$[A-Za-z_]\w*/g;
            v.lastIndex = body;
            let x;
            while ((x = v.exec(src)) && x.index < e) {
              if (x[1]) continue;
              blank(from, x.index, false);
              from = x.index + x[0].length;
            }
          }
          blank(from, e, false);
          regions.push([body, e]);
          i = rel ? e + rel[0].length : n;
          continue;
        }
      }
      if (c === '"' || c === "'") {
        if (isPy) {
          const pre = /(?:^|[^\w])([a-zA-Z]{1,3})$/.exec(src.slice(Math.max(0, i - 4), i));
          const interp = pre && /f/i.test(pre[1]) ? 'python' : null;
          const triple = src.startsWith(c + c + c, i);
          i = triple
            ? string(i + 3, c + c + c, { multiline: true, interp })
            : string(i + 1, c, { interp });
          continue;
        }
        if (isC && c === "'" && /\b\d[\da-fA-FxXbB']*$/.test(src.slice(Math.max(0, i - 24), i))) { i++; continue; }
        if (isC && c === '"' && src[i - 1] === 'R') {
          const m = /^"([^()\\\s]{0,16})\(/.exec(src.slice(i, i + 20));
          if (m) {
            const e = src.indexOf(`)${m[1]}"`, i);
            const end = e < 0 ? n : e;
            blank(i + 1, end, false);
            regions.push([i + 1, end]);
            i = e < 0 ? n : end + m[1].length + 2;
            continue;
          }
        }
        i = string(i + 1, c, { multiline: isPhp, interp: isPhp && c === '"' ? 'php' : null });
        continue;
      }
      if (c === '`' && (isJs || isPhp)) {
        i = string(i + 1, '`', { multiline: true, interp: isJs ? 'js' : 'php' });
        continue;
      }
      if (isJs && c === '/' && regexAllowed(i)) {
        const m = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/.exec(src.slice(i, Math.min(lineEnd(i), i + 2000)));
        if (m) { blank(i + 1, i + m[0].length, false); i += m[0].length; continue; }
      }
      i++;
    }
    return n;
  }

  if (lang === 'config') return { text: src, code: src, regions };
  code(isPhp ? html(0) : 0, false);

  const render = (wanted) => {
    let out = '';
    let pos = 0;
    for (const [s, e, alsoInText] of blanks) {
      if (!wanted(alsoInText)) continue;
      out += src.slice(pos, s) + src.slice(s, e).replace(/[^\r\n]/g, ' ');
      pos = e;
    }
    return out + src.slice(pos);
  };
  return { code: render(() => true), text: render((t) => t), regions };
}

module.exports = { lex };
