// Tap-to-select on a synthetic wall: frames with mouldings, a shelf, small frames in a big photo.
const CV = require('../cv.js'); const { render } = require('./synth.js');
const W = 2800, H = 2100;
const objs = [
  { x: -0.9, y: -0.4, w: 0.22, h: 0.17, tilt: 0.6, color: 40, border: 0.02, inner: 150 },
  { x: 0.2, y: -0.5, w: 0.5, h: 0.6, tilt: -1.4, color: 50, border: 0.05, inner: 210 },
  { x: 0.9, y: 0.3, w: 0.5, h: 0.03, tilt: 0.25, color: 80 },
  { x: -0.3, y: 0.5, w: 0.07, h: 0.09, tilt: 2.0, color: 30 }];
const im = render({ W, H, roll: 0.7, pitch: 5, noise: 5, ss: 4, jitter: true, objects: objs });
const gray = CV.rgbaToGray(im.rgba, W, H);
const r = CV.analyze(CV.detectSegments(im.rgba, W, H), { mode: 'sensor', gravity: im.gravity }, 26);
// project a wall point to the image to know where to tap
const g = im.gravity, f = 26 / 43.27 * Math.hypot(W, H);
function proj(X, Y) { // inverse of synth: camera = R * world; R columns unknown here, so search by rendering maths
  const cr = Math.cos(0.7 * Math.PI / 180), sr = Math.sin(0.7 * Math.PI / 180), cp = Math.cos(5 * Math.PI / 180), sp = Math.sin(5 * Math.PI / 180);
  const x1 = X, y1 = cp * Y + sp * 3, z1 = -sp * Y + cp * 3;
  const x2 = cr * x1 - sr * y1, y2 = sr * x1 + cr * y1;
  return [W / 2 + f * x2 / z1, H / 2 + f * y2 / z1];
}
let fail = 0;
for (const o of objs) {
  const p = proj(o.x, o.y);
  const s = CV.selectFromTap(gray, W, H, r, p[0], p[1]);
  const u = s ? CV.uncertainty(s, { refSigma: 0.2, yawSigma: 1.5 }) : null;
  const ok = s && Math.abs(s.value - o.tilt) < 0.12;
  if (!ok) fail++;
  console.log(ok ? 'ok  ' : 'FAIL', 'want', o.tilt, 'got', s ? s.type + ' ' + s.value.toFixed(3) + ' ±' + u.total.toFixed(2) + ' (fit ' + u.fit.toFixed(3) + ', sides disagree ' + (s.disagree || 0).toFixed(2) + ')' : 'nothing');
}
console.log(fail ? 'FAIL' : 'OK'); process.exit(fail);
