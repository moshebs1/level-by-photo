// Draws the app icon (a bubble level) and writes PNGs. No dependencies.
const fs = require('fs'), zlib = require('zlib'), path = require('path');
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function roundRect(x, y, cx, cy, hw, hh, r) { const dx = Math.max(Math.abs(x - cx) - (hw - r), 0), dy = Math.max(Math.abs(y - cy) - (hh - r), 0); return Math.hypot(dx, dy) - r; }
function icon(S, maskable) {
  const buf = Buffer.alloc(S * S * 4), ss = 4;
  const k = maskable ? 0.78 : 1;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let acc = [0, 0, 0, 0];
    for (let a = 0; a < ss; a++) for (let b = 0; b < ss; b++) {
      const u = (x + (b + .5) / ss) / S, v = (y + (a + .5) / ss) / S;
      let col = [15, 23, 32, 255];
      if (!maskable && roundRect(u, v, .5, .5, .5, .5, .22) > 0) col = [0, 0, 0, 0];
      const U = (u - .5) / k + .5, V = (v - .5) / k + .5;
      const vial = roundRect(U, V, .5, .5, .38, .13, .13);
      if (vial < 0) col = [31, 111, 67, 255];
      if (vial < 0 && vial > -0.025) col = [46, 204, 113, 255];
      if (Math.hypot((U - .5) / 1.35, V - .5) < .075) col = [200, 255, 217, 255];
      if (vial < -0.02 && (Math.abs(U - .36) < .008 || Math.abs(U - .64) < .008)) col = [15, 23, 32, 255];
      for (let i = 0; i < 4; i++) acc[i] += col[i];
    }
    for (let i = 0; i < 4; i++) buf[(y * S + x) * 4 + i] = Math.round(acc[i] / (ss * ss));
  }
  return png(S, S, buf);
}
const out = path.join(__dirname, '..', 'icons');
fs.writeFileSync(path.join(out, 'icon-180.png'), icon(180, true));
fs.writeFileSync(path.join(out, 'icon-192.png'), icon(192, false));
fs.writeFileSync(path.join(out, 'icon-512.png'), icon(512, false));
fs.writeFileSync(path.join(out, 'icon-512-maskable.png'), icon(512, true));
console.log('icons written');
