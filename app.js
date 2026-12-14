/* Level by Photo: UI. All analysis runs on the device (cv.js, worker.js). */
(function () {
  'use strict';
  var CV = window.LevelCV;
  var $ = function (id) { return document.getElementById(id); };
  var DEG = Math.PI / 180;

  // ------------------------------------------------------------ settings
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem('lvl.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem('lvl.' + k, JSON.stringify(v)); } catch (e) {} }
  };
  var settings = {
    tol: store.get('tol', 0.5),
    focal: store.get('focal', 26),
    rollOffset: store.get('rollOffset', null), // degrees the tilt sensor reads off in roll (sensor minus true)
    calSkipped: store.get('calSkipped', false),
    autoSave: store.get('autoSave', true)
  };
  // How well true horizontal is known for each reference, one sigma, degrees.
  // Estimates: phone tilt sensors are typically within about a degree before calibration.
  var REF_SIGMA = { sensorCal: 0.25, sensorRaw: 0.8, room: 0.2, auto: 0.3, image: 2.0 };

  // ------------------------------------------------------------ screens
  function show(id) {
    document.querySelectorAll('.screen').forEach(function (s) { s.classList.toggle('active', s.id === id); });
  }

  // ------------------------------------------------------------ analysis engine
  // Heavy work runs in a worker, which also keeps the full-resolution pixels for taps.
  var engine = (function () {
    var w = null, dead = false, seq = 0, pending = {}, cur = null;
    function failAll(msg) { Object.keys(pending).forEach(function (k) { pending[k].rej(new Error(msg)); }); pending = {}; }
    function get() {
      if (w || dead) return w;
      try {
        w = new Worker('worker.js');
        w.onmessage = function (e) {
          var p = pending[e.data.id]; if (!p) return;
          delete pending[e.data.id];
          if (e.data.error) p.rej(new Error(e.data.error)); else p.res(e.data);
        };
        w.onerror = function () { dead = true; w = null; failAll('analysis worker failed'); };
      } catch (e) { dead = true; w = null; }
      return w;
    }
    function inline(msg) {
      if (msg.type === 'detect') {
        var gray = CV.rgbaToGray(msg.rgba, msg.width, msg.height);
        var det = CV.detectSegmentsGray(gray, msg.width, msg.height);
        if (msg.keep !== false) cur = { gray: gray, w: msg.width, h: msg.height, det: det };
        return { det: det };
      }
      if (!cur) throw new Error('no photo loaded');
      var res = CV.analyze(cur.det, msg.ref, msg.focal35);
      return { sel: CV.selectFromTap(cur.gray, cur.w, cur.h, res, msg.x, msg.y, msg.minBox || null) };
    }
    function call(msg, transfer) {
      var wk = get();
      msg.id = ++seq;
      return new Promise(function (res, rej) {
        if (wk) { pending[msg.id] = { res: res, rej: rej }; wk.postMessage(msg, transfer || []); }
        else setTimeout(function () { try { res(inline(msg)); } catch (e) { rej(e); } }, 30);
      });
    }
    return {
      detect: function (img, keep) {
        return call({ type: 'detect', rgba: img.data, width: img.width, height: img.height, keep: keep }, [img.data.buffer]).then(function (d) { return d.det; });
      },
      tap: function (x, y, ref, focal35, minBox) {
        return call({ type: 'tap', x: x, y: y, ref: ref, focal35: focal35, minBox: minBox || null }).then(function (d) { return d.sel; });
      }
    };
  })();

  // ------------------------------------------------------------ sensor
  var sensor = { readings: [], listening: false, available: false, onReading: null };
  function screenAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
    if (typeof window.orientation === 'number') return (window.orientation + 360) % 360;
    return 0;
  }
  function onOrientation(e) {
    if (e.beta == null || e.gamma == null) return;
    sensor.available = true;
    var now = performance.now();
    sensor.readings.push({ t: now, gd: CV.deviceGravity(e.beta, e.gamma) });
    while (sensor.readings.length && now - sensor.readings[0].t > 4000) sensor.readings.shift();
    if (sensor.onReading) sensor.onReading();
  }
  function startSensor(session) {
    if (sensor.listening) return Promise.resolve(true);
    var DOE = window.DeviceOrientationEvent;
    var p = (DOE && typeof DOE.requestPermission === 'function') ? DOE.requestPermission() : Promise.resolve('granted');
    return p.then(function (st) {
      if (session !== cam.session || st !== 'granted') return false;
      window.addEventListener('deviceorientation', onOrientation);
      sensor.listening = true;
      return true;
    }).catch(function () { return false; });
  }
  // Mean gravity (camera coordinates) between two moments, and how much the phone moved
  // in that time (largest deviation from the mean, degrees).
  function gravityBetween(t0, t1) {
    var list = sensor.readings.filter(function (r) { return r.t >= t0 && r.t <= t1; });
    if (!list.length) {
      var last = sensor.readings[sensor.readings.length - 1];
      if (!last || t1 - last.t > 600) return null;
      list = [last];
    }
    var m = [0, 0, 0];
    list.forEach(function (r) { m[0] += r.gd[0]; m[1] += r.gd[1]; m[2] += r.gd[2]; });
    var l = Math.hypot(m[0], m[1], m[2]) || 1; m = [m[0] / l, m[1] / l, m[2] / l];
    var spread = 0;
    list.forEach(function (r) {
      var d = Math.max(-1, Math.min(1, r.gd[0] * m[0] + r.gd[1] * m[1] + r.gd[2] * m[2]));
      spread = Math.max(spread, Math.acos(d) / DEG);
    });
    return { g: CV.deviceToCamera(m, screenAngle()), spread: spread, n: list.length };
  }
  function gravityNow(ms) { var now = performance.now(); return gravityBetween(now - ms, now); }

  // ------------------------------------------------------------ camera
  var cam = { session: 0, stream: null, mode: 'shoot', from: 'home', busy: false, lineY: 0.5 };
  function setCamMode(mode) {
    cam.mode = mode;
    $('btnCamSkip').classList.toggle('hidden', !(mode === 'calib' && cam.from === 'home'));
    $('camSpacer').classList.toggle('hidden', mode === 'calib' && cam.from === 'home');
    $('calDialog').classList.add('hidden');
    updateHud();
  }
  function openCamera(mode, from) {
    closeCamera();
    var session = cam.session;
    startSensor(session); // must be called from the tap for iOS permission
    cam.from = from || 'home';
    show('camera');
    setCamMode(mode);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      closeCamera();
      alertish('This device does not allow camera access here. Use Choose photo instead.');
      show(cam.from); return;
    }
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
    }).then(function (s) {
      if (session !== cam.session) {
        s.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      cam.stream = s; $('video').srcObject = s;
      sensor.onReading = updateHud;
      // nothing to calibrate on a device without a tilt sensor
      setTimeout(function () { if (cam.stream === s && cam.mode === 'calib' && cam.from === 'home' && !sensor.available) setCamMode('shoot'); }, 1500);
    }).catch(function (err) {
      if (session !== cam.session) return;
      closeCamera();
      alertish('Camera not available (' + (err && err.name || err) + '). Use Choose photo instead.');
      show(cam.from);
    });
  }
  function closeCamera() {
    cam.session++;
    window.removeEventListener('deviceorientation', onOrientation);
    sensor.listening = sensor.available = false;
    sensor.readings = [];
    sensor.onReading = null;
    $('video').srcObject = null;
    $('levelLine').classList.remove('ok');
    $('levelLine').style.transform = '';
    $('btnCamSkip').disabled = false;
    if (cam.stream) cam.stream.getTracks().forEach(function (t) { t.stop(); });
    cam.stream = null; cam.busy = false;
    $('btnShutter').classList.remove('wait');
  }
  function leaveCamera() {
    if (!$('camera').classList.contains('active')) return;
    closeCamera();
    show(cam.from);
  }
  window.addEventListener('pagehide', leaveCamera);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) leaveCamera();
  });
  function updateHud() {
    var line = $('levelLine'), hint = $('camHint');
    line.style.top = (cam.lineY * 100).toFixed(1) + '%';
    var now = gravityNow(250);
    if (cam.busy) return;
    if (!now) {
      $('rollReadout').textContent = 'Roll –'; $('pitchReadout').textContent = 'Aim –';
      hint.textContent = cam.mode === 'calib' ? 'Fill the screen with a door frame and take the photo' : 'No tilt sensor reading yet. Hold the phone as level as you can.';
      return;
    }
    var rp = CV.rollPitch(now.g), roll = rp.roll - (settings.rollOffset || 0);
    var okRoll = Math.abs(roll) < 0.3, okPitch = Math.abs(rp.pitch) < 8;
    $('rollReadout').textContent = 'Roll ' + Math.abs(roll).toFixed(1) + '°';
    $('rollReadout').classList.toggle('ok', okRoll);
    $('pitchReadout').textContent = (rp.pitch >= 0 ? 'Aim up ' : 'Aim down ') + Math.abs(rp.pitch).toFixed(0) + '°';
    $('pitchReadout').classList.toggle('ok', okPitch);
    // Rotate the guide using the current sensor estimate.
    line.style.transform = 'rotate(' + roll.toFixed(2) + 'deg)';
    line.classList.toggle('ok', okRoll);
    if (cam.mode === 'calib') hint.textContent = 'One-time setup: stand in front of a door, fit both sides of the frame on screen from top to bottom, and take the photo';
    else hint.textContent = Math.abs(rp.pitch) > 15 ? 'Aimed steeply ' + (rp.pitch > 0 ? 'up' : 'down') + '. Readings are more precise aiming straight at the wall.'
      : okRoll ? 'Phone level. Drag the green line onto an edge to compare.'
      : 'Rotate the phone until the red line turns green.';
  }
  // Wait until the phone stops moving (or give up after 1.5 s) so the sensor reading and
  // the picture belong to the same moment.
  function waitSteady(session) {
    return new Promise(function (res) {
      if (!sensor.available) return res(true);
      var t0 = performance.now();
      (function poll() {
        if (session !== cam.session) return res(false);
        var g = gravityNow(300), now = performance.now();
        if (g && g.n >= 3 && g.spread < 0.15) return res(true);
        if (now - t0 > 1500) return res(false);
        setTimeout(poll, 60);
      })();
    });
  }
  function videoFrame() {
    var v = $('video');
    if (!v.videoWidth) return null;
    var c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    return c;
  }
  // A full-resolution still from the camera when the browser offers it, otherwise the
  // preview frame. Resolves { source, blob?, focal35, focalSource, t0, t1 }.
  function takeStill(session) {
    if (session !== cam.session) return null;
    var v = $('video'), t0 = performance.now();
    var fallback = function () {
      var c = videoFrame();
      // video streams are usually cropped 16:9 from the sensor: slightly longer focal length
      return c ? { source: c, focal35: settings.focal + 2, focalSource: 'guess', t0: t0 - 120, t1: performance.now() } : null;
    };
    var track = cam.stream && cam.stream.getVideoTracks()[0];
    if (!window.ImageCapture || !track || !window.createImageBitmap) return Promise.resolve(fallback());
    var frameNow = fallback(); // taken at once, in case the still fails or comes out turned
    var timeout = new Promise(function (res) { setTimeout(function () { res(null); }, 4000); });
    var still = new ImageCapture(track).takePhoto().then(function (blob) {
      if (session !== cam.session) return null;
      var t1 = performance.now();
      return Promise.all([createImageBitmap(blob, { imageOrientation: 'from-image' }), blob.arrayBuffer()]).then(function (a) {
        var bmp = a[0];
        var samePose = (bmp.height > bmp.width) === (v.videoHeight > v.videoWidth);
        if (session !== cam.session || !samePose || bmp.width * bmp.height <= v.videoWidth * v.videoHeight) {
          bmp.close(); return null;
        }
        var f = readFocal35(a[1]);
        return { source: bmp, blob: /jpeg/.test(blob.type) ? blob : null, focal35: f || settings.focal, focalSource: f ? 'photo' : 'guess', t0: t0, t1: t1 };
      });
    }).catch(function () { return null; });
    return Promise.race([still, timeout]).then(function (r) { return r || frameNow; });
  }
  function shutter() {
    if (cam.busy || !cam.stream) return;
    cam.busy = true;
    $('btnShutter').classList.add('wait');
    $('camHint').textContent = 'Hold still…';
    var mode = cam.mode, session = cam.session;
    $('btnCamSkip').disabled = true;
    waitSteady(session).then(function () { return takeStill(session); }).then(function (shot) {
      if (session !== cam.session) return;
      $('btnShutter').classList.remove('wait');
      if (!shot) throw new Error('Camera is still starting. Try again.');
      var gr = gravityBetween(shot.t0, shot.t1), v = $('video');
      var portraitScreen = window.innerHeight > window.innerWidth, portraitFrame = v.videoHeight > v.videoWidth;
      shot.sensorNote = '';
      if (gr && portraitScreen !== portraitFrame) { gr = null; shot.sensorNote = 'The camera picture was turned relative to the screen, so the tilt sensor was not used.'; }
      shot.gravity = gr ? gr.g : null;
      shot.moved = gr ? gr.spread : 0;
      if (mode === 'calib') return runCalibration(shot, session);
      closeCamera();
      startAnalysis(shot.source, { gravity: shot.gravity, focal35: shot.focal35, focalSource: shot.focalSource, sensorNote: shot.sensorNote,
        moved: shot.moved, original: shot.source, blob: shot.blob || null, sensorOffset: settings.rollOffset });
      if (settings.autoSave) savePhoto();
    }).catch(function (err) {
      if (session !== cam.session) return;
      cam.busy = false;
      $('btnShutter').classList.remove('wait');
      $('btnCamSkip').disabled = false;
      alertish('Capture failed. ' + err.message);
      updateHud();
    });
  }

  // ------------------------------------------------------------ calibration
  // One photo of a door frame: its long plumb lines against the sensor's idea of "down".
  function calDialog(text, ok) {
    $('calDialogText').textContent = text;
    $('btnCalDone').textContent = ok ? 'Continue' : (cam.from === 'home' ? 'Skip for now' : 'Close');
    $('btnCalDone').dataset.ok = ok ? '1' : '';
    $('calDialog').classList.remove('hidden');
  }
  function runCalibration(shot, session) {
    if (session == null) session = cam.session;
    if (!shot.gravity) return calDialog(shot.sensorNote || 'No tilt sensor reading on this device, so there is nothing to calibrate.', false);
    if (shot.moved > 0.3) return calDialog('The phone moved while the photo was taken. Try again and hold still.', false);
    var src = shot.source, sw = src.width, sh = src.height, s = Math.min(1, 2400 / Math.max(sw, sh));
    var c = document.createElement('canvas');
    c.width = Math.round(sw * s); c.height = Math.round(sh * s);
    var ctx = c.getContext('2d'); ctx.drawImage(src, 0, 0, c.width, c.height);
    $('camHint').textContent = 'Reading the door frame…';
    return engine.detect(ctx.getImageData(0, 0, c.width, c.height), false).then(function (det) {
      if (session !== cam.session) return;
      var r = CV.calibrateRoll(det, shot.gravity, shot.focal35);
      if (r.ok) {
        settings.rollOffset = r.offset; store.set('rollOffset', r.offset);
        calDialog('Done. Your phone\'s tilt sensor reads ' + Math.abs(r.offset).toFixed(2) + '° off. Every photo is now corrected for that.', true);
      } else calDialog({
        'no-lines': 'Could not see two long upright lines. Fill the screen with a door frame so both sides run from near the top to near the bottom, then try again.',
        'disagree': 'The upright lines in that photo do not agree with each other. Try another door frame, from straight in front.',
        'implausible': 'The door frame and the sensor differ by more than 4°, which is more than a sensor error. Hold the phone upright facing the door and try again.'
      }[r.reason], false);
      renderCal();
    }).catch(function (e) { if (session === cam.session) calDialog('Could not read that photo (' + e.message + ').', false); });
  }
  function calFinish() {
    if (!$('btnCalDone').dataset.ok && cam.from === 'home') { settings.calSkipped = true; store.set('calSkipped', true); }
    cam.busy = false; $('btnCamSkip').disabled = false;
    if (cam.from === 'settings') { closeCamera(); show('settings'); }
    else setCamMode('shoot');
  }
  function renderCal() {
    var has = settings.rollOffset != null;
    $('calStatus').textContent = has ? 'Calibrated. The sensor reads ' + Math.abs(settings.rollOffset).toFixed(2) + '° off and photos are corrected for it.'
      : 'Not calibrated. Until you calibrate, readings that use the tilt sensor are shown with a wider ± range.';
    $('calHome').textContent = has ? 'Tilt sensor calibrated.' : '';
  }

  // ------------------------------------------------------------ file input
  function onFile(file) {
    if (!file) return;
    file.arrayBuffer().then(function (buf) {
      var tag = readLevelTag(buf);
      var f35 = tag && tag.f35 || readFocal35(buf);
      var make = window.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return loadImg(file); }) : loadImg(file);
      return make.then(function (bmp) {
        startAnalysis(bmp, { gravity: tag ? tag.g : null, focal35: f35 || settings.focal,
          focalSource: tag ? tag.focalSource : (f35 ? 'photo' : 'guess'), moved: tag ? tag.moved : 0, original: bmp,
          blob: /jpeg/.test(file.type) ? file : null, sensorOffset: tag ? tag.ro : null });
      });
    }).catch(function (e) { alertish('Could not open that photo: ' + e.message); });
  }
  function loadImg(file) {
    return new Promise(function (res, rej) {
      var img = new Image(); img.onload = function () { res(img); }; img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }

  // ------------------------------------------------------------ saving
  // Photos saved by the app carry the capture's gravity vector, focal length and sensor
  // correction in a JPEG comment (COM) segment, so re-opening them reproduces the reading.
  var TAG = 'LevelByPhoto v2 ', LEGACY_TAG = 'LevelByPhoto v1 ';
  function parseMetadata(txt) {
    var legacy = txt.indexOf(LEGACY_TAG) === 0;
    var o = JSON.parse(txt.slice(TAG.length));
    if (!o || !Number.isFinite(o.f35) || o.f35 <= 5 || o.f35 >= 400) return null;
    if (o.g !== null && (!Array.isArray(o.g) || o.g.length !== 3 || !o.g.every(Number.isFinite) ||
        Math.abs(Math.hypot(o.g[0], o.g[1], o.g[2]) - 1) > 0.01)) return null;
    if (o.ro != null && (!Number.isFinite(o.ro) || Math.abs(o.ro) > 4)) return null;
    if (legacy) {
      // v1 used 0 for both missing and genuine zero calibration.
      return {g:o.g, f35:o.f35, ro:o.g && o.ro || null, moved:0, focalSource:'guess'};
    }
    if (typeof o.calibrated !== 'boolean' || (o.calibrated ? (!o.g || o.ro == null) : o.ro !== null) ||
        !Number.isFinite(o.moved) || o.moved < 0 || o.moved > 180 ||
        (o.focalSource !== 'photo' && o.focalSource !== 'guess')) return null;
    return {g:o.g, f35:o.f35, ro:o.ro, moved:o.moved, focalSource:o.focalSource};
  }
  function readLevelTag(buf) {
    try {
      var d = new DataView(buf), off = 2;
      if (d.getUint16(0) !== 0xFFD8) return null;
      while (off + 4 < d.byteLength) {
        var marker = d.getUint16(off), len = d.getUint16(off + 2);
        if (marker === 0xFFFE) {
          var txt = new TextDecoder().decode(new Uint8Array(buf, off + 4, len - 2));
          if (txt.indexOf(TAG) === 0 || txt.indexOf(LEGACY_TAG) === 0) return parseMetadata(txt);
        }
        if (marker === 0xFFDA || (marker & 0xFF00) !== 0xFF00) break;
        off += 2 + len;
      }
    } catch (e) {}
    return null;
  }
  function addLevelTag(blob, info) {
    return blob.arrayBuffer().then(function (buf) {
      var body = new TextEncoder().encode(TAG + JSON.stringify(info));
      var seg = new Uint8Array(4 + body.length);
      seg[0] = 0xFF; seg[1] = 0xFE; seg[2] = (body.length + 2) >> 8; seg[3] = (body.length + 2) & 255;
      seg.set(body, 4);
      // after the leading APPn segments, so camera info (EXIF) stays where readers expect it
      var d = new DataView(buf), at = 2;
      try {
        while (at + 4 < d.byteLength) {
          var mk = d.getUint16(at);
          if (mk < 0xFFE0 || mk > 0xFFEF) break;
          at += 2 + d.getUint16(at + 2);
        }
        if (at >= d.byteLength) at = 2;
      } catch (e) { at = 2; }
      var src = new Uint8Array(buf);
      return new Blob([src.slice(0, at), seg, src.slice(at)], { type: 'image/jpeg' });
    });
  }
  function stamp() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function deliver(blob, name) {
    var isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var file = new File([blob], name, { type: 'image/jpeg' });
    if (isIOS && navigator.canShare && navigator.canShare({ files: [file] })) {
      // iOS: the share sheet has "Save Image", which puts it in Photos
      return navigator.share({ files: [file] }).catch(function () {});
    }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
    toast('Saved ' + name);
  }
  function canvasOf(src) {
    if (src instanceof HTMLCanvasElement) return src;
    var c = document.createElement('canvas');
    c.width = src.naturalWidth || src.width; c.height = src.naturalHeight || src.height;
    c.getContext('2d').drawImage(src, 0, 0); return c;
  }
  function savePhoto() {
    if (!state) return;
    var calibrated = !!state.gravity && state.calibrated;
    var info = { g: state.gravity, f35: state.focal35, focalSource: state.focalSource,
      calibrated: calibrated, ro: calibrated ? state.sensorOffset : null, moved: state.moved };
    var name = 'level_' + stamp() + '.jpg';
    var put = function (blob) {
      if (!blob) return alertish('Could not encode this photo.');
      addLevelTag(blob, info).then(function (b) { deliver(b, name); })
        .catch(function () { alertish('Could not save this photo.'); });
    };
    if (state.blob) put(state.blob); // the camera's own JPEG, untouched
    else canvasOf(state.original || state.canvas).toBlob(put, 'image/jpeg', 0.95);
  }
  function saveMarked() {
    if (!state || !state.result) return;
    var c = document.createElement('canvas');
    c.width = state.w; c.height = state.h;
    var unit = Math.max(1, Math.max(state.w, state.h) / 700); // lines and badges readable at full size
    var rows = drawTo(c, 1, 0, 0, unit);
    var ctx = c.getContext('2d');
    var lines = rows.map(function (r) {
      var m = measure(r.item);
      return { t: r.label + '  ' + statusLabel(r.item, m) + '  ' + fmtDeg(m.value) + ' ±' +
        m.uncertainty.toFixed(1) + '°', c: COLORS[m.status] };
    });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var fs = 14 * unit, pad = 8 * unit;
    ctx.font = 'bold ' + fs + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    var bw = 0; lines.forEach(function (l) { bw = Math.max(bw, ctx.measureText(l.t).width); });
    var boxH = pad * 2 + lines.length * fs * 1.3, top = c.height - boxH;
    if (lines.length) { ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(0, top, bw + 2 * pad, boxH); }
    lines.forEach(function (l, i) { ctx.fillStyle = l.c; ctx.fillText(l.t, pad, top + pad + i * fs * 1.3); });
    c.toBlob(function (blob) { deliver(blob, 'level_' + stamp() + '_marked.jpg'); }, 'image/jpeg', 0.92);
  }
  var toastMsg = '';
  function toast(msg) {
    toastMsg = msg; renderNotes();
    setTimeout(function () { if (toastMsg === msg) { toastMsg = ''; renderNotes(); } }, 3500);
  }

  // Minimal EXIF reader: FocalLengthIn35mmFilm (tag 0xA405).
  function readFocal35(buf) {
    try {
      var d = new DataView(buf);
      if (d.getUint16(0) !== 0xFFD8) return null;
      var off = 2;
      while (off + 4 < d.byteLength) {
        var marker = d.getUint16(off), len = d.getUint16(off + 2);
        if (marker === 0xFFE1 && d.getUint32(off + 4) === 0x45786966) {
          var t = off + 10, le = d.getUint16(t) === 0x4949;
          var u16 = function (p) { return d.getUint16(p, le); }, u32 = function (p) { return d.getUint32(p, le); };
          var findTag = function (ifd, tag) {
            var n = u16(t + ifd);
            for (var i = 0; i < n; i++) {
              var e = t + ifd + 2 + i * 12;
              if (u16(e) === tag) return e;
            }
            return -1;
          };
          var exifPtr = findTag(u32(t + 4), 0x8769);
          if (exifPtr < 0) return null;
          var e2 = findTag(u32(exifPtr + 8), 0xA405);
          if (e2 < 0) return null;
          var v = u16(e2 + 8);
          return v > 5 && v < 400 ? v : null;
        }
        if ((marker & 0xFF00) !== 0xFF00) break;
        off += 2 + len;
      }
    } catch (e) {}
    return null;
  }

  // ------------------------------------------------------------ analysis
  var state = null, jobId = 0;
  var MAX_SIDE = 4096; // measure on (close to) the camera's own pixels

  function startAnalysis(source, meta) {
    var sw = source.videoWidth || source.naturalWidth || source.width, sh = source.videoHeight || source.naturalHeight || source.height;
    var s = Math.min(1, MAX_SIDE / Math.max(sw, sh));
    var c = document.createElement('canvas');
    c.width = Math.round(sw * s); c.height = Math.round(sh * s);
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, c.width, c.height);
    state = {
      canvas: c, w: c.width, h: c.height, det: null, gravity: meta.gravity || null, focal35: meta.focal35,
      focalSource: meta.focalSource, sensorNote: meta.sensorNote || '', moved: meta.moved || 0,
      sensorOffset: meta.sensorOffset == null ? 0 : meta.sensorOffset, calibrated: meta.sensorOffset != null,
      original: meta.original || null, blob: meta.blob || null,
      result: null, selections: [], active: -1, scan: false, scanSel: -1, manual: null,
      nextKey: 0, roomIds: [], showAll: false, showHidden: false, limit: 8, rollFix: 0, ref: meta.gravity ? 'sensor' : 'auto', widths: {}
    };
    $('refSelect').querySelector('option[value=sensor]').disabled = !meta.gravity;
    $('refSelect').value = state.ref;
    $('btnMeasure').classList.remove('on'); $('btnScan').classList.remove('on');
    $('chkAllLines').checked = false;
    $('manualReadout').classList.add('hidden');
    $('reading').classList.add('hidden');
    focusReading();
    $('selList').innerHTML = ''; $('itemList').innerHTML = ''; $('summary').textContent = ''; $('refNote').textContent = '';
    $('scanBlock').classList.add('hidden'); $('biasBox').classList.add('hidden'); $('tapHint').classList.add('hidden');
    toastMsg = '';
    busy('Reading the photo…');
    show('results');
    var stageEl = $('stage');
    stageEl.style.height = Math.round(Math.min(window.innerHeight * 0.58, stageEl.clientWidth * c.height / c.width)) + 'px';
    requestAnimationFrame(function () { sizeView(); draw(); });

    var id = ++jobId, st = state;
    return engine.detect(ctx.getImageData(0, 0, c.width, c.height), true).then(function (det) {
      if (id !== jobId) return;
      st.det = det;
      busy(null);
      recompute();
    }).catch(function (e) { if (id === jobId) { busy(null); alertish('Analysis failed: ' + e.message); } });
  }
  var busyTimer = 0;
  function busy(text, delay) {
    clearTimeout(busyTimer);
    if (!text) { $('busy').classList.add('hidden'); return; }
    var on = function () { $('busyText').textContent = text; $('busy').classList.remove('hidden'); };
    if (delay) busyTimer = setTimeout(on, delay); else on();
  }

  // The reference handed to the analysis: which "down" to use plus roll corrections
  // (sensor calibration, and the optional correction from the room's own long lines).
  function currentRef() {
    var useSensor = state.ref === 'sensor' && state.gravity;
    var ref = useSensor ? { mode: 'sensor', gravity: state.gravity } : { mode: state.ref === 'sensor' ? 'auto' : state.ref };
    ref.roomIds = state.roomIds || [];
    ref.roomFix = state.rollFix || 0;
    ref.rollFix = (useSensor ? state.sensorOffset || 0 : 0) + ref.roomFix;
    return ref;
  }
  function recompute() {
    if (!state || !state.det) return;
    var r = state.result = CV.analyze(state.det, currentRef(), state.focal35);
    r.items.forEach(function (it) {
      it.segs = it.hsegs.concat(it.vsegs).map(function (id) { return r.segments[id]; });
    });
    state.selections.forEach(function (e) { e.sel = CV.resolveSelection(e.sel, r); });
    state.scanSel = -1;
    renderPanel();
    draw();
  }

  // ------------------------------------------------------------ verdicts
  function fmtDeg(v) { return Math.abs(v) < 0.005 ? '0.00°' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(2) + '°'; }
  var COLORS = { level: '#2ecc71', uncertain: '#f5b041', off: '#ff5a4f', reference: '#8fa1b3' };
  var labels = { level: 'Level', uncertain: 'Uncertain', off: 'Off level', reference: 'Reference' };
  function measure(it) {
    var r = state.result, sigma = REF_SIGMA[r.reference];
    if (r.reference === 'sensor') sigma = Math.hypot(state.calibrated ? REF_SIGMA.sensorCal : REF_SIGMA.sensorRaw, state.moved);
    if (state.rollFix) sigma = Math.hypot(REF_SIGMA.room, state.moved);
    return CV.evaluate(it, {refSigma: sigma, yawSigma: r.yawSigma, reference: r.reference, tolerance: settings.tol});
  }
  function statusLabel(it, m) {
    if (it.type === 'vertical' && m.status === 'level') return 'Plumb';
    if (it.type === 'vertical' && m.status === 'off') return 'Off plumb';
    return labels[m.status];
  }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function advice(it, m) {
    if (m.status === 'reference') return 'Used as a reference. Include another independent reference to check it.';
    if (m.status === 'level') return 'Within your ±' + settings.tol.toFixed(1) + '° tolerance.';
    if (m.status === 'off') {
      if (it.type === 'vertical') return 'Top leans ' + (m.value > 0 ? 'right' : 'left') + '.';
      return m.value > 0 ? '↓ Lower the right side or raise the left.' : '↓ Lower the left side or raise the right.';
    }
    switch (m.reasons[0]) {
      case 'invalid': return 'No reliable angle. Try another edge.';
      case 'persp': return 'Perspective may change this reading. Stand directly in front at the same height.';
      case 'dis': return 'The sides disagree. Tap a clearer edge or check by hand.';
      case 'fit': return 'Get closer or improve the lighting to sharpen the edge.';
      default:
        if (m.reference === 'image') return 'Include a door frame or take the photo in the app to establish level.';
        if (state.moved > 0.3) return 'The phone moved. Hold still and retake the photo.';
        if (m.reference === 'sensor' && !state.calibrated) return 'Calibrate with an upright door frame in Settings.';
        return 'The estimated range overlaps your tolerance. Check again from closer up.';
    }
  }
  function isHidden(it) { return it.type === 'vertical' || it.referenceDependent; }
  function scanItems() {
    var minW = Math.hypot(state.w, state.h) * 0.06;
    var rank = {off:0, uncertain:1, level:2, reference:3};
    var refined = new Map();
    state.selections.forEach(function (e) { if (e.sel.key) refined.set(e.sel.key, e.sel); });
    return state.result.items.filter(function (it) {
      return (it.type === 'rect' || it.weight >= minW) && it.value != null;
    }).map(function (it) { return refined.get(it.key) || it; })
      .map(function (it) { return { item: it, rank: rank[measure(it).status] }; })
      .sort(function (a,b) { return a.rank - b.rank; })
      .map(function (entry) { return entry.item; });
  }
  function shownScan(items) {
    var all = items || scanItems();
    var out = all.filter(function (it) { return !isHidden(it); }).slice(0, state.limit);
    if (state.showHidden) out = out.concat(all.filter(isHidden));
    var number = 0;
    out.forEach(function (it) {
      var tapped = state.selections.findIndex(function (e) { return e.sel === it; });
      it._label = tapped >= 0 ? letter(tapped) : ++number;
    });
    return out;
  }
  function letter(i) { return String.fromCharCode(65 + i % 26); }
  function typeName(it) {
    var base = it.type === 'rect' ? 'Frame' : it.type === 'edge' ? 'Edge' : 'Upright';
    if (it.selected && it.type === 'rect' && it.sidesFound < 4) base += ' (one side hidden)';
    return it.wall === 'side' ? base + ' (side wall)' : base;
  }
  function row(label, it, m, isSel) {
    var st = m.status;
    var li = document.createElement('li');
    li.dataset.status = st;
    if (isSel) li.className = 'sel';
    li.innerHTML =
      '<span class="badge b-' + st + '">' + label + '</span>' +
      '<span class="name"></span>' +
      '<span class="deg c-' + st + '">' + fmtDeg(m.value) + '<span class="pm">±' + m.uncertainty.toFixed(1) + '°</span></span>' +
      '<span class="desc"></span>';
    li.querySelector('.name').textContent = typeName(it);
    li.querySelector('.desc').textContent = statusLabel(it, m) + ' · ' + advice(it, m);
    return li;
  }
  function widthHelper(li, key, v) {
    var fix = document.createElement('span');
    fix.className = 'fix';
    fix.innerHTML = 'Width <input aria-label="Object width in centimeters" min="0" step="any" type="number" inputmode="decimal" placeholder="cm"> cm <span class="mm"></span>';
    var inp = fix.querySelector('input'), out = fix.querySelector('.mm');
    inp.value = state.widths[key] || '';
    var upd = function () {
      var cm = parseFloat(inp.value); state.widths[key] = inp.value;
      out.textContent = Number.isFinite(cm) && cm > 0 ? 'Lower ' + (v > 0 ? 'right' : 'left') + ' ≈ ' + (cm * 10 * Math.tan(Math.abs(v) * DEG)).toFixed(1) + ' mm' : '';
    };
    inp.addEventListener('input', upd); inp.addEventListener('click', function (e) { e.stopPropagation(); });
    upd();
    li.appendChild(fix);
  }
  function showReading(it, key, label) {
    var card = $('reading'), m = measure(it);
    card.classList.remove('hidden');
    card.dataset.status = m.status;
    $('readingTitle').textContent = label + ' · ' + typeName(it);
    $('readingAngle').className = 'c-' + m.status;
    $('readingAngle').textContent = (Number.isFinite(m.value) ? Math.abs(m.value).toFixed(1) + '° ' : '') + statusLabel(it,m);
    $('readingAdvice').textContent = advice(it,m);
    $('readingRange').textContent = 'Estimated uncertainty ±' + m.uncertainty.toFixed(1) + '°';
    $('readingDetail').textContent = 'Signed angle ' + fmtDeg(m.value) + ' · tolerance ±' + m.tolerance.toFixed(1) + '°';
    $('adjust').replaceChildren();
    if (m.recommendation) widthHelper($('adjust'), key, m.value);
  }
  function focusReading() {
    document.querySelector('#results .panel').scrollTop = 0;
    $('readingDetails').open = false;
  }
  function chip(text, fn) {
    var b = document.createElement('button'); b.className = 'chip'; b.textContent = text;
    b.addEventListener('click', function (e) { e.stopPropagation(); fn(); });
    return b;
  }

  function renderNotes() {
    if (!state || !state.result) { $('refNote').textContent = toastMsg; return; }
    var r = state.result, notes = [];
    var refNames = { sensor: 'phone tilt sensor', auto: 'door frames and wall corners', image: 'edges of the photo' };
    if (toastMsg) notes.push(toastMsg);
    if (r.reference !== state.ref) notes.push('Using ' + refNames[r.reference] + '.');
    if (r.note) notes.push(r.note + '.');
    if (r.reference === 'sensor') notes.push(state.calibrated ? 'Sensor calibration applied.' : 'Tilt sensor not calibrated.');
    if (r.reference !== 'image') notes.push('Camera roll ' + Math.abs(r.roll).toFixed(1) + '°, aim ' + (r.pitch >= 0 ? 'up ' : 'down ') + Math.abs(r.pitch).toFixed(0) + '°.');
    if (r.reference !== 'image' && Math.abs(r.pitch) > 15) notes.push('The phone was aimed steeply ' + (r.pitch > 0 ? 'up' : 'down') + ', which widens the ± range. Aim straight at the wall when you can.');
    if (r.wallKnown && Math.abs(r.wallYaw) > 30) notes.push('The photo was taken from well to the side of the wall. Standing in front gives a tighter reading.');
    if (r.reference === 'sensor' && state.moved > 0.3) notes.push('The phone moved about ' + state.moved.toFixed(1) + '° while the photo was taken.');
    if (state.sensorNote) notes.push(state.sensorNote);
    if (r.reference === 'image') notes.push('This assumes the phone was held perfectly level.');
    $('refNote').textContent = notes.join(' ');
  }

  function renderPanel() {
    var r = state.result; if (!r) return;
    renderNotes();
    // Optional correction relative to separated room features.
    var bb = $('biasBox');
    $('btnBiasKeep').classList.add('hidden');
    if (state.rollFix) {
      $('biasText').textContent = 'Corrected by ' + Math.abs(state.rollFix).toFixed(1) + '° so the room\'s long lines (ceiling, floor, furniture) are level. Everything is measured against that.';
      $('btnBias').textContent = 'Undo';
      $('btnBiasKeep').classList.toggle('hidden', r.reference !== 'sensor');
      bb.classList.remove('hidden');
    } else if (r.roomBias != null) {
      $('biasText').textContent = 'Several long lines lean about ' + Math.abs(r.roomBias).toFixed(1) +
        '° the same way. Only correct for this if you know these features are level.';
      $('btnBias').textContent = 'Correct using the room';
      bb.classList.remove('hidden');
    } else bb.classList.add('hidden');

    $('reading').classList.add('hidden');
    // what the user tapped
    var sl = $('selList'); sl.innerHTML = '';
    state.selections.forEach(function (e, idx) {
      var it = e.sel, m = measure(it), on = state.active === idx;
      var li = row(letter(idx), it, m, on);
      if (on) {
        if (!state.manual) showReading(it, it.key || e.key, letter(idx));
        var acts = document.createElement('span'); acts.className = 'acts';
        if (it.type === 'rect') acts.appendChild(chip('Pick a bigger box', function () { doTap(e.tap[0], e.tap[1], it.box, idx); }));
        acts.appendChild(chip('Remove', function () {
          state.selections.splice(idx, 1); state.active = Math.min(state.active, state.selections.length - 1);
          renderPanel(); draw();
        }));
        li.appendChild(acts);
      }
      li.addEventListener('click', function () { state.active = on ? -1 : idx; state.scanSel = -1; renderPanel(); if (!on) focusReading(); draw(); });
      sl.appendChild(li);
    });

    // automatic scan, on request
    $('scanBlock').classList.toggle('hidden', !state.scan);
    if (state.scan) {
      var all = scanItems(), shown = shownScan(all), list = $('itemList');
      list.replaceChildren();
      var primary = all.filter(function (it) { return !isHidden(it); });
      var counts = {off:0, uncertain:0, level:0};
      primary.forEach(function (it) { counts[measure(it).status]++; });
      $('summary').textContent = primary.length
        ? plural(primary.length, 'object') + ' detected\n' + counts.off + ' off level · ' +
          counts.uncertain + ' uncertain · ' + counts.level + ' level'
        : 'No independently measurable frames or shelves. Try another view.';
      $('secondaryList').replaceChildren();
      shown.forEach(function (it, idx) {
        var on = state.scanSel === idx;
        var li = row(it._label, it, measure(it), on);
        if (on && !state.manual) showReading(it, it.key, it._label);
        li.addEventListener('click', function () {
          state.scanSel = on ? -1 : idx; state.active = -1;
          renderPanel(); if (!on) focusReading(); draw();
        });
        (isHidden(it) ? $('secondaryList') : list).appendChild(li);
      });
      var moreSure = Math.max(0, primary.length - state.limit), nHidden = all.length - primary.length;
      var btn = $('btnMore');
      if (moreSure > 0) { btn.textContent = 'Show ' + moreSure + ' more'; btn.dataset.mode = 'more'; }
      else if (nHidden) { btn.textContent = (state.showHidden ? 'Hide' : 'Show') + ' references and uprights (' + nHidden + ')'; btn.dataset.mode = 'hidden'; }
      else btn.dataset.mode = '';
      btn.classList.toggle('hidden', !btn.dataset.mode);
    }
    $('tapHint').classList.toggle('hidden', !!(state.selections.length || state.scan || state.manual));
    if (state.manual) updateManualReadout();
  }

  // ------------------------------------------------------------ drawing
  var view = { scale: 1, ox: 0, oy: 0, dpr: 1 };
  function sizeView() {
    var cv = $('view'), st = $('stage');
    view.dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(st.clientWidth * view.dpr);
    cv.height = Math.round(st.clientHeight * view.dpr);
  }
  function draw() {
    if (!state) return;
    var cv = $('view');
    var s = Math.min(cv.width / state.w, cv.height / state.h);
    view.scale = s; view.ox = (cv.width - state.w * s) / 2; view.oy = (cv.height - state.h * s) / 2;
    drawTo(cv, s, view.ox, view.oy, view.dpr / s, true);
  }
  // A tapped scan result already has a letter. Draw it once, including in exports.
  function overlayRows() {
    var rows = state.selections.map(function (e, i) {
      return { item: e.sel, label: letter(i), active: state.active === i };
    });
    if (state.scan) shownScan().forEach(function (it, i) {
      var existing = rows.find(function (row) { return row.item === it; });
      if (existing) {
        if (state.scanSel === i) existing.active = true;
      } else rows.push({ item: it, label: String(it._label), active: state.scanSel === i });
    });
    return rows;
  }

  // Single-edge groups are ordered longest first. For a frame, the first
  // pair on each axis is the outer border, followed by any inset molding.
  function outline(it) {
    if (it.type !== 'rect') return it.segs.slice(0, 1);
    var n = it.hsegs.length;
    return it.segs.slice(0, Math.min(n, 2)).concat(it.segs.slice(n, n + 2));
  }

  // px: size of one display unit in image pixels
  function drawTo(cv, s, ox, oy, px, interactive) {
    var ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#05090d'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.setTransform(s, 0, 0, s, ox, oy);
    ctx.drawImage(state.canvas, 0, 0);
    var r = state.result;
    if (!r) return;
    if (state.showAll && interactive) {
      ctx.lineWidth = 1.5 * px; ctx.strokeStyle = 'rgba(79,179,255,.8)';
      state.det.segments.forEach(function (sg) { line(ctx, sg); });
      state.selections.forEach(function (e) {
        if (e.sel.local) e.sel.segs.forEach(function (sg) { line(ctx, sg); });
      });
    }
    var anySel = interactive && (state.active >= 0 || state.scanSel >= 0);
    function item(it, label, col, sel) {
      if (!it.segs.length) return;
      ctx.globalAlpha = anySel && !sel ? 0.3 : 1;
      ctx.lineCap = 'round';
      outline(it).forEach(function (sg) {
        ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = (sel ? 6 : 4.5) * px; line(ctx, sg);
        ctx.strokeStyle = col; ctx.lineWidth = (sel ? 3.5 : 2.5) * px; line(ctx, sg);
      });
      if (sel) drawLevelGuide(ctx, it, px);
      badge(ctx, it.segs[0].x1, it.segs[0].y1, label, col, px);
      ctx.globalAlpha = 1;
    }
    var rows = overlayRows();
    rows.forEach(function (row) {
      item(row.item, row.label, COLORS[measure(row.item).status], interactive && row.active);
    });
    if (state.manual && interactive) drawManual(ctx, px);
    return rows;
  }
  function line(ctx, sg) { ctx.beginPath(); ctx.moveTo(sg.x1, sg.y1); ctx.lineTo(sg.x2, sg.y2); ctx.stroke(); }
  function badge(ctx, x, y, text, col, px) {
    var rr = 11 * px, by = Math.max(rr, y - rr * 1.4);
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, by, rr, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#04121f'; ctx.font = 'bold ' + (13 * px) + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, x, by + 0.5 * px);
  }
  // Dashed line showing where a truly level (or plumb) line through the item would be.
  function drawLevelGuide(ctx, it, px) {
    var r = state.result, sg = it.segs[0];
    var kind = sg.kind || (Math.abs(sg.x2 - sg.x1) >= Math.abs(sg.y2 - sg.y1) ? 'h' : 'v');
    var mx = (sg.x1 + sg.x2) / 2, my = (sg.y1 + sg.y2) / 2, L = sg.length * 0.6;
    var base = Math.atan2(sg.y2 - sg.y1, sg.x2 - sg.x1);
    var f = function (a) {
      return CV.segmentTilt(r.camera, it.measurementFrame || (it.wall === 'side' ? r.sideFrame : r.frame), mx - Math.cos(a) * 10, my - Math.sin(a) * 10, mx + Math.cos(a) * 10, my + Math.sin(a) * 10, kind);
    };
    var lo = base - 15 * DEG, hi = base + 15 * DEG, flo = f(lo);
    for (var i = 0; i < 40; i++) { var m = (lo + hi) / 2, fm = f(m); if ((fm > 0) === (flo > 0)) { lo = m; flo = fm; } else hi = m; }
    var a = (lo + hi) / 2;
    ctx.save();
    ctx.setLineDash([8 * px, 6 * px]); ctx.lineWidth = 2 * px; ctx.strokeStyle = '#ffffff';
    ctx.beginPath(); ctx.moveTo(mx - Math.cos(a) * L, my - Math.sin(a) * L); ctx.lineTo(mx + Math.cos(a) * L, my + Math.sin(a) * L); ctx.stroke();
    ctx.restore();
  }

  // ------------------------------------------------------------ tap to check
  function sameBox(a, b) {
    if (!a || !b) return false;
    var t = Math.hypot(state.w, state.h) * 0.004;
    return Math.abs(a.x0 - b.x0) < t && Math.abs(a.y0 - b.y0) < t && Math.abs(a.x1 - b.x1) < t && Math.abs(a.y1 - b.y1) < t;
  }
  function doTap(x, y, minBox, replaceIdx) {
    if (!state || !state.det || state.tapping) return Promise.resolve(null);
    var st = state, result = state.result;
    st.tapping = true;
    busy('Looking closer…', 200);
    return engine.tap(x, y, currentRef(), st.focal35, minBox).then(function (sel) {
      st.tapping = false;
      if (st !== state) return null;
      busy(null);
      if (st.result !== result) return null;
      if (!sel) {
        toast(minBox ? 'No bigger box found around that one.' : 'No clear edge found there. Tap the middle of the object, or use Measure a line.');
        return null;
      }
      var dup = -1;
      st.selections.forEach(function (e, i) { if (i !== replaceIdx && ((sel.key && e.sel.key === sel.key) || sameBox(e.sel.box, sel.box))) dup = i; });
      if (dup >= 0) st.active = dup;
      else if (replaceIdx != null) { st.selections[replaceIdx] = { sel: sel, tap: [x, y], key: 'tap' + st.nextKey++ }; st.active = replaceIdx; }
      else { st.selections.push({ sel: sel, tap: [x, y], key: 'tap' + st.nextKey++ }); st.active = st.selections.length - 1; }
      st.scanSel = -1;
      toastMsg = '';
      renderPanel(); focusReading(); draw();
      return sel;
    }).catch(function (e) {
      st.tapping = false;
      if (st === state) { busy(null); toast('Could not check that spot (' + e.message + ').'); }
      return null;
    });
  }

  // ------------------------------------------------------------ manual measure
  function toImage(ev) {
    var rect = $('view').getBoundingClientRect();
    var x = (ev.clientX - rect.left) * view.dpr, y = (ev.clientY - rect.top) * view.dpr;
    return [(x - view.ox) / view.scale, (y - view.oy) / view.scale];
  }
  function toggleManual() {
    if (!state) return;
    state.manual = state.manual ? null : { a: [state.w * 0.3, state.h * 0.5], b: [state.w * 0.7, state.h * 0.5], drag: null };
    $('btnMeasure').classList.toggle('on', !!state.manual);
    $('manualReadout').classList.toggle('hidden', !state.manual);
    if (state.result) renderPanel();
    draw();
  }
  function manualTilt() {
    var m = state.manual, r = state.result;
    var camM = r ? r.camera : CV.makeCamera(state.w, state.h, state.focal35);
    var frame = r ? r.frame : CV.wallFrame([0, 1, 0]);
    var dx = m.b[0] - m.a[0], dy = m.b[1] - m.a[1];
    var kind = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
    var p = kind === 'h' ? (dx >= 0 ? [m.a, m.b] : [m.b, m.a]) : (dy >= 0 ? [m.a, m.b] : [m.b, m.a]);
    return { kind: kind, v: CV.segmentTilt(camM, frame, p[0][0], p[0][1], p[1][0], p[1][1], kind) };
  }
  function updateManualReadout() {
    var t = manualTilt();
    $('manualReadout').textContent = 'Approximate ' + fmtDeg(t.v) + ' · Drag both dots onto an edge. Hand placement limits accuracy.';
  }
  function drawManual(ctx, px) {
    var m = state.manual, col = COLORS.uncertain;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = 4 * px;
    ctx.beginPath(); ctx.moveTo(m.a[0], m.a[1]); ctx.lineTo(m.b[0], m.b[1]); ctx.stroke();
    ctx.strokeStyle = col; ctx.lineWidth = 2 * px; ctx.stroke();
    [m.a, m.b].forEach(function (p) {
      ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.beginPath(); ctx.arc(p[0], p[1], 18 * px, 0, 7); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * px; ctx.beginPath(); ctx.arc(p[0], p[1], 18 * px, 0, 7); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(p[0], p[1], 2 * px, 0, 7); ctx.fill();
    });
  }

  // ------------------------------------------------------------ pointer handling
  var press = null; // { x, y, moved }
  function onPointerDown(ev) {
    if (!state) return;
    press = { x: ev.clientX, y: ev.clientY, moved: false };
    if (!state.manual) return;
    var p = toImage(ev), m = state.manual, px = view.dpr / view.scale;
    var da = Math.hypot(p[0] - m.a[0], p[1] - m.a[1]), db = Math.hypot(p[0] - m.b[0], p[1] - m.b[1]);
    if (Math.min(da, db) > 40 * px) return;
    m.drag = da < db ? 'a' : 'b';
    m.grab = [m[m.drag][0] - p[0], m[m.drag][1] - p[1]];
    $('view').setPointerCapture(ev.pointerId);
    ev.preventDefault();
  }
  function onPointerMove(ev) {
    if (press && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 10) press.moved = true;
    if (!state || !state.manual || !state.manual.drag) return;
    var p = toImage(ev), m = state.manual;
    m[m.drag] = [Math.max(0, Math.min(state.w, p[0] + m.grab[0])), Math.max(0, Math.min(state.h, p[1] + m.grab[1]))];
    updateManualReadout(); draw();
  }
  function onPointerUp(ev) {
    var p0 = press; press = null;
    if (!state) return;
    if (state.manual) { state.manual.drag = null; return; }
    if (!p0 || p0.moved || ev.type === 'pointercancel') return;
    var p = toImage(ev);
    if (p[0] < 0 || p[1] < 0 || p[0] > state.w || p[1] > state.h) return;
    doTap(p[0], p[1]);
  }
  // camera: drag the true-level line up and down
  (function () {
    var line = $('levelLine'), dragging = false;
    line.addEventListener('pointerdown', function (e) { dragging = true; line.setPointerCapture(e.pointerId); e.preventDefault(); });
    line.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      cam.lineY = Math.max(0.08, Math.min(0.8, e.clientY / window.innerHeight));
      line.style.top = (cam.lineY * 100).toFixed(1) + '%';
    });
    var end = function () { dragging = false; };
    line.addEventListener('pointerup', end); line.addEventListener('pointercancel', end);
  })();

  // ------------------------------------------------------------ misc
  function alertish(msg) {
    if ($('results').classList.contains('active')) toast(msg);
    else window.alert(msg);
  }

  // ------------------------------------------------------------ wiring
  $('btnCamera').addEventListener('click', function () { openCamera(settings.rollOffset == null && !settings.calSkipped ? 'calib' : 'shoot', 'home'); });
  $('btnRetake').addEventListener('click', function () { openCamera('shoot', 'home'); });
  $('btnCamBack').addEventListener('click', leaveCamera);
  $('btnShutter').addEventListener('click', shutter);
  $('btnCamSkip').addEventListener('click', function () { settings.calSkipped = true; store.set('calSkipped', true); setCamMode('shoot'); });
  $('btnCalRetry').addEventListener('click', function () { cam.busy = false; $('btnCamSkip').disabled = false; $('calDialog').classList.add('hidden'); updateHud(); });
  $('btnCalDone').addEventListener('click', calFinish);
  $('fileInput').addEventListener('change', function (e) { onFile(e.target.files[0]); e.target.value = ''; });
  $('btnBack').addEventListener('click', function () { show('home'); });
  $('btnMeasure').addEventListener('click', toggleManual);
  $('btnScan').addEventListener('click', function () {
    if (!state || !state.result) return;
    state.scan = !state.scan; state.scanSel = -1;
    $('btnScan').classList.toggle('on', state.scan);
    renderPanel(); draw();
  });
  $('refSelect').addEventListener('change', function (e) { if (!state) return; state.ref = e.target.value; state.rollFix = 0; state.roomIds = []; recompute(); });
  $('chkAllLines').addEventListener('change', function (e) { if (state) { state.showAll = e.target.checked; draw(); } });
  $('btnMore').addEventListener('click', function (e) {
    if (e.target.dataset.mode === 'hidden') {
      state.showHidden = !state.showHidden;
      state.scanSel = -1;
    } else state.limit += 10;
    renderPanel(); draw();
  });
  $('btnBias').addEventListener('click', function () {
    if (!state || !state.result) return;
    state.roomIds = state.rollFix ? [] : state.result.roomIds;
    state.rollFix = state.rollFix ? 0 : state.result.roomBias;
    recompute();
  });
  // keep the room's correction as this phone's sensor calibration
  $('btnBiasKeep').addEventListener('click', function () {
    if (!state || !state.rollFix) return;
    var offset = state.sensorOffset + state.rollFix;
    if (Math.abs(offset) > 4) return toast('Correction exceeds 4°. Calibrate with a door frame instead.');
    if (!window.confirm('This assumes the room features are level. Replace your sensor calibration for future photos?')) return;
    settings.rollOffset = offset; store.set('rollOffset', settings.rollOffset);
    // Keep this capture's own calibration and room dependencies intact.
    renderCal(); recompute();
    toast('Saved. Future photos are corrected by ' + Math.abs(settings.rollOffset).toFixed(1) + '°.');
  });
  $('btnSaveMarked').addEventListener('click', saveMarked);
  $('btnSettings').addEventListener('click', function () { show('settings'); });
  $('btnSettingsBack').addEventListener('click', function () { show('home'); });
  $('tolRange').value = settings.tol; $('tolValue').textContent = settings.tol.toFixed(1) + '°';
  $('tolRange').addEventListener('input', function (e) {
    settings.tol = parseFloat(e.target.value); store.set('tol', settings.tol);
    $('tolValue').textContent = settings.tol.toFixed(1) + '°';
    if (state && state.result) { state.scanSel = -1; renderPanel(); draw(); }
  });
  $('focalInput').value = settings.focal;
  $('focalInput').addEventListener('change', function (e) {
    var v = parseFloat(e.target.value); if (v > 5 && v < 400) { settings.focal = v; store.set('focal', v); }
  });
  $('chkAutoSave').checked = settings.autoSave;
  $('chkAutoSave').addEventListener('change', function (e) { settings.autoSave = e.target.checked; store.set('autoSave', settings.autoSave); });
  $('btnCalibrate').addEventListener('click', function () { openCamera('calib', 'settings'); });
  $('btnCalReset').addEventListener('click', function () {
    settings.rollOffset = null; settings.calSkipped = false;
    store.set('rollOffset', null); store.set('calSkipped', false); renderCal();
  });
  renderCal();
  var cvEl = $('view');
  cvEl.addEventListener('pointerdown', onPointerDown);
  cvEl.addEventListener('pointermove', onPointerMove);
  cvEl.addEventListener('pointerup', onPointerUp);
  cvEl.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('resize', function () { if ($('results').classList.contains('active')) { sizeView(); draw(); } });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }

  // test hook: lets automated checks load an image and tap without the file picker
  window.__levelApp = {
    analyzeImage: function (img, meta) { return startAnalysis(img, meta || { gravity: null, focal35: 26, focalSource: 'guess' }); },
    tap: function (x, y) { return doTap(x, y); },
    calibrate: function (img, gravity, focal35) { cam.from = 'settings'; return runCalibration({ source: img, gravity: gravity, focal35: focal35 || 26, moved: 0 }); },
    state: function () { return state; }, settings: settings
  };
})();
