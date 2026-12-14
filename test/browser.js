// Run against the local static server. Playwright is a development-only prerequisite.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {chromium} = require('playwright');
const demo = {name:'wall.png', mimeType:'image/png', buffer:require('./make-png.js')};

async function test(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const url = process.argv[2] || 'http://127.0.0.1:8000/';
  await page.goto(new URL('styles.css',url).href);
  await page.evaluate(async () => {
    await caches.open('level-v9');
    await caches.open('unrelated-app');
  });
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const cachesAfter = await page.evaluate(() => caches.keys());
  assert.ok(!cachesAfter.includes('level-v9') && cachesAfter.includes('unrelated-app'));
  const load = async file => {
    await page.setInputFiles('#fileInput', file);
    await page.waitForFunction(() => document.querySelector('#results.active') && window.__levelApp.state()?.result);
  };
  const download = async selector => {
    const [file] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
    return fs.readFile(await file.path());
  };
  await load(demo);
  // Check the actual strokes on the preview and on the detached export canvas.
  const strokes = await page.evaluate(async () => {
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.stroke;
    const colors = [];
    proto.stroke = function (...args) {
      colors.push(this.strokeStyle);
      return original.apply(this,args);
    };
    try {
      const app = window.__levelApp;
      const edge = await app.tap(600,700);
      const normal = colors.slice();
      colors.length = 0;
      document.querySelector('#chkAllLines').click();
      return {segments:edge.segs.length, detected:app.state().det.segments.length,
        visible:normal.filter(c=>c === '#f5b041').length,
        guides:normal.filter(c=>c === '#ffffff').length,
        debug:colors.filter(c=>c.startsWith('rgba(79, 179, 255')).length};
    } finally {
      proto.stroke = original;
      document.querySelector('#chkAllLines').click();
    }
  });
  assert.ok(strokes.segments >= 2);
  assert.equal(strokes.visible,1);
  assert.equal(strokes.guides,1);
  assert.equal(strokes.debug,strokes.detected);
  await page.getByRole('button',{name:'Remove'}).click();
  await page.click('#btnScan');
  assert.match(await page.innerText('#summary'),/3 objects detected\s+1 off level · 1 uncertain · 1 level/);
  assert.equal(await page.locator('#itemList li').count(),3);
  const scan = page.locator('#itemList li').first();
  assert.match(await scan.innerText(),/1\.6\d°/);
  await scan.click();
  await page.fill('#adjust input','60');
  assert.match(await page.innerText('.mm'),/right ≈ 16\.[78] mm/);
  await page.evaluate(() => window.__levelApp.tap(770,395));
  assert.equal(await page.inputValue('#adjust input'),'60');
  assert.equal(await page.getAttribute('#reading','data-status'),'off');
  assert.equal(await page.innerText('#selList .deg'),await scan.locator('.deg').innerText());
  await page.selectOption('#refSelect','image');
  assert.equal(await page.getAttribute('#reading','data-status'),'uncertain');
  assert.equal(await page.locator('#adjust input').count(),0);
  await page.selectOption('#refSelect','auto');
  await page.evaluate(() => {
    const slider = document.querySelector('#tolRange');
    slider.value = '2.5';
    slider.dispatchEvent(new Event('input'));
  });
  assert.equal(await page.getAttribute('#reading','data-status'),'level');
  await page.evaluate(() => {
    const slider = document.querySelector('#tolRange');
    slider.value = '0.5';
    slider.dispatchEvent(new Event('input'));
    window.legend = [];
    window.exportStrokes = [];
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (!this.canvas.isConnected) window.exportStrokes.push(this.strokeStyle);
      return stroke.apply(this,args);
    };
    const proto = CanvasRenderingContext2D.prototype, original = proto.fillText;
    proto.fillText = function (str,...args) {
      if (!this.canvas.isConnected) window.legend.push(str);
      return original.call(this,str,...args);
    };
  });
  assert.equal(await page.locator('#itemList li').count(),3);
  const marked = await download('#btnSaveMarked');
  assert.equal(marked.readUInt16BE(0),0xffd8);
  assert.ok(!marked.includes('LevelByPhoto v2'));
  const legend = await page.evaluate(() => window.legend.join(' '));
  assert.match(legend,/A +Off level +\+1\.6/);
  assert.match(legend,/Uncertain/);
  const colors = await page.evaluate(() => window.exportStrokes);
  assert.equal(colors.filter(c=>c === '#f5b041').length,1, 'one shelf stroke');
  assert.equal(colors.filter(c=>c === '#ff5a4f').length,4, 'one frame even with both tap and scan');
  assert.equal(colors.filter(c=>c === '#2ecc71').length,4, 'four sides for the other frame');
  assert.equal(legend.match(/Off level/g).length,1);
  if (process.env.RESULT_SCREENSHOT) await page.screenshot({path:process.env.RESULT_SCREENSHOT});
  await page.click('#btnBack');
  console.log('Scan, tap, tolerance, width and annotated export passed');

  const abandoned = await page.evaluate(async () => {
    let resolve;
    const stream = document.createElement('canvas').captureStream();
    navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
    document.querySelector('#btnCamera').click();
    document.querySelector('#btnCamBack').click();
    resolve(stream);
    await Promise.resolve();
    return [document.querySelector('.active').id, document.querySelector('video').srcObject === null,
      stream.getTracks()[0].readyState];
  });
  assert.deepEqual(abandoned,['home',true,'ended']);
  await page.setViewportSize({width:844,height:390});
  await page.evaluate(() => {
    window.ImageCapture = undefined;
    window.__levelApp.settings.calSkipped = true;
    const c = document.createElement('canvas');
    c.width = 800; c.height = 600;
    const ctx = c.getContext('2d');
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(25);
    setInterval(() => {
      ctx.fillStyle='#eee'; ctx.fillRect(0,0,800,600);
      ctx.save(); ctx.translate(400,300); ctx.rotate(-.0035);
      ctx.fillStyle='black'; ctx.fillRect(-150,-5,300,10); ctx.restore();
      window.dispatchEvent(Object.assign(new Event('deviceorientation'),
        {beta:0, gamma:screen.orientation.angle === 90 ? -90 : 90}));
    },40);
  });
  const open = async () => {
    await page.click('#btnCamera');
    await page.waitForFunction(() => document.querySelector('video').readyState >= 2);
    await page.waitForTimeout(350);
  };
  await open();
  // A steady simulated phone with a known roll correction exercises both colors.
  for (const [offset, expected] of [[0,'--ok'],[1,'--bad'],[-1,'--bad'],[0.2,'--ok']]) {
    await page.evaluate(value => { window.__levelApp.settings.rollOffset = value; },offset);
    await page.waitForFunction(color => {
      const line = document.querySelector('#levelLine');
      const hex = getComputedStyle(line).getPropertyValue(color).trim();
      const rgb = hex.slice(1).match(/../g).map(pair => parseInt(pair,16));
      return getComputedStyle(line,'::before').borderTopColor === 'rgb(' + rgb.join(', ') + ')';
    },expected);
  }
  await page.evaluate(() => {
    window.__levelApp.settings.rollOffset = null;
    document.querySelector('#btnShutter').click();
    document.querySelector('#btnCamBack').click();
  });
  assert.equal(await page.locator('#home.active').count(),1);
  assert.ok(await page.evaluate(() => !document.querySelector('video').srcObject));
  await page.click('#btnSettings');
  await page.click('#btnCalibrate');
  await page.waitForFunction(() => document.querySelector('video').readyState >= 2);
  await page.waitForTimeout(350);
  // Hold a valid calibration result until after the user leaves.
  const cancelled = await page.evaluate(async () => {
    const app = window.__levelApp;
    const old = window.LevelCV.calibrateRoll;
    let calls = 0;
    window.LevelCV.calibrateRoll = () => { calls++; return {ok:true,offset:1}; };
    const canvas = Object.assign(document.createElement('canvas'), {width:800,height:600});
    const pending = app.calibrate(canvas,[0,1,0],26);
    document.querySelector('#btnCamBack').click();
    await pending;
    window.LevelCV.calibrateRoll = old;
    return [calls,app.settings.rollOffset,document.querySelector('.active').id];
  });
  assert.deepEqual(cancelled,[0,null,'settings']);
  await page.click('#btnSettingsBack');
  await open();
  assert.deepEqual(await page.evaluate(() => {
    const track = document.querySelector('video').srcObject.getTracks()[0];
    window.dispatchEvent(new Event('pagehide'));
    return [track.readyState,document.querySelector('.active').id];
  }),['ended','home']);
  console.log('Abandoned permission request, shutter, calibration and page exit passed');

  const read = () => page.evaluate(async () => {
    await window.__levelApp.tap(400,300);
    const s = window.__levelApp.state();
    return [s.calibrated,s.sensorOffset,s.moved,s.focalSource,document.querySelector('#reading').dataset.status];
  });
  let original;
  for (const offset of [null,0]) {
    await page.evaluate(v => { window.__levelApp.settings.rollOffset = v; },offset);
    await open();
    original = await download('#btnShutter');
    assert.ok(original.includes('LevelByPhoto v2'));
    await page.waitForFunction(() => document.querySelector('#results.active') && window.__levelApp.state().result);
    const before = await read();
    assert.equal(before[0],offset !== null);
    assert.equal(before[4],offset === null ? 'uncertain' : 'level');
    await page.click('#btnBack');
    await page.evaluate(() => { window.__levelApp.settings.rollOffset = 1.5; });
    await load({name:'capture.jpg',mimeType:'image/jpeg',buffer:original});
    assert.deepEqual(await read(),before);
    await page.click('#btnBack');
  }
  // Substitute the JPEG comment while leaving the encoded pixels unchanged.
  async function tagged(version, data) {
    const body = Buffer.from('LevelByPhoto v'+version+' '+JSON.stringify(data));
    const start = original.indexOf('LevelByPhoto v2')-4;
    const header = Buffer.from([255,254,0,0]);
    header.writeUInt16BE(body.length+2,2);
    const buffer = Buffer.concat([original.subarray(0,start),header,body,
      original.subarray(start+2+original.readUInt16BE(start+2))]);
    await load({name:'tagged.jpg',mimeType:'image/jpeg',buffer});
    const state = await read();
    await page.click('#btnBack');
    return state;
  }
  const meta = {g:[0,1,0], f35:28, ro:0, calibrated:true, moved:1.2, focalSource:'guess'};
  assert.deepEqual(await tagged(2,meta),[true,0,1.2,'guess','uncertain']);
  assert.equal((await tagged(1,{g:meta.g,f35:28,ro:0}))[0],false);
  assert.equal((await tagged(1,{g:meta.g,f35:28,ro:.6}))[1],.6);
  assert.equal((await tagged(2,{...meta,g:[2,0,0]}))[0],false);
  console.log('JPEG calibration, movement, legacy and invalid metadata passed');

  await page.context().setOffline(true);
  await page.reload();
  await load(demo);
  await page.click('#btnScan');
  assert.match(await page.innerText('#summary'),/1 off level/);
  assert.deepEqual(errors,[]);
  console.log('Offline reload and analysis passed');
}
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    await test(await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true}));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
