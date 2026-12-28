'use strict';
// Draws build/icon.png (the </> sign on a transparent background) so no binary asset has to be checked in.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 512;
// The gradient of the marker on CodeSec's website: linear-gradient(100deg, ...). [where, colour]
const ANGLE = 100 * Math.PI / 180;
const COLOURS = [[0, [180, 77, 255]], [0.45, [255, 95, 168]], [1, [111, 139, 255]]];
const STROKES = [ // [half width, points]
  [30, [[146, 142], [36, 256], [146, 370]]],
  [28, [[302, 98], [210, 414]]],
  [30, [[366, 142], [476, 256], [366, 370]]],
];

const toLine = (x, y, points) => Math.min(...points.slice(1).map(([bx, by], i) => {
  const [ax, ay] = points[i];
  const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
}));
const colourAt = (x, y) => {
  const [dx, dy] = [Math.sin(ANGLE), -Math.cos(ANGLE)];
  const at = 0.5 + ((x + 0.5 - S / 2) * dx + (y + 0.5 - S / 2) * dy) / (S * (Math.abs(dx) + Math.abs(dy)));
  const i = at < COLOURS[1][0] ? 0 : 1;
  const [[from, a], [to, b]] = [COLOURS[i], COLOURS[i + 1]];
  return a.map((v, c) => Math.round(v + (b[c] - v) * (at - from) / (to - from)));
};
const cover = (distance) => Math.max(0, Math.min(1, 0.5 - distance)); // smooth edges

const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const ink = Math.max(...STROKES.map(([half, points]) => cover(toLine(x, y, points) - half)));
    raw.set([...colourAt(x, y), Math.round(255 * ink)], y * (S * 4 + 1) + 1 + x * 4);
  }
}
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
};
const head = Buffer.alloc(13);
head.writeUInt32BE(S, 0);
head.writeUInt32BE(S, 4);
head.set([8, 6], 8);
fs.writeFileSync(path.join(__dirname, '..', 'build', 'icon.png'), Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
]));
