// Two walls at 90 degrees: back wall and a side wall on the left. Items on both.
const CV = require('../cv.js'); const { render, subject } = require('./synth.js');
const assert = require('node:assert/strict');
for (const [yaw, tb, ts] of [[0, 0, 0], [0, 1, -1.2], [-15, 0.8, 0], [-25, 0, 1.5]]) {
  const im = render({ W: 1200, H: 900, yaw, pitch: 3, sideX: -1.2,
    objects: [{ x: -0.1, y: -0.2, w: 0.6, h: 0.45, tilt: tb, color: 40, border: 0.04, inner: 150 }, { x: 0, y: 1.2, w: 6, h: 0.1, tilt: 0, color: 80 }],
    sideObjects: [{ x: 1.9, y: -0.2, w: 0.6, h: 0.45, tilt: -ts, color: 50, border: 0.04, inner: 200 }, { x: 1.5, y: 1.2, w: 6, h: 0.1, tilt: 0, color: 80 }] });
  const r = CV.analyze(CV.detectSegments(im.rgba, 1200, 900), { mode: 'sensor', gravity: im.gravity }, 26);
  const rects = r.items.filter(i => i.type === 'rect').map(i => (i.wall || 'main') + ' ' + i.tilt.toFixed(2));
  const edges = r.items.filter(i => i.type === 'edge' && Math.abs(i.tilt) < 5).map(i => (i.wall || 'main') + ' ' + i.tilt.toFixed(2));
  console.log('yaw', yaw, 'want back', tb, 'side', -ts, '| frames:', rects.join(', '), '| edges:', edges.join(', '), '|', r.note);
  const main = subject(im,r,{x:-0.1,y:-0.2,h:0.45});
  assert.ok(main && Math.abs(main.value - tb) < 0.15, 'back frame');
  // The narrow side frame can resolve into separate edges when viewed end-on.
  const [x,y] = im.project(-1.2,-0.2,1.9);
  const side = r.items.find(it => it.wall === 'side' && it.box &&
    it.box.x0 < x && x < it.box.x1 && it.box.y0 < y && y < it.box.y1);
  if (yaw !== 0) {
    assert.ok(side && Math.abs(side.value + ts) < 0.15, 'side frame');
    const tap = CV.selectFromTap(CV.rgbaToGray(im.rgba,1200,900),1200,900,r,x,y);
    assert.equal(tap.wall,'side');
    assert.equal(tap.value,side.value);
  } else {
    assert.ok(r.items.some(it => it.wall === 'side' && it.hsegs.some(id => {
      const s = r.segments[id];
      return s.x1 < x && s.x2 > x && Math.abs((s.y1+s.y2)/2-y) < 160;
    })), 'side edge at the projected frame');
  }
}
