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
    bias: store.get('bias', null), // {x, y} accelerometer bias in g units (device frame)
    autoSave: store.get('autoSave', true)
  };

  // ------------------------------------------------------------ screens
  function show(id) {
    document.querySelectorAll('.screen').forEach(function (s) { s.classList.toggle('active', s.id === id); });
  }

  // ------------------------------------------------------------ sensor
  var sensor = { readings: [], listening: false, available: false };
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
    while (sensor.readings.length && now - sensor.readings[0].t > 1500) sensor.readings.shift();
    if (sensor.onReading) sensor.onReading();
  }
  function startSensor() {
    if (sensor.listening) return Promise.resolve(true);
    var DOE = window.DeviceOrientationEvent;
    var p = (DOE && typeof DOE.requestPermission === 'function') ? DOE.requestPermission() : Promise.resolve('granted');
    return p.then(function (state) {
      if (state !== 'granted') return false;
      window.addEventListener('deviceorientation', onOrientation);
      sensor.listening = true;
      return true;
    }).catch(function () { return false; });
  }
  // Mean device-frame gravity over the last `ms` milliseconds, bias corrected.
  function deviceGravityNow(ms) {
    var now = performance.now(), acc = [0, 0, 0], n = 0;
    for (var i = sensor.readings.length - 1; i >= 0; i--) {
      var r = sensor.readings[i];
      if (now - r.t > ms) break;
      acc[0] += r.gd[0]; acc[1] += r.gd[1]; acc[2] += r.gd[2]; n++;
    }
    if (!n) return null;
    var g = [acc[0] / n, acc[1] / n, acc[2] / n];
    if (settings.bias) { g[0] -= settings.bias.x; g[1] -= settings.bias.y; }
    var l = Math.hypot(g[0], g[1], g[2]);
    return [g[0] / l, g[1] / l, g[2] / l];
  }
  function cameraGravityNow(ms) {
    var gd = deviceGravityNow(ms);
    return gd ? CV.deviceToCamera(gd, screenAngle()) : null;
  }

  // ------------------------------------------------------------ camera
  var stream = null;
  function openCamera() {
    startSensor(); // must be called from the tap for iOS permission
    show('camera');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alertish('This device does not allow camera access here. Use Choose photo instead.');
      show('home'); return;
    }
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
    }).then(function (s) {
      stream = s; $('video').srcObject = s;
      sensor.onReading = updateHud;
    }).catch(function (err) {
      alertish('Camera not available (' + (err && err.name || err) + '). Use Choose photo instead.');
      show('home');
    });
  }
  function closeCamera() {
    sensor.onReading = null;
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null;
  }
  function updateHud() {
    var g = cameraGravityNow(250);
    if (!g) return;
    var rp = CV.rollPitch(g);
    var okRoll = Math.abs(rp.roll) < 0.3, okPitch = Math.abs(rp.pitch) < 8;
    $('rollReadout').textContent = 'Roll ' + Math.abs(rp.roll).toFixed(1) + '°';
    $('rollReadout').classList.toggle('ok', okRoll);
    $('pitchReadout').textContent = (rp.pitch >= 0 ? 'Aim up ' : 'Aim down ') + Math.abs(rp.pitch).toFixed(0) + '°';
    $('pitchReadout').classList.toggle('ok', okPitch);
    var hl = $('horizonLine');
    hl.style.transform = 'rotate(' + rp.roll.toFixed(2) + 'deg)';
    hl.classList.toggle('ok', okRoll);
    $('camHint').textContent = okRoll && okPitch ? 'Good. Hold still and tap the button.' :
      !okPitch ? 'Aim more straight at the wall for best accuracy' : 'Level the red line, or just take the photo';
  }
  function capture() {
    var v = $('video');
    if (!v.videoWidth) return;
    var c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    var g = cameraGravityNow(400);
    var portraitScreen = screenAngle() % 180 === 0 && window.innerHeight > window.innerWidth;
    var portraitFrame = v.videoHeight > v.videoWidth;
    var sensorNote = '';
    if (g && portraitScreen !== portraitFrame) { g = null; sensorNote = 'The camera picture was turned relative to the screen, so the tilt sensor was not used.'; }
    closeCamera();
    // video streams are usually cropped 16:9 from the sensor; ~28 mm equivalent
    startAnalysis(c, { gravity: g, focal35: settings.focal + 2, focalSource: 'guess', sensorNote: sensorNote, original: c, fresh: true });
    if (settings.autoSave) savePhoto();
  }

  // ------------------------------------------------------------ file input
  function onFile(file) {
    if (!file) return;
    file.arrayBuffer().then(function (buf) {
      var tag = readLevelTag(buf);
      var f35 = tag && tag.f35 || readFocal35(buf);
      var make = window.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return loadImg(file); }) : loadImg(file);
      return make.then(function (bmp) {
        startAnalysis(bmp, { gravity: tag ? tag.g : null, focal35: f35 || settings.focal, focalSource: f35 ? 'photo' : 'guess', original: bmp, name: file.name });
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
  // Photos saved by the app carry the capture's gravity vector and focal length in a JPEG
  // comment (COM) segment, so re-opening them reproduces the same measurement.
  var TAG = 'LevelByPhoto v1 ';
  function readLevelTag(buf) {
    try {
      var d = new DataView(buf), off = 2;
      if (d.getUint16(0) !== 0xFFD8) return null;
      while (off + 4 < d.byteLength) {
        var marker = d.getUint16(off), len = d.getUint16(off + 2);
        if (marker === 0xFFFE) {
          var txt = new TextDecoder().decode(new Uint8Array(buf, off + 4, len - 2));
          if (txt.indexOf(TAG) === 0) {
            var o = JSON.parse(txt.slice(TAG.length));
            return { g: o.g || null, f35: o.f35 || null };
          }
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
      var src = new Uint8Array(buf);
      return new Blob([src.slice(0, 2), seg, src.slice(2)], { type: 'image/jpeg' });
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
    var c = canvasOf(state.original || state.canvas);
    c.toBlob(function (blob) {
      addLevelTag(blob, { g: state.gravity, f35: state.focal35 }).then(function (b) { deliver(b, 'level_' + stamp() + '.jpg'); });
    }, 'image/jpeg', 0.95);
  }
  function saveMarked() {
    if (!state || !state.result) return;
    var c = document.createElement('canvas');
    c.width = state.w; c.height = state.h;
    var unit = Math.max(1, Math.max(state.w, state.h) / 700); // lines and badges readable at full size
    drawTo(c, 1, 0, 0, unit);
    var ctx = c.getContext('2d');
    // caption with the result list
    var items = shownItems();
    var lines = items.map(function (it, i) { return (i + 1) + '  ' + fmtDeg(itemValue(it)) + (itemStatus(it) === 'unsure' ? ' (unsure)' : ''); });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    var fs = 14 * unit, pad = 8 * unit;
    ctx.font = 'bold ' + fs + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    var boxH = pad * 2 + lines.length * fs * 1.3, top = c.height - boxH;
    ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(0, top, 150 * unit, boxH);
    lines.forEach(function (t, i) { ctx.fillStyle = COLORS[itemStatus(items[i])]; ctx.fillText(t, pad, top + pad + i * fs * 1.3); });
    c.toBlob(function (blob) { deliver(blob, 'level_' + stamp() + '_marked.jpg'); }, 'image/jpeg', 0.92);
  }
  function toast(msg) {
    var n = $('refNote'); if (!n) return;
    var old = n.textContent; n.textContent = msg;
    setTimeout(function () { if (n.textContent === msg) renderPanel(); }, 2500);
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
  var worker = null, jobId = 0;
  var state = null; // { canvas, w, h, det, gravity, focal35, result, selected, manual, showAll, limit }

  function getWorker() {
    if (worker) return worker;
    try { worker = new Worker('worker.js'); } catch (e) { worker = null; }
    return worker;
  }

  function startAnalysis(source, meta) {
    var sw = source.videoWidth || source.naturalWidth || source.width, sh = source.videoHeight || source.naturalHeight || source.height;
    var s = Math.min(1, 2000 / Math.max(sw, sh));
    var c = document.createElement('canvas');
    c.width = Math.round(sw * s); c.height = Math.round(sh * s);
    var ctx = c.getContext('2d');
    ctx.drawImage(source, 0, 0, c.width, c.height);
    state = {
      canvas: c, w: c.width, h: c.height, det: null, gravity: meta.gravity, focal35: meta.focal35,
      focalSource: meta.focalSource, sensorNote: meta.sensorNote || '', result: null, selected: -1,
      manual: null, showAll: false, showUnsure: false, limit: 8, rollFix: 0, ref: meta.gravity ? 'sensor' : 'auto', widths: {},
      original: meta.original || null
    };
    $('refSelect').querySelector('option[value=sensor]').disabled = !meta.gravity;
    $('refSelect').value = state.ref;
    $('btnMeasure').classList.remove('on');
    $('manualReadout').classList.add('hidden');
    $('itemList').innerHTML = ''; $('summary').textContent = ''; $('refNote').textContent = '';
    $('busy').classList.remove('hidden');
    show('results');
    var stageEl = $('stage');
    stageEl.style.height = Math.round(Math.min(window.innerHeight * 0.58, stageEl.clientWidth * c.height / c.width)) + 'px';
    requestAnimationFrame(function () { sizeView(); draw(); });

    var img = ctx.getImageData(0, 0, c.width, c.height);
    var id = ++jobId, w = getWorker();
    var done = function (det) {
      if (id !== jobId) return;
      state.det = det;
      $('busy').classList.add('hidden');
      recompute();
    };
    if (w) {
      w.onmessage = function (e) {
        if (e.data.error) { $('busy').classList.add('hidden'); alertish('Analysis failed: ' + e.data.error); return; }
        done(e.data.det);
      };
      w.postMessage({ id: id, rgba: img.data, width: c.width, height: c.height }, [img.data.buffer]);
    } else {
      setTimeout(function () { done(CV.detectSegments(img.data, c.width, c.height)); }, 30);
    }
  }

  function recompute() {
    if (!state || !state.det) return;
    var ref = state.ref === 'sensor' && state.gravity ? { mode: 'sensor', gravity: state.gravity } : { mode: state.ref };
    ref.rollFix = state.rollFix || 0;
    state.result = CV.analyze(state.det, ref, state.focal35);
    state.selected = -1;
    renderPanel();
    draw();
  }

  function fmtDeg(v) { return Math.abs(v) < 0.005 ? '0.00°' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(2) + '°'; }
  function itemValue(it) { return it.type === 'vertical' ? it.lean : it.tilt; }
  function statusOf(v) {
    var a = Math.abs(v), t = settings.tol;
    return a <= t ? 'ok' : a <= 2 * t ? 'near' : 'bad';
  }
  // A reading that perspective could explain: very large (side walls, receding edges), or a
  // line far from eye level when the wall angle could not be measured (assume up to 8° off-square).
  function isUnsure(it, v) {
    if (Math.abs(v) <= settings.tol) return false;
    if (Math.abs(v) > 5) return true;
    return it.type !== 'vertical' && it.yawSens > 0 && Math.abs(v) <= it.yawSens * 12;
  }
  function itemStatus(it) { var v = itemValue(it); return isUnsure(it, v) ? 'unsure' : statusOf(v); }
  var COLORS = { ok: '#2ecc71', near: '#f5b041', bad: '#ff5a4f', unsure: '#8fa1b3' };

  function visibleItems() {
    var r = state.result; if (!r) return [];
    var minW = Math.hypot(state.w, state.h) * 0.06;
    var list = r.items.filter(function (it) { return (it.type === 'rect' || it.weight >= minW) && itemValue(it) != null; });
    // unsure readings and uprights that set the reference go last
    var rank = function (it) { return it.isReference || it.isWallReference ? 2 : itemStatus(it) === 'unsure' ? 1 : 0; };
    return list.map(function (it, i) { return [rank(it), i, it]; }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; }).map(function (x) { return x[2]; });
  }

  // What the list and the picture show: confident items first (up to the limit), and the
  // unsure ones only when asked for.
  function shownItems() {
    var all = visibleItems();
    var sure = all.filter(function (it) { return !isHidden(it); }).slice(0, state.limit);
    if (!state.showUnsure) return sure;
    return sure.concat(all.filter(isHidden));
  }
  // Uprights (curtains, door edges, furniture legs) and perspective lines are secondary:
  // listed only on request, and not counted in the summary.
  function isHidden(it) { return it.type === 'vertical' || itemStatus(it) === 'unsure'; }
  function itemName(it, n) {
    var base = it.type === 'rect' ? 'Frame ' + n : it.type === 'edge' ? 'Shelf or edge ' + n : 'Upright ' + n;
    return it.wall === 'side' ? base + ' (side wall)' : base;
  }
  function itemDesc(it, v) {
    var a = Math.abs(v).toFixed(1);
    if (it.isReference) return 'Used to find true vertical, so it reads plumb by definition.';
    if (it.isWallReference) return 'Used to find the angle of the wall, so it reads level by definition.';
    if (isUnsure(it, v)) return Math.abs(v) > 5
      ? 'Probably not on the wall facing you (a side wall or an edge going into the distance), so this is perspective, not tilt.'
      : 'Unsure: this edge is far above or below eye level, so standing a few degrees off-square to the wall could cause this reading. Stand square to the wall, or get the floor line or a frame in the photo too.';
    if (statusOf(v) === 'ok') return it.type === 'vertical' ? 'Plumb within tolerance.' : 'Level within tolerance.';
    if (it.type === 'vertical') return 'Top leans ' + (v > 0 ? 'right' : 'left') + ' by ' + a + '°.';
    return (v > 0 ? 'Right' : 'Left') + ' side is ' + a + '° high. Lower the ' + (v > 0 ? 'right' : 'left') + ' side or raise the ' + (v > 0 ? 'left' : 'right') + '.';
  }

  function renderPanel() {
    var r = state.result, list = $('itemList');
    var refNames = { sensor: 'phone tilt sensor', auto: 'door frames and wall corners', image: 'edges of the photo' };
    var notes = [];
    if (r.reference !== state.ref) notes.push('Using ' + refNames[r.reference] + '.');
    if (r.note) notes.push(r.note + '.');
    if (r.reference !== 'image') notes.push('Camera roll ' + Math.abs(r.roll).toFixed(1) + '°, aim ' + (r.pitch >= 0 ? 'up ' : 'down ') + Math.abs(r.pitch).toFixed(0) + '°.');
    if (state.sensorNote) notes.push(state.sensorNote);
    if (r.reference === 'image') notes.push('This assumes the phone was held perfectly level.');
    $('refNote').textContent = notes.join(' ');
    var bb = $('biasBox');
    if (state.rollFix) {
      $('biasText').textContent = 'Corrected so the room\'s long lines (ceiling, floor, furniture) are level. Frames are measured against that.';
      $('btnBias').textContent = 'Undo correction';
      bb.classList.remove('hidden');
    } else if (r.roomBias != null) {
      $('biasText').textContent = 'The ceiling, floor and furniture lines all lean about ' + Math.abs(r.roomBias).toFixed(1) + '° the same way. Your phone\'s tilt sensor is probably off by that much (calibrating it in Settings fixes this for good).';
      $('btnBias').textContent = 'Correct using the room';
      bb.classList.remove('hidden');
    } else bb.classList.add('hidden');

    var items = visibleItems();
    var shown = shownItems();
    var sure = items.filter(function (it) { return !isHidden(it); });
    var nOk = sure.filter(function (it) { return itemStatus(it) === 'ok'; }).length;
    var nUnsure = items.length - sure.length;
    $('summary').textContent = items.length
      ? nOk + ' of ' + sure.length + ' items level (within ±' + settings.tol.toFixed(1) + '°)'
      : 'No frames or shelves found. Try Measure a line.';
    list.innerHTML = '';
    var counters = { rect: 0, edge: 0, vertical: 0 };
    shown.forEach(function (it, idx) {
      var v = itemValue(it), st = itemStatus(it);
      counters[it.type]++;
      it._label = idx + 1;
      var li = document.createElement('li');
      if (state.selected === idx) li.className = 'sel';
      var lowConf = it.sigma > settings.tol / 2 ? ' Low confidence (short or blurry edge).' : '';
      li.innerHTML =
        '<span class="badge b-' + st + '">' + (idx + 1) + '</span>' +
        '<span class="name">' + itemName(it, counters[it.type]) + '</span>' +
        '<span class="deg c-' + st + '">' + fmtDeg(v) + '</span>' +
        '<span class="desc">' + itemDesc(it, v) + lowConf + '</span>';
      if (state.selected === idx && it.type !== 'vertical' && st !== 'ok' && st !== 'unsure') {
        var fix = document.createElement('span');
        fix.className = 'fix';
        var w0 = state.widths[idx] || '';
        fix.innerHTML = 'Width <input type="number" inputmode="decimal" placeholder="cm" value="' + w0 + '"> cm <span class="mm"></span>';
        var inp = fix.querySelector('input'), out = fix.querySelector('.mm');
        var upd = function () {
          var cm = parseFloat(inp.value); state.widths[idx] = inp.value;
          out.textContent = cm > 0 ? '→ move one end ' + (cm * 10 * Math.tan(Math.abs(v) * DEG)).toFixed(1) + ' mm' : '';
        };
        inp.addEventListener('input', upd); inp.addEventListener('click', function (e) { e.stopPropagation(); });
        upd();
        li.appendChild(fix);
      }
      li.addEventListener('click', function () { state.selected = state.selected === idx ? -1 : idx; renderPanel(); draw(); });
      list.appendChild(li);
    });
    var hiddenSure = sure.length - shown.filter(function (it) { return !isHidden(it); }).length;
    var btn = $('btnMore');
    if (hiddenSure > 0) { btn.textContent = 'Show ' + hiddenSure + ' more'; btn.dataset.mode = 'more'; }
    else if (nUnsure && !state.showUnsure) { btn.textContent = 'Show ' + nUnsure + ' more ' + (nUnsure === 1 ? 'line' : 'lines') + ' (uprights and likely perspective)'; btn.dataset.mode = 'unsure'; }
    else { btn.dataset.mode = ''; }
    btn.classList.toggle('hidden', !btn.dataset.mode);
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
  // px: size of one display unit in image pixels
  function drawTo(cv, s, ox, oy, px, interactive) {
    var ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#05090d'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.setTransform(s, 0, 0, s, ox, oy);
    ctx.drawImage(state.canvas, 0, 0);
    var r = state.result;
    if (r) {
      if (state.showAll && interactive) {
        ctx.lineWidth = 1.5 * px; ctx.strokeStyle = 'rgba(79,179,255,.8)';
        r.segments.forEach(function (sg) { line(ctx, sg); });
      }
      var items = shownItems();
      items.forEach(function (it, idx) {
        var v = itemValue(it), col = COLORS[itemStatus(it)];
        var sel = interactive && state.selected === idx, dim = interactive && state.selected >= 0 && !sel;
        ctx.globalAlpha = dim ? 0.25 : 1;
        var ids = it.hsegs.concat(it.vsegs);
        ctx.lineCap = 'round';
        ids.forEach(function (id) {
          var sg = r.segments[id];
          ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = (sel ? 6 : 4.5) * px; line(ctx, sg);
          ctx.strokeStyle = col; ctx.lineWidth = (sel ? 3.5 : 2.5) * px; line(ctx, sg);
        });
        if (sel) drawLevelGuide(ctx, it, px);
        // badge at the start of the main segment
        var main = r.segments[ids[0]];
        var bx = it.type === 'vertical' ? main.x1 : main.x1, by = main.y1;
        badge(ctx, bx, by, String(idx + 1), col, px);
        ctx.globalAlpha = 1;
      });
    }
    if (state.manual && interactive) drawManual(ctx, px);
  }
  function line(ctx, sg) { ctx.beginPath(); ctx.moveTo(sg.x1, sg.y1); ctx.lineTo(sg.x2, sg.y2); ctx.stroke(); }
  function badge(ctx, x, y, text, col, px) {
    var rr = 11 * px;
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y - rr * 1.4, rr, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#04121f'; ctx.font = 'bold ' + (13 * px) + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y - rr * 1.4 + 0.5 * px);
  }
  // Dashed line showing where a truly level (or plumb) line through the item's centre would be.
  function drawLevelGuide(ctx, it, px) {
    var r = state.result, sg = r.segments[(it.hsegs.length ? it.hsegs : it.vsegs)[0]];
    var kind = it.hsegs.length ? 'h' : 'v';
    var mx = (sg.x1 + sg.x2) / 2, my = (sg.y1 + sg.y2) / 2, L = sg.length * 0.6;
    // search the image direction through (mx,my) whose tilt is 0 (bisection on angle)
    var base = Math.atan2(sg.y2 - sg.y1, sg.x2 - sg.x1);
    var f = function (a) {
      return CV.segmentTilt(r.camera, r.frame, mx - Math.cos(a) * 10, my - Math.sin(a) * 10, mx + Math.cos(a) * 10, my + Math.sin(a) * 10, kind);
    };
    var lo = base - 15 * DEG, hi = base + 15 * DEG, flo = f(lo);
    for (var i = 0; i < 40; i++) { var m = (lo + hi) / 2, fm = f(m); if ((fm > 0) === (flo > 0)) { lo = m; flo = fm; } else hi = m; }
    var a = (lo + hi) / 2;
    ctx.save();
    ctx.setLineDash([8 * px, 6 * px]); ctx.lineWidth = 2 * px; ctx.strokeStyle = '#ffffff';
    ctx.beginPath(); ctx.moveTo(mx - Math.cos(a) * L, my - Math.sin(a) * L); ctx.lineTo(mx + Math.cos(a) * L, my + Math.sin(a) * L); ctx.stroke();
    ctx.restore();
  }

  // ------------------------------------------------------------ manual measure
  function toImage(ev) {
    var rect = $('view').getBoundingClientRect();
    var x = (ev.clientX - rect.left) * view.dpr, y = (ev.clientY - rect.top) * view.dpr;
    return [(x - view.ox) / view.scale, (y - view.oy) / view.scale];
  }
  function toggleManual() {
    if (!state) return;
    if (state.manual) { state.manual = null; }
    else state.manual = { a: [state.w * 0.3, state.h * 0.5], b: [state.w * 0.7, state.h * 0.5], drag: null };
    $('btnMeasure').classList.toggle('on', !!state.manual);
    $('manualReadout').classList.toggle('hidden', !state.manual);
    if (state.manual) updateManualReadout();
    draw();
  }
  function manualTilt() {
    var m = state.manual, r = state.result;
    var cam = r ? r.camera : CV.makeCamera(state.w, state.h, state.focal35);
    var frame = r ? r.frame : CV.wallFrame([0, 1, 0]);
    var dx = m.b[0] - m.a[0], dy = m.b[1] - m.a[1];
    var kind = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
    var p = kind === 'h' ? (dx >= 0 ? [m.a, m.b] : [m.b, m.a]) : (dy >= 0 ? [m.a, m.b] : [m.b, m.a]);
    return { kind: kind, v: CV.segmentTilt(cam, frame, p[0][0], p[0][1], p[1][0], p[1][1], kind) };
  }
  function updateManualReadout() {
    var t = manualTilt(), st = statusOf(t.v);
    $('manualReadout').innerHTML = 'Drag the two dots onto an edge. ' +
      '<b class="c-' + st + '">' + fmtDeg(t.v) + '</b> ' +
      (t.kind === 'h' ? (Math.abs(t.v) <= settings.tol ? 'level' : (t.v > 0 ? 'right side high' : 'left side high')) :
        (Math.abs(t.v) <= settings.tol ? 'plumb' : (t.v > 0 ? 'top leans right' : 'top leans left')));
  }
  function drawManual(ctx, px) {
    var m = state.manual, t = manualTilt(), col = COLORS[statusOf(t.v)];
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
  function onPointerDown(ev) {
    if (!state || !state.manual) return;
    var p = toImage(ev), m = state.manual, px = view.dpr / view.scale;
    var da = Math.hypot(p[0] - m.a[0], p[1] - m.a[1]), db = Math.hypot(p[0] - m.b[0], p[1] - m.b[1]);
    if (Math.min(da, db) > 40 * px) return;
    m.drag = da < db ? 'a' : 'b';
    m.grab = [m[m.drag][0] - p[0], m[m.drag][1] - p[1]];
    $('view').setPointerCapture(ev.pointerId);
    ev.preventDefault();
  }
  function onPointerMove(ev) {
    if (!state || !state.manual || !state.manual.drag) return;
    var p = toImage(ev), m = state.manual;
    m[m.drag] = [Math.max(0, Math.min(state.w, p[0] + m.grab[0])), Math.max(0, Math.min(state.h, p[1] + m.grab[1]))];
    updateManualReadout(); draw();
  }
  function onPointerUp() { if (state && state.manual) state.manual.drag = null; }

  // ------------------------------------------------------------ calibration
  var calStep1 = null;
  function calMsg(t) { $('calStatus').textContent = t; }
  function renderCal() {
    calMsg(settings.bias ? 'Calibrated. Correction ' + (Math.asin(Math.min(1, Math.abs(settings.bias.x))) / DEG).toFixed(2) + '° left/right, ' +
      (Math.asin(Math.min(1, Math.abs(settings.bias.y))) / DEG).toFixed(2) + '° up/down.' : 'Not calibrated.');
  }
  function rawDeviceGravity(ms) {
    var now = performance.now(), acc = [0, 0, 0], n = 0;
    sensor.readings.forEach(function (r) { if (now - r.t <= ms) { acc[0] += r.gd[0]; acc[1] += r.gd[1]; acc[2] += r.gd[2]; n++; } });
    return n ? [acc[0] / n, acc[1] / n, acc[2] / n] : null;
  }
  function calTap(step) {
    startSensor().then(function (ok) {
      if (!ok) { calMsg('Tilt sensor permission was not given.'); return; }
      calMsg('Hold still…');
      setTimeout(function () {
        var g = rawDeviceGravity(1000);
        if (!g) { calMsg('No tilt sensor readings on this device.'); return; }
        if (Math.abs(g[2]) < 0.95) { calMsg('The phone does not seem to be lying flat. Try again.'); return; }
        if (step === 1) { calStep1 = g; $('btnCal2').disabled = false; calMsg('Step 1 saved. Now turn the phone half a turn on the same spot and tap Step 2.'); }
        else if (calStep1) {
          settings.bias = { x: (calStep1[0] + g[0]) / 2, y: (calStep1[1] + g[1]) / 2 };
          store.set('bias', settings.bias); $('btnCal2').disabled = true; calStep1 = null; renderCal();
        }
      }, 1200);
    });
  }

  // ------------------------------------------------------------ misc
  function alertish(msg) {
    var n = $('refNote');
    if (n && $('results').classList.contains('active')) n.textContent = msg;
    else window.alert(msg);
  }

  // ------------------------------------------------------------ wiring
  $('btnCamera').addEventListener('click', openCamera);
  $('btnCamBack').addEventListener('click', function () { closeCamera(); show('home'); });
  $('btnShutter').addEventListener('click', capture);
  $('fileInput').addEventListener('change', function (e) { onFile(e.target.files[0]); e.target.value = ''; });
  $('btnBack').addEventListener('click', function () { show('home'); });
  $('btnMeasure').addEventListener('click', toggleManual);
  $('refSelect').addEventListener('change', function (e) { state.ref = e.target.value; recompute(); });
  $('chkAllLines').addEventListener('change', function (e) { if (state) { state.showAll = e.target.checked; draw(); } });
  $('btnMore').addEventListener('click', function (e) {
    if (e.target.dataset.mode === 'unsure') state.showUnsure = true; else state.limit += 10;
    renderPanel(); draw();
  });
  $('btnSettings').addEventListener('click', function () { show('settings'); });
  $('btnSettingsBack').addEventListener('click', function () { show(state && state.result ? 'results' : 'home'); if (state) recompute(); });
  $('tolRange').value = settings.tol; $('tolValue').textContent = settings.tol.toFixed(1) + '°';
  $('tolRange').addEventListener('input', function (e) {
    settings.tol = parseFloat(e.target.value); store.set('tol', settings.tol);
    $('tolValue').textContent = settings.tol.toFixed(1) + '°';
  });
  $('focalInput').value = settings.focal;
  $('focalInput').addEventListener('change', function (e) {
    var v = parseFloat(e.target.value); if (v > 5 && v < 400) { settings.focal = v; store.set('focal', v); }
  });
  $('btnBias').addEventListener('click', function () {
    if (!state || !state.result) return;
    state.rollFix = state.rollFix ? 0 : state.result.roomBias;
    recompute();
  });
  $('btnSavePhoto').addEventListener('click', savePhoto);
  $('btnSaveMarked').addEventListener('click', saveMarked);
  $('chkAutoSave').checked = settings.autoSave;
  $('chkAutoSave').addEventListener('change', function (e) { settings.autoSave = e.target.checked; store.set('autoSave', settings.autoSave); });
  $('btnCal1').addEventListener('click', function () { calTap(1); });
  $('btnCal2').addEventListener('click', function () { calTap(2); });
  $('btnCalReset').addEventListener('click', function () { settings.bias = null; store.set('bias', null); renderCal(); });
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

  // test hook: lets automated checks load an image without the file picker
  window.__levelApp = { analyzeImage: function (img, meta) { startAnalysis(img, meta || { gravity: null, focal35: 26, focalSource: 'guess' }); }, state: function () { return state; } };
})();
