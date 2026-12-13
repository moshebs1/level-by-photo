// Door-frame calibration: the sensor is 1.0 deg off in roll; calibration must recover it,
// and a later photo analysed with the correction must read true.
const CV = require('../cv.js'); const { render } = require('./synth.js');
const W = 1200, H = 1600, DEG = Math.PI / 180;
function wrongGravity(g, errDeg) { const a = errDeg * DEG, c = Math.cos(a), s = Math.sin(a); return [g[0] * c - g[1] * s, g[0] * s + g[1] * c, g[2]]; }
const door = render({ W, H, roll: 1.5, pitch: 4, objects: [{ x: -0.45, y: 0, w: 0.08, h: 6, tilt: 0, color: 60 }, { x: 0.45, y: 0, w: 0.08, h: 6, tilt: 0, color: 60 }] });
const cal = CV.calibrateRoll(CV.detectSegments(door.rgba, W, H), wrongGravity(door.gravity, 1.0), 26);
console.log('calibration', JSON.stringify(cal));
const shot = render({ W, H, roll: -0.8, pitch: -3, objects: [{ x: 0, y: 0, w: 0.6, h: 0.45, tilt: 0.5, color: 40, border: 0.04, inner: 150 }] });
const det = CV.detectSegments(shot.rgba, W, H);
const raw = CV.analyze(det, { mode: 'sensor', gravity: wrongGravity(shot.gravity, 1.0) }, 26).items[0].tilt;
const fixed = CV.analyze(det, { mode: 'sensor', gravity: wrongGravity(shot.gravity, 1.0), rollFix: cal.offset }, 26).items[0].tilt;
console.log('frame is 0.50: uncalibrated reads', raw.toFixed(2), ', calibrated reads', fixed.toFixed(2));
const ok = cal.ok && Math.abs(fixed - 0.5) < 0.05 && Math.abs(raw - 0.5) > 0.8;
console.log(ok ? 'OK' : 'FAIL'); process.exit(ok ? 0 : 1);
