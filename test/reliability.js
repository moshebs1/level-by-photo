'use strict';
const assert = require('node:assert/strict');
const CV = require('../cv.js');
const {render} = require('./synth.js');
const W = 800, H = 600;
function scene(objects, options = {}) {
  const im = render({W, H, objects, ...options});
  const gray = CV.rgbaToGray(im.rgba, W, H);
  const det = CV.detectSegmentsGray(gray, W, H);
  const ref = {mode:'sensor', gravity:im.gravity};
  return {gray, det, ref, r:CV.analyze(det, ref, 26)};
}
const shelf = (y, tilt) => ({x:0, y, w:2.4, h:0.04, tilt, color:50});
const context = {reference:'sensor', refSigma:0.25, yawSigma:8, tolerance:0.5};
for (const t of [2,-2,0]) {
  const {gray,r} = scene([shelf(-0.72,t)]);
  assert.equal(r.wallKnown, false, 'one shelf cannot establish the wall angle');
  const tap = CV.selectFromTap(gray,W,H,r,400,156);
  assert.ok(Math.abs(tap.value - t) < 0.15);
  assert.equal(CV.evaluate(tap,context).status,'uncertain');
}
for (const [value, status] of [[0.1,'level'],[0.3,'level'],[0.46,'uncertain'],[0.6,'uncertain'],[0.7,'uncertain'],[1,'off'],[-1.6,'off'],[NaN,'uncertain']]) {
  assert.equal(CV.verdict(value,0.2,0.5),status);
}
assert.equal(CV.verdict(0.46,0.3,0.5),'uncertain');
assert.equal(CV.verdict(0,Infinity,0.5),'uncertain');
for (const yaw of [0,12]) {
  const {gray,r} = scene([shelf(-.9,0),shelf(.9,0)],{yaw});
  assert.ok(r.wallKnown);
  assert.ok(r.references.wall.length >= 2);
  const edge = r.items.find(it => it.isWallReference);
  assert.ok(edge);
  const s = r.segments[edge.hsegs[0]];
  const tap = CV.selectFromTap(gray,W,H,r,(s.x1+s.x2)/2,(s.y1+s.y2)/2);
  assert.equal(CV.evaluate(tap,context).status,'reference');
}
console.log('Reference independence and interval checks passed');
{
  const {r} = scene([shelf(-.9,0),shelf(.36,0),shelf(.9,0)]);
  assert.ok(r.references.wall.length >= 3);
  const independent = r.items.filter(it => it.measurementFrame);
  assert.equal(independent.length,3);
  assert.ok(independent.every(it => !it.referenceDependent && Math.abs(it.value) < 0.1));
}
{
  assert.equal(scene([shelf(-.9,1),shelf(0,1),shelf(.9,1)]).r.roomBias,null);
  const {r,gray,det,ref} = scene([{...shelf(-.9,1),x:-.45},shelf(0,1),{...shelf(.9,1),x:.45}]);
  assert.ok(Math.abs(r.roomBias-1) < 0.1);
  const corrected = CV.analyze(det,{...ref,rollFix:r.roomBias,roomFix:r.roomBias,roomIds:r.roomIds},26);
  const tap = CV.selectFromTap(gray,W,H,corrected,400,300);
  assert.equal(CV.evaluate(tap,context).status,'reference');
  assert.equal(scene([shelf(-.22,1),shelf(0,1),shelf(.22,1)]).r.roomBias,null);
}
{
  const {r,gray} = scene([{x:0,y:0,w:1.4,h:1.1,tilt:0,color:50,border:.05,inner:165},
    {x:0,y:0,w:.5,h:.45,tilt:2,color:30}]);
  const inner = CV.selectFromTap(gray,W,H,r,400,300);
  const outer = CV.selectFromTap(gray,W,H,r,400,300,inner.box);
  assert.ok(Math.abs(inner.value-2) < .15);
  assert.ok(Math.abs(outer.value) < .15);
  assert.notEqual(inner.key,outer.key);
}
{
  const {r,gray} = scene([{...shelf(0,1),color:185}],{noise:0});
  assert.equal(CV.selectFromTap(gray,W,H,r,400,300),null);
}
console.log('Independent remeasurement, room correction, nesting and low contrast passed');

// A cabinet lip with a short, slightly sloping shadow beneath it. The shadow
// lies entirely within the cabinet span and was included by the old grouping.
for (const vertical of [false,true]) {
  const kind = vertical ? 'v' : 'h';
  function segment(a, b, offset, slope = 0) {
    const length = Math.hypot(b-a,slope);
    return {kind, length, sigmaDeg:0.04,
      ...(vertical ? {x1:offset, y1:a, x2:offset+slope, y2:b}
                   : {x1:a, y1:offset, x2:b, y2:offset+slope})};
  }
  const segments = [segment(100,500,300),segment(105,493,304),
    segment(400,440,317,0.16),segment(112,495,309,6),segment(100,500,329)];
  const result = CV.analyze({width:W,height:H,segments},{mode:'sensor',gravity:[0,1,0]},26);
  const primary = result.items.find(it => [...it.hsegs,...it.vsegs].includes(0));
  assert.deepEqual([...primary.hsegs,...primary.vsegs],[0,1]);
  const tap = CV.selectFromTap(null,W,H,result,300,300);
  assert.equal(tap.key,primary.key);
  assert.deepEqual(tap.segs.map(s=>s.id),[0,1]);
  assert.ok(Math.abs(tap.value) < 0.001);
  assert.equal(result.segments.length,5);
}
console.log('Cabinet edges reject short and diverging neighbors');
