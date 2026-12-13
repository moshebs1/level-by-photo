// Ceiling and skirting lines with the camera at an angle to the wall and aimed up, no frames.
const CV = require('../cv.js'); const { render } = require('./synth.js');
let bad = 0;
for (const yaw of [0, 12, -20]) for (const t of [0, 1.2]) {
  const im = render({ W: 1200, H: 900, yaw, pitch: 12, objects: [
    { x: 0, y: -1.6 - 1, w: 8, h: 2, tilt: 0, color: 235 },     // ceiling (bright band above y=-1.6)
    { x: 0, y: 0.75, w: 8, h: 0.1, tilt: 0, color: 70 },  // skirting board
    { x: 0, y: 0.2, w: 1.0, h: 0.04, tilt: t, color: 90 } ] });  // shelf
  const r = CV.analyze(CV.detectSegments(im.rgba, 1200, 900), { mode: 'sensor', gravity: im.gravity }, 26);
  const e = r.items.filter(i => i.type === 'edge').map(i => i.tilt.toFixed(2));
  console.log('yaw', yaw, 'shelf', t, '| est yaw', (r.wallYaw || 0).toFixed(1), '|', e.join(' '), '|', r.note);
}
