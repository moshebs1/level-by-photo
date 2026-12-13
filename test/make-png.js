// Writes a synthetic scene as a PNG for browser tests.
const fs = require('fs'), zlib = require('zlib');
const { render } = require('./synth.js');
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(t, d) { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); }
const W = 1200, H = 900;
const im = render({ W, H, roll: 1.2, pitch: 6, objects: [
  { x: -1.3, y: -0.2, w: 0.06, h: 2.5, tilt: 0, color: 70 },
  { x: 1.45, y: -0.2, w: 0.06, h: 2.5, tilt: 0, color: 70 },
  { x: -0.55, y: -0.45, w: 0.55, h: 0.42, tilt: 0, color: 40, border: 0.04, inner: 150 },
  { x: 0.55, y: -0.5, w: 0.45, h: 0.55, tilt: 1.6, color: 55, border: 0.05, inner: 215 },
  { x: 0, y: 0.5, w: 1.6, h: 0.04, tilt: -0.4, color: 90 } ] });
const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) { raw[y * (W * 4 + 1)] = 0; Buffer.from(im.rgba.buffer).copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4); }
const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
module.exports = png;
if (require.main === module) {
  fs.writeFileSync(process.argv[2], png);
  console.log('gravity', im.gravity.map(v => v.toFixed(5)).join(','));
}
