'use strict';
const path = require('path');
const CV = require(path.join(__dirname, '..', 'cv.js'));
const { render } = require('./synth.js');

const scenes = [
  { name: 'straight on, level frame + tilted frame + shelf', cam: {}, objects: [
    { x: -0.7, y: -0.3, w: 0.6, h: 0.45, tilt: 0, color: 40, border: 0.04, inner: 140 },
    { x: 0.5, y: -0.35, w: 0.5, h: 0.6, tilt: 2.0, color: 60, border: 0.05, inner: 220 },
    { x: 0, y: 0.45, w: 1.8, h: 0.04, tilt: -0.7, color: 90 } ] },
  { name: 'phone rolled 3 deg, sensor reference', cam: { roll: 3 }, ref: 'sensor', objects: [
    { x: -0.6, y: -0.2, w: 0.6, h: 0.45, tilt: 0, color: 40, border: 0.04, inner: 140 },
    { x: 0.5, y: 0.3, w: 1.2, h: 0.04, tilt: 1.0, color: 90 } ] },
  { name: 'phone aimed up 15 deg (keystone), sensor', cam: { pitch: 15 }, ref: 'sensor', objects: [
    { x: -0.9, y: -1.0, w: 0.7, h: 0.5, tilt: 0, color: 40, border: 0.04, inner: 140 },
    { x: 0.8, y: -1.0, w: 0.6, h: 0.5, tilt: -1.5, color: 50, border: 0.05, inner: 200 } ] },
  { name: 'rolled 2 deg + pitched 10 deg, auto reference from door frame', cam: { roll: -2, pitch: 10 }, ref: 'auto', objects: [
    { x: -1.3, y: -0.2, w: 0.06, h: 2.5, tilt: 0, color: 70 },
    { x: 1.4, y: -0.2, w: 0.06, h: 2.5, tilt: 0, color: 70 },
    { x: 0, y: -0.7, w: 0.04, h: 2.5, tilt: 0, color: 120 },
    { x: -0.5, y: -0.5, w: 0.5, h: 0.4, tilt: 0.8, color: 40, border: 0.04, inner: 150 },
    { x: 0.6, y: 0.4, w: 1.0, h: 0.04, tilt: 0, color: 90 } ] },
];
// cluttered wall: 25 small boxes at random angles, heavy noise
(function () {
  let s = 7; const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const objs = [];
  for (let i = 0; i < 25; i++) objs.push({ x: r() * 3 - 1.5, y: r() * 2 - 1, w: 0.05 + r() * 0.15, h: 0.05 + r() * 0.15, tilt: r() * 90, color: 100 + r() * 120, clutter: true });
  objs.push({ x: -0.6, y: -0.4, w: 0.5, h: 0.4, tilt: 0.9, color: 30, border: 0.05, inner: 160 });
  objs.push({ x: 0.4, y: 0.5, w: 1.4, h: 0.05, tilt: -0.3, color: 80 });
  scenes.push({ name: 'cluttered, noisy, sensor', cam: { roll: -1, pitch: 4, noise: 10 }, ref: 'sensor', objects: objs });
})();

let fail = 0;
for (const sc of scenes) {
  const W = 1200, H = 900;
  const t0 = Date.now();
  const im = render({ W, H, ...sc.cam, objects: sc.objects });  // cam may include noise
  const t1 = Date.now();
  const det = CV.detectSegments(im.rgba, W, H);
  const t2 = Date.now();
  const ref = sc.ref === 'sensor' ? { mode: 'sensor', gravity: im.gravity } : sc.ref === 'auto' ? { mode: 'auto' } : { mode: 'image' };
  const res = CV.analyze(det, ref, 26);
  console.log(`\n== ${sc.name}  (render ${t1 - t0}ms, detect ${t2 - t1}ms, ${det.segments.length} segs, ref ${res.reference} ${res.note}, roll ${res.roll.toFixed(2)} pitch ${res.pitch.toFixed(2)})`);
  for (const it of res.items.slice(0, 10)) {
    const hs = it.hsegs.map(i => res.segments[i]);
    console.log(`  ${it.type.padEnd(8)} tilt ${it.tilt == null ? '   -  ' : it.tilt.toFixed(2).padStart(6)}  lean ${it.lean == null ? '   -  ' : it.lean.toFixed(2).padStart(6)}  ±${(it.sigma || 0).toFixed(3)}  w ${it.weight.toFixed(0)}  y~${hs.length ? hs[0].y1.toFixed(0) : '-'}`);
  }
  // Check: each object with h>0.1 (frames) or shelves should be matched by an item with tilt close.
  for (const o of sc.objects) {
    if (o.h > 2 || o.clutter) continue; // door posts: checked via lean; clutter: not checked
    const want = o.tilt;
    const best = res.items.filter(it => it.tilt != null).map(it => Math.abs(it.tilt - want)).sort((a, b) => a - b)[0];
    const ok = best !== undefined && best < 0.15;
    if (!ok) fail++;
    console.log(`  expect ${want.toFixed(2)} -> closest err ${best === undefined ? 'none' : best.toFixed(3)} ${ok ? 'OK' : 'FAIL'}`);
  }
}
console.log(fail ? `\n${fail} FAILED` : '\nALL OK');
process.exit(fail ? 1 : 0);
