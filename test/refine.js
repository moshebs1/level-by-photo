// Full-resolution refinement: small frames in a large photo, with and without refinement.
const CV = require('../cv.js'); const { render } = require('./synth.js');
const W = 2800, H = 2100;
const objs = [
  { x: -0.9, y: -0.4, w: 0.22, h: 0.17, tilt: 0.6, color: 40, border: 0.02, inner: 150 },
  { x: 0.2, y: -0.5, w: 0.18, h: 0.24, tilt: -0.4, color: 50, border: 0.02, inner: 210 },
  { x: 0.9, y: 0.3, w: 0.5, h: 0.03, tilt: 0.25, color: 80 }];
const im = render({ W, H, roll: 0.7, pitch: 5, noise: 5, ss: 4, jitter: true, objects: objs });
let fail = 0;
for (const refine of [false, true]) {
  const t0 = Date.now();
  const det = CV.detectSegments(im.rgba, W, H, { refine });
  const r = CV.analyze(det, { mode: 'sensor', gravity: im.gravity }, 26);
  const errs = objs.map(o => Math.min(...r.items.filter(i => i.tilt != null).map(i => Math.abs(i.tilt - o.tilt))));
  console.log('refine', refine, (Date.now() - t0) + 'ms', 'refined segs', det.refined, 'errors', errs.map(e => e.toFixed(3)).join(' '));
  if (refine && Math.max(...errs) > 0.06) fail++;
}
console.log(fail ? 'FAIL' : 'OK'); process.exit(fail);
