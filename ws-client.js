'use strict';
// The little of a WebSocket client that runtime.js needs to talk to Node's debugger, for
// servers whose Node.js (18 or 20) has none built in. Text messages, on this machine only.
const crypto = require('crypto');
const http = require('http');
const { wsDecode } = require('./collab');

function encode(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); } else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < len; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, body]);
}

class WebSocketClient {
  constructor(url) {
    this.readyState = 0;
    this.socket = null;
    const u = new URL(url);
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') },
    });
    const failed = () => { if (this.readyState === 0) { this.readyState = 3; if (this.onerror) this.onerror(); } };
    req.on('error', failed);
    req.on('response', (res) => { res.resume(); failed(); });
    req.on('upgrade', (_res, socket, head) => {
      this.socket = socket;
      this.readyState = 1;
      let buf = head;
      let parts = [];
      const read = () => {
        try {
          for (let f = wsDecode(buf); f; f = wsDecode(buf)) {
            buf = buf.subarray(f.consumed);
            if (f.opcode === 0x8) { this.close(); return; }
            if (f.opcode === 0x9) socket.write(encode(0xA, f.payload));
            if (f.opcode > 0x2) continue;
            parts.push(f.payload);
            if (!f.fin) continue;
            const data = Buffer.concat(parts).toString('utf8');
            parts = [];
            if (this.onmessage) this.onmessage({ data });
          }
        } catch { socket.destroy(); }
      };
      socket.on('data', (d) => { buf = Buffer.concat([buf, d]); read(); });
      socket.on('error', () => { /* 'close' follows */ });
      socket.on('close', () => { this.readyState = 3; if (this.onclose) this.onclose(); });
      if (this.onopen) this.onopen();
      read();
    });
    req.end();
  }

  send(text) { this.socket.write(encode(0x1, Buffer.from(text))); }
  close() { if (this.socket && this.readyState === 1) { this.readyState = 2; this.socket.end(encode(0x8, Buffer.alloc(0))); } }
}

module.exports = WebSocketClient;
