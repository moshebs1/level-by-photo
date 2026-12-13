const CV=require('../cv.js');const {render,subject}=require('./synth.js');
const assert = require('node:assert/strict');
for (const yaw of [0,10,20,-15]) for (const t of [0, 1.5]) {
  const im=render({W:1000,H:750,yaw,pitch:5,objects:[
    {x:-0.8,y:-0.9,w:0.6,h:0.45,tilt:0,color:40,border:0.04,inner:150},
    {x:0.8,y:0.9,w:1.2,h:0.04,tilt:0,color:60},
    {x:0,y:0,w:0.6,h:0.45,tilt:t,color:40}]});
  const r=CV.analyze(CV.detectSegments(im.rgba,1000,750),{mode:'sensor',gravity:im.gravity},26);
  const tilts=r.items.filter(i=>i.tilt!=null).map(i=>i.type[0]+i.tilt.toFixed(2));
  console.log('yaw',yaw,'center tilt',t,'| est yaw',r.wallYaw.toFixed(2),'|',tilts.join(' '));
  const frame = subject(im,r,{x:0,y:0,h:0.45});
  assert.ok(frame && Math.abs(frame.value - t) < 0.15, 'center frame tilt');
  assert.ok(r.wallKnown && Math.abs(r.wallYaw + yaw) < 1, 'wall orientation');
}
