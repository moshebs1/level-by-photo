/*
 * LevelCV: deterministic line detection and tilt measurement.
 * No machine learning. Same input -> same output, every time.
 *
 * Pipeline:
 *   1. grayscale + downscale to a working size
 *   2. Gaussian blur, Sobel gradients
 *   3. Canny edges (non-max suppression with sub-pixel offsets, hysteresis)
 *   4. Orientation-restricted Hough transform (near-horizontal and near-vertical only)
 *   5. Segment extraction along Hough peaks, total-least-squares refit
 *   6. Geometry: tilt of each segment against true horizontal, using a gravity
 *      vector (from the phone sensor, from the scene's verticals, or the image axes)
 *      and a pinhole camera model, which removes the keystone effect of a phone
 *      pointed up or down.
 *
 * Works in the browser (window.LevelCV / worker self.LevelCV) and in Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LevelCV = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEG = Math.PI / 180;

  // ---------------------------------------------------------------- image ops

  function rgbaToGray(rgba, w, h) {
    var g = new Float32Array(w * h);
    for (var i = 0, j = 0; i < g.length; i++, j += 4) {
      g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }
    return g;
  }

  // Area-average downscale so the longest side is <= maxDim.
  function downscale(src, w, h, maxDim) {
    var s = Math.min(1, maxDim / Math.max(w, h));
    if (s >= 1) return { data: src, w: w, h: h, scale: 1 };
    var nw = Math.max(1, Math.round(w * s)), nh = Math.max(1, Math.round(h * s));
    var sx = w / nw, sy = h / nh;
    var out = new Float32Array(nw * nh);
    for (var y = 0; y < nh; y++) {
      var y0 = y * sy, y1 = y0 + sy;
      for (var x = 0; x < nw; x++) {
        var x0 = x * sx, x1 = x0 + sx;
        var acc = 0, wsum = 0;
        for (var yy = Math.floor(y0); yy < Math.ceil(y1) && yy < h; yy++) {
          var wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
          if (wy <= 0) continue;
          var row = yy * w;
          for (var xx = Math.floor(x0); xx < Math.ceil(x1) && xx < w; xx++) {
            var wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
            if (wx <= 0) continue;
            acc += src[row + xx] * wx * wy;
            wsum += wx * wy;
          }
        }
        out[y * nw + x] = acc / wsum;
      }
    }
    return { data: out, w: nw, h: nh, scale: nw / w };
  }

  function gaussianBlur(src, w, h, sigma) {
    var r = Math.max(1, Math.ceil(sigma * 3));
    var k = new Float32Array(2 * r + 1), ks = 0, i;
    for (i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); ks += k[i + r]; }
    for (i = 0; i < k.length; i++) k[i] /= ks;
    var tmp = new Float32Array(w * h), out = new Float32Array(w * h), x, y, j, acc, xx, yy;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 0; x < w; x++) {
        acc = 0;
        for (j = -r; j <= r; j++) {
          xx = x + j; if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
          acc += src[row + xx] * k[j + r];
        }
        tmp[row + x] = acc;
      }
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        acc = 0;
        for (j = -r; j <= r; j++) {
          yy = y + j; if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
          acc += tmp[yy * w + x] * k[j + r];
        }
        out[y * w + x] = acc;
      }
    }
    return out;
  }

  function sobel(src, w, h) {
    var gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var i = y * w + x;
        var a = src[i - w - 1], b = src[i - w], c = src[i - w + 1];
        var d = src[i - 1], f = src[i + 1];
        var g = src[i + w - 1], hh = src[i + w], ii = src[i + w + 1];
        var sx = (c + 2 * f + ii) - (a + 2 * d + g);
        var sy = (g + 2 * hh + ii) - (a + 2 * b + c);
        gx[i] = sx; gy[i] = sy; mag[i] = Math.sqrt(sx * sx + sy * sy);
      }
    }
    return { gx: gx, gy: gy, mag: mag };
  }

  function percentile(arr, p) {
    var max = 0, i;
    for (i = 0; i < arr.length; i++) if (arr[i] > max) max = arr[i];
    if (max === 0) return 0;
    var bins = 2048, hist = new Uint32Array(bins), n = 0;
    for (i = 0; i < arr.length; i++) {
      if (arr[i] > 0) { hist[Math.min(bins - 1, Math.floor(arr[i] / max * bins))]++; n++; }
    }
    var target = p * n, c = 0;
    for (i = 0; i < bins; i++) { c += hist[i]; if (c >= target) return (i + 0.5) / bins * max; }
    return max;
  }

  // Canny with sub-pixel edge positions (parabolic fit of magnitude across the edge).
  function canny(grad, w, h, opts) {
    var gx = grad.gx, gy = grad.gy, mag = grad.mag;
    // high threshold: a fixed share of the strongest gradients, but never inside the sensor
    // noise (estimated from the median gradient, which flat wall dominates)
    var high = Math.max(percentile(mag, opts.highPercentile), 3 * percentile(mag, 0.5), opts.minGradient);
    var low = high * opts.lowRatio;
    var nms = new Float32Array(w * h);
    var subx = new Float32Array(w * h), suby = new Float32Array(w * h);
    var t22 = Math.tan(22.5 * DEG), t67 = Math.tan(67.5 * DEG);
    for (var y = 2; y < h - 2; y++) {
      for (var x = 2; x < w - 2; x++) {
        var i = y * w + x, m = mag[i];
        if (m < low) continue;
        var ax = Math.abs(gx[i]), ay = Math.abs(gy[i]), m1, m2, o1, o2;
        if (ay <= ax * t22) { o1 = i - 1; o2 = i + 1; }                // gradient ~horizontal
        else if (ay >= ax * t67) { o1 = i - w; o2 = i + w; }           // gradient ~vertical
        else if ((gx[i] > 0) === (gy[i] > 0)) { o1 = i - w - 1; o2 = i + w + 1; }
        else { o1 = i - w + 1; o2 = i + w - 1; }
        m1 = mag[o1]; m2 = mag[o2];
        if (m < m1 || m <= m2) continue;
        nms[i] = m;
        var den = m1 - 2 * m + m2, off = den < 0 ? 0.5 * (m1 - m2) / den : 0;
        if (off > 0.5) off = 0.5; else if (off < -0.5) off = -0.5;
        var dx = (o2 - i) % w; if (dx > 1) dx -= w; if (dx < -1) dx += w;
        var dy = Math.round((o2 - i - dx) / w);
        subx[i] = x + off * dx; suby[i] = y + off * dy;
      }
    }
    var edges = new Uint8Array(w * h), stack = [];
    for (var k = 0; k < nms.length; k++) {
      if (nms[k] >= high && !edges[k]) {
        edges[k] = 1; stack.push(k);
        while (stack.length) {
          var p = stack.pop();
          for (var ny = -1; ny <= 1; ny++) for (var nx = -1; nx <= 1; nx++) {
            var q = p + ny * w + nx;
            if (q > 0 && q < nms.length && !edges[q] && nms[q] >= low) { edges[q] = 1; stack.push(q); }
          }
        }
      }
    }
    return { edges: edges, subx: subx, suby: suby };
  }

  // ---------------------------------------------------------- line fitting

  function emptyMoments() { return { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0, syy: 0 }; }
  function addPoint(m, x, y) { m.n++; m.sx += x; m.sy += y; m.sxx += x * x; m.sxy += x * y; m.syy += y * y; }
  function mergeMoments(a, b) {
    return { n: a.n + b.n, sx: a.sx + b.sx, sy: a.sy + b.sy, sxx: a.sxx + b.sxx, sxy: a.sxy + b.sxy, syy: a.syy + b.syy };
  }
  // Total least squares fit: returns centroid, unit direction, perpendicular RMS.
  function fitMoments(m) {
    var cx = m.sx / m.n, cy = m.sy / m.n;
    var cxx = m.sxx / m.n - cx * cx, cyy = m.syy / m.n - cy * cy, cxy = m.sxy / m.n - cx * cy;
    var tr = cxx + cyy, det = cxx * cyy - cxy * cxy;
    var disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    var l1 = tr / 2 + disc, l2 = Math.max(0, tr / 2 - disc);
    var dx, dy;
    if (Math.abs(cxy) > 1e-12) { dx = l1 - cyy; dy = cxy; } else if (cxx >= cyy) { dx = 1; dy = 0; } else { dx = 0; dy = 1; }
    var len = Math.hypot(dx, dy); dx /= len; dy /= len;
    return { cx: cx, cy: cy, dx: dx, dy: dy, rms: Math.sqrt(l2), spread: l1 };
  }

  // ------------------------------------------------------- Hough + segments

  function detectSegmentsGray(gray, w, h, options) {
    var opts = Object.assign({
      maxDim: 1400, sigma: 1.0, highPercentile: 0.85, lowRatio: 0.4, minGradient: 12,
      angleWindow: 40,         // degrees around horizontal/vertical that are considered
      thetaStep: 0.25,         // Hough angle resolution, degrees
      voteSpread: 6,           // each edge pixel votes within +-this many degrees of its gradient
      minLenFrac: 0.02,        // min segment length as fraction of the longer side
      maxGap: 6,               // px gap allowed inside one segment (working scale)
      band: 1.6,               // px distance to the line for a pixel to belong
      maxSegments: 400
    }, options || {});

    var ds = downscale(gray, w, h, opts.maxDim);
    var W = ds.w, H = ds.h, scale = ds.scale;
    var blurred = gaussianBlur(ds.data, W, H, opts.sigma);
    var grad = sobel(blurred, W, H);
    var cn = canny(grad, W, H, opts);
    var edges = cn.edges, subx = cn.subx, suby = cn.suby, gx = grad.gx, gy = grad.gy;

    // Collect edge pixels with an orientation inside the windows.
    var aw = opts.angleWindow;
    // theta index range: vertical lines have normal theta in [-aw, aw];
    // horizontal lines have normal theta in [90-aw, 90+aw].
    var thMin = -aw, thMax = 90 + aw, step = opts.thetaStep;
    var nTheta = Math.round((thMax - thMin) / step) + 1;
    var diag = Math.ceil(Math.hypot(W, H));
    var nRho = 2 * diag + 1;
    var cosT = new Float32Array(nTheta), sinT = new Float32Array(nTheta);
    for (var t = 0; t < nTheta; t++) { var a = (thMin + t * step) * DEG; cosT[t] = Math.cos(a); sinT[t] = Math.sin(a); }
    var acc = new Int32Array(nTheta * nRho);

    var px = [], py = [], pth = [], pidx = [];
    var spreadBins = Math.round(opts.voteSpread / step);
    for (var i = 0; i < edges.length; i++) {
      if (!edges[i]) continue;
      var th = Math.atan2(gy[i], gx[i]) / DEG; // normal direction, (-180,180]
      if (th < -90) th += 180; else if (th >= 90) th -= 180; // [-90,90)
      var cls;
      if (th >= -aw - opts.voteSpread && th <= aw + opts.voteSpread) cls = 'v';
      else {
        if (th < 0) th += 180; // [0,180)
        if (th >= 90 - aw - opts.voteSpread && th <= 90 + aw + opts.voteSpread) cls = 'h'; else continue;
      }
      px.push(subx[i]); py.push(suby[i]); pth.push(th); pidx.push(i);
      vote(px.length - 1, 1);
    }
    function vote(pi, dv) {
      var x = px[pi], y = py[pi], tc = Math.round((pth[pi] - thMin) / step);
      var t0 = Math.max(0, tc - spreadBins), t1 = Math.min(nTheta - 1, tc + spreadBins);
      for (var tt = t0; tt <= t1; tt++) {
        var thv = thMin + tt * step;
        if (thv > aw && thv < 90 - aw) continue;
        acc[tt * nRho + Math.round(x * cosT[tt] + y * sinT[tt]) + diag] += dv;
      }
    }
    var nPts = px.length;
    // pixel lookup grid: point index per pixel (one edge point per pixel)
    var grid = new Int32Array(W * H).fill(-1);
    for (var p = 0; p < nPts; p++) grid[pidx[p]] = p;
    var used = new Uint8Array(nPts);
    var stamp = new Int32Array(nPts), stampCounter = 0;

    var minLen = opts.minLenFrac * Math.max(W, H);
    var minVotes = Math.max(10, Math.floor(minLen * 0.6));

    // Local maxima in the accumulator.
    var peaks = [];
    for (t = 0; t < nTheta; t++) {
      var thv2 = thMin + t * step;
      if (thv2 > aw && thv2 < 90 - aw) continue;
      for (var rr = 1; rr < nRho - 1; rr++) {
        var v = acc[t * nRho + rr];
        if (v < minVotes) continue;
        var isMax = true;
        for (var dt = -4; dt <= 4 && isMax; dt++) {
          var t2 = t + dt; if (t2 < 0 || t2 >= nTheta) continue;
          for (var dr = -2; dr <= 2; dr++) {
            if (!dt && !dr) continue;
            var v2 = acc[t2 * nRho + rr + dr];
            if (v2 > v || (v2 === v && (dt * nRho + dr) < 0)) { isMax = false; break; }
          }
        }
        if (isMax) peaks.push({ t: t, r: rr - diag, v: v });
      }
    }
    peaks.sort(function (A, B) { return B.v - A.v || A.t - B.t || A.r - B.r; });

    // Walk along a line (normal angle thetaDeg, offset rho) and gather unused edge points
    // within `band`, grouped into runs separated by gaps > maxGap.
    function gatherRuns(cx0, cy0, dx, dy, band, orientTh) {
      // line through (cx0,cy0) with unit direction (dx,dy); normal (-dy,dx)
      var nx = -dy, ny = dx;
      // parameter range clipped to the image
      var tmin = -Infinity, tmax = Infinity;
      if (Math.abs(dx) > 1e-9) { var ta = (0 - cx0) / dx, tb = (W - 1 - cx0) / dx; tmin = Math.max(tmin, Math.min(ta, tb)); tmax = Math.min(tmax, Math.max(ta, tb)); }
      if (Math.abs(dy) > 1e-9) { var tc2 = (0 - cy0) / dy, td = (H - 1 - cy0) / dy; tmin = Math.max(tmin, Math.min(tc2, td)); tmax = Math.min(tmax, Math.max(tc2, td)); }
      if (!(tmax > tmin)) return [];
      var runs = [], cur = null, lastT = -Infinity, b = Math.ceil(band) + 1;
      stampCounter++;
      for (var s = Math.ceil(tmin); s <= Math.floor(tmax); s++) {
        var bx = cx0 + s * dx, by = cy0 + s * dy, found = [];
        for (var o = -b; o <= b; o++) {
          var qx = Math.round(bx + o * nx), qy = Math.round(by + o * ny);
          if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
          var pi = grid[qy * W + qx];
          if (pi < 0 || used[pi]) continue;
          var dist = (px[pi] - cx0) * nx + (py[pi] - cy0) * ny;
          if (Math.abs(dist) > band) continue;
          var dth = Math.abs(pth[pi] - orientTh); if (dth > 90) dth = 180 - dth;
          if (dth > 12) continue;
          found.push(pi);
        }
        if (found.length) {
          if (!cur || s - lastT > opts.maxGap) { cur = { pts: [], t0: s, t1: s }; runs.push(cur); }
          for (var f = 0; f < found.length; f++) if (stamp[found[f]] !== stampCounter) { stamp[found[f]] = stampCounter; cur.pts.push(found[f]); }
          cur.t1 = s; lastT = s;
        }
      }
      return runs;
    }

    function momentsOf(pts) { var m = emptyMoments(); for (var k = 0; k < pts.length; k++) addPoint(m, px[pts[k]], py[pts[k]]); return m; }

    var segs = [];
    for (var pk = 0; pk < peaks.length && segs.length < opts.maxSegments; pk++) {
      var P = peaks[pk];
      if (acc[P.t * nRho + P.r + diag] < minVotes) continue; // its pixels were used by earlier lines
      var thDeg = thMin + P.t * step, thr = thDeg * DEG;
      var c = Math.cos(thr), sn = Math.sin(thr);
      var ox = P.r * c, oy = P.r * sn;            // closest point of the line to origin
      var ldx = -sn, ldy = c;                       // line direction
      var runs = gatherRuns(ox, oy, ldx, ldy, opts.band + 1.2, thDeg);
      for (var ri = 0; ri < runs.length; ri++) {
        var run = runs[ri];
        if (run.t1 - run.t0 < minLen || run.pts.length < minLen * 0.5) continue;
        // refit, then regather along the refined line
        var fit = fitMoments(momentsOf(run.pts));
        var runs2 = gatherRuns(fit.cx, fit.cy, fit.dx, fit.dy, opts.band, thDeg);
        // choose the run that overlaps the original centroid best (largest point count containing it)
        var best = null;
        for (var r2 = 0; r2 < runs2.length; r2++) {
          if (!best || runs2[r2].pts.length > best.pts.length) best = runs2[r2];
        }
        if (!best || best.t1 - best.t0 < minLen || best.pts.length < (best.t1 - best.t0) * 0.5) continue;
        var m = momentsOf(best.pts);
        var f2 = fitMoments(m);
        for (var u = 0; u < best.pts.length; u++) { used[best.pts[u]] = 1; vote(best.pts[u], -1); }
        // endpoints: project extreme points on the fitted line
        var tmin2 = Infinity, tmax2 = -Infinity, sumT2 = 0;
        for (u = 0; u < best.pts.length; u++) {
          var tp = (px[best.pts[u]] - f2.cx) * f2.dx + (py[best.pts[u]] - f2.cy) * f2.dy;
          if (tp < tmin2) tmin2 = tp; if (tp > tmax2) tmax2 = tp; sumT2 += tp * tp;
        }
        var inv = 1 / scale;
        var seg = {
          x1: (f2.cx + tmin2 * f2.dx) * inv, y1: (f2.cy + tmin2 * f2.dy) * inv,
          x2: (f2.cx + tmax2 * f2.dx) * inv, y2: (f2.cy + tmax2 * f2.dy) * inv,
          n: best.pts.length,
          rms: f2.rms * inv,
          // 1-sigma angular uncertainty of the fit, degrees
          sigmaDeg: Math.atan2(Math.max(f2.rms, 0.05), Math.sqrt(Math.max(sumT2, 1))) / DEG,
          kind: Math.abs(f2.dx) >= Math.abs(f2.dy) ? 'h' : 'v',
          moments: scaleMoments(m, inv)
        };
        normalizeDirection(seg);
        seg.length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
        segs.push(seg);
      }
    }
    segs = dropTexture(segs.filter(function (sg) {
      // verticals in a photo stay within ~20° of upright; steeper ones are diagonals (patterns, stairs)
      return sg.kind === 'h' || Math.abs(Math.atan2(sg.x2 - sg.x1, sg.y2 - sg.y1)) < 20 * DEG;
    }), Math.max(w, h));
    var nRefined = 0;
    if (opts.refine !== false && scale < 0.8) {
      var R = 2.5 / scale + 2;
      segs.forEach(function (sg) { if (refineSegment(gray, w, h, sg, R)) nRefined++; });
    }
    return { segments: segs, width: w, height: h, workScale: scale, edgeCount: nPts, refined: nRefined };
  }

  // Wallpaper, tiles, blinds and fabric make families of many short parallel lines close
  // together. Real edges to check (frames, shelves) don't, so such families are dropped.
  function dropTexture(segs, maxSide) {
    var info = segs.map(function (sg) {
      return { a: Math.atan2(sg.y2 - sg.y1, sg.x2 - sg.x1), mx: (sg.x1 + sg.x2) / 2, my: (sg.y1 + sg.y2) / 2, L: sg.length };
    });
    return segs.filter(function (sg, i) {
      var me = info[i];
      if (me.L > 0.25 * maxSide) return true; // long edges are never texture
      var n = 0;
      for (var j = 0; j < segs.length; j++) {
        if (j === i) continue;
        var o = info[j], da = Math.abs(o.a - me.a); if (da > Math.PI) da = 2 * Math.PI - da;
        if (da > 3 * DEG || o.L < me.L * 0.5 || o.L > me.L * 2) continue;
        if (Math.hypot(o.mx - me.mx, o.my - me.my) > 1.2 * me.L) continue;
        n++;
      }
      return n < 8;
    });
  }

  // Re-measure a segment on the original, full-resolution pixels. Detection runs on a
  // shrunken copy for speed; this walks along the found line, locates the edge to
  // sub-pixel precision in each cross-section, and refits with outlier rejection.
  // Returns true and updates the segment in place when the refit is trustworthy.
  function refineSegment(gray, w, h, sg, R) {
    var L = Math.hypot(sg.x2 - sg.x1, sg.y2 - sg.y1);
    if (L < 8) return false;
    var ux = (sg.x2 - sg.x1) / L, uy = (sg.y2 - sg.y1) / L, nx = -uy, ny = ux;
    var stepT = Math.max(1, L / 500), nS = Math.floor(L / stepT) + 1;
    var half = Math.ceil(R * 2), nK = 2 * half + 1; // offsets -R..R in 0.5 px steps
    function sample(x, y) {
      if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
      var x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
      return gray[i] * (1 - fx) * (1 - fy) + gray[i + 1] * fx * (1 - fy) + gray[i + w] * (1 - fx) * fy + gray[i + w + 1] * fx * fy;
    }
    var D = new Float32Array(nS * nK), prof = new Float32Array(nK), valid = new Uint8Array(nS);
    var signAcc = 0, a, k;
    for (a = 0; a < nS; a++) {
      var t = a * stepT, bx = sg.x1 + ux * t, by = sg.y1 + uy * t, ok = true;
      for (k = 0; k < nK; k++) {
        var o = (k - half) * 0.5, qx = bx + nx * o, qy = by + ny * o;
        // average 3 samples along the line to tame pixel noise
        var v = (sample(qx - ux, qy - uy) + sample(qx, qy) + sample(qx + ux, qy + uy)) / 3;
        if (v !== v) { ok = false; break; }
        prof[k] = v;
      }
      if (!ok) continue;
      valid[a] = 1;
      var best = 0, bestV = 0;
      for (k = 2; k < nK - 2; k++) {
        var d = prof[k + 2] - prof[k - 2];
        D[a * nK + k] = d;
        if (Math.abs(d) > Math.abs(bestV)) { bestV = d; best = k; }
      }
      // polarity vote, weighted toward the centre where the detected edge is
      signAcc += D[a * nK + half] + 0.5 * (D[a * nK + half - 1] + D[a * nK + half + 1]);
    }
    var sgn = signAcc >= 0 ? 1 : -1;
    var xs = [], ys = [];
    for (a = 0; a < nS; a++) {
      if (!valid[a]) continue;
      var base = a * nK, mx = 0;
      for (k = 2; k < nK - 2; k++) { var dv = sgn * D[base + k]; if (dv > mx) mx = dv; }
      if (mx <= 0) continue;
      // the strong peak nearest to the detected line
      var pk = -1, pd = 1e9;
      for (k = 3; k < nK - 3; k++) {
        var c = sgn * D[base + k];
        if (c >= 0.5 * mx && c >= sgn * D[base + k - 1] && c >= sgn * D[base + k + 1] && Math.abs(k - half) < pd) { pd = Math.abs(k - half); pk = k; }
      }
      if (pk < 0) continue;
      var m1 = sgn * D[base + pk - 1], m0 = sgn * D[base + pk], m2 = sgn * D[base + pk + 1];
      var den = m1 - 2 * m0 + m2, off = den < 0 ? 0.5 * (m1 - m2) / den : 0;
      if (off > 0.5) off = 0.5; else if (off < -0.5) off = -0.5;
      var oo = (pk - half + off) * 0.5, tt = a * stepT;
      xs.push(sg.x1 + ux * tt + nx * oo); ys.push(sg.y1 + uy * tt + ny * oo);
    }
    if (xs.length < Math.max(8, 0.5 * nS)) return false;
    var keep = xs.map(function () { return true; }), fit = null, mom = null, nIn = 0;
    for (var it = 0; it < 4; it++) {
      mom = emptyMoments(); nIn = 0;
      for (a = 0; a < xs.length; a++) if (keep[a]) { addPoint(mom, xs[a], ys[a]); nIn++; }
      if (nIn < 8) return false;
      fit = fitMoments(mom);
      var res = [], fnx = -fit.dy, fny = fit.dx;
      for (a = 0; a < xs.length; a++) res.push(Math.abs((xs[a] - fit.cx) * fnx + (ys[a] - fit.cy) * fny));
      var sorted = res.filter(function (_, i2) { return keep[i2]; }).sort(function (p1, p2) { return p1 - p2; });
      var sigma = Math.max(0.25, 1.4826 * sorted[sorted.length >> 1]);
      for (a = 0; a < xs.length; a++) keep[a] = res[a] <= 2.5 * sigma;
    }
    if (nIn < Math.max(8, 0.45 * nS)) return false;
    // the refit must stay close to the detected line (else it latched onto a neighbour)
    var dAng = Math.abs(Math.asin(Math.max(-1, Math.min(1, ux * fit.dy - uy * fit.dx)))) / DEG;
    if (dAng > 1.5) return false;
    var t1 = (sg.x1 - fit.cx) * fit.dx + (sg.y1 - fit.cy) * fit.dy, t2 = (sg.x2 - fit.cx) * fit.dx + (sg.y2 - fit.cy) * fit.dy;
    var sumT2 = 0;
    for (a = 0; a < xs.length; a++) if (keep[a]) { var tp = (xs[a] - fit.cx) * fit.dx + (ys[a] - fit.cy) * fit.dy; sumT2 += tp * tp; }
    sg.x1 = fit.cx + t1 * fit.dx; sg.y1 = fit.cy + t1 * fit.dy;
    sg.x2 = fit.cx + t2 * fit.dx; sg.y2 = fit.cy + t2 * fit.dy;
    sg.n = nIn; sg.rms = fit.rms; sg.moments = mom; sg.refined = true;
    sg.sigmaDeg = Math.atan2(Math.max(fit.rms, 0.05), Math.sqrt(Math.max(sumT2, 1))) / DEG;
    normalizeDirection(sg);
    sg.length = Math.hypot(sg.x2 - sg.x1, sg.y2 - sg.y1);
    return true;
  }

  function scaleMoments(m, k) {
    return { n: m.n, sx: m.sx * k, sy: m.sy * k, sxx: m.sxx * k * k, sxy: m.sxy * k * k, syy: m.syy * k * k };
  }

  // Horizontal segments run left->right, vertical segments run top->bottom.
  function normalizeDirection(s) {
    var swap = s.kind === 'h' ? s.x2 < s.x1 : s.y2 < s.y1;
    if (swap) { var tx = s.x1, ty = s.y1; s.x1 = s.x2; s.y1 = s.y2; s.x2 = tx; s.y2 = ty; }
  }

  function detectSegments(rgba, w, h, options) {
    return detectSegmentsGray(rgbaToGray(rgba, w, h), w, h, options);
  }

  // Detect inside a window of the full-resolution image (used when the user taps a small
  // object): the window is analysed at native resolution, results are in full-image coordinates.
  function detectRegion(gray, w, h, x0, y0, cw, ch, options) {
    x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0));
    cw = Math.min(w - x0, Math.round(cw)); ch = Math.min(h - y0, Math.round(ch));
    var sub = new Float32Array(cw * ch);
    for (var y = 0; y < ch; y++) sub.set(gray.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + cw), y * cw);
    var det = detectSegmentsGray(sub, cw, ch, Object.assign({ minLenFrac: 0.05, maxDim: 1400 }, options || {}));
    det.segments.forEach(function (sg) {
      var m = sg.moments, n = m.n;
      sg.moments = { n: n, sx: m.sx + n * x0, sy: m.sy + n * y0, sxx: m.sxx + 2 * x0 * m.sx + n * x0 * x0,
        sxy: m.sxy + x0 * m.sy + y0 * m.sx + n * x0 * y0, syy: m.syy + 2 * y0 * m.sy + n * y0 * y0 };
      sg.x1 += x0; sg.x2 += x0; sg.y1 += y0; sg.y2 += y0;
    });
    return det.segments;
  }

  // Tap handling end to end: try the whole-photo segments first, then look closer.
  // result: output of analyze(). Returns a measured selection or null.
  function selectFromTap(gray, w, h, result, px, py, minBox) {
    var cam = result.camera, frame = result.frame, diag = Math.hypot(w, h);
    var sel = selectAt(result.segments, cam, px, py, minBox);
    var small = sel && sel.type === 'rect' && Math.min(sel.box.x1 - sel.box.x0, sel.box.y1 - sel.box.y0) < 0.05 * diag;
    if (gray && (!sel || small || sel.type !== 'rect')) {
      var halves = [0.09 * Math.min(w, h), 0.2 * Math.min(w, h)];
      for (var i = 0; i < halves.length; i++) {
        var hf = halves[i];
        var segs = mergeCollinear(detectRegion(gray, w, h, px - hf, py - hf, 2 * hf, 2 * hf), 2 * hf * 1.414);
        tiltSegments(segs, cam, frame);
        var s2 = selectAt(segs, cam, px, py, minBox);
        if (s2 && (s2.type === 'rect' || !sel)) { sel = s2; sel.local = true; break; }
      }
    }
    return sel ? resolveSelection(sel, result) : null;
  }

  // Merge segments that lie on the same line and overlap or touch.
  function mergeCollinear(segs, diag) {
    var out = segs.slice();
    var changed = true;
    while (changed) {
      changed = false;
      outer:
      for (var i = 0; i < out.length; i++) {
        for (var j = i + 1; j < out.length; j++) {
          var a = out[i], b = out[j];
          if (a.kind !== b.kind) continue;
          var aa = Math.atan2(a.y2 - a.y1, a.x2 - a.x1), ba = Math.atan2(b.y2 - b.y1, b.x2 - b.x1);
          var da = Math.abs(aa - ba); if (da > Math.PI) da = 2 * Math.PI - da;
          if (da > 1.0 * DEG) continue;
          var ux = Math.cos(aa), uy = Math.sin(aa), nx = -uy, ny = ux;
          var d1 = Math.abs((b.x1 - a.x1) * nx + (b.y1 - a.y1) * ny);
          var d2 = Math.abs((b.x2 - a.x1) * nx + (b.y2 - a.y1) * ny);
          var tol = Math.max(1.5, diag * 0.0006);
          if (d1 > tol || d2 > tol) continue;
          var ta1 = 0, ta2 = (a.x2 - a.x1) * ux + (a.y2 - a.y1) * uy;
          var tb1 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy, tb2 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
          var gap = Math.max(tb1, ta1) - Math.min(tb2, ta2);
          if (gap > diag * 0.04) continue;
          out[i] = combine(a, b);
          out.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
    return out;
  }

  function combine(a, b) {
    var m = mergeMoments(a.moments, b.moments), f = fitMoments(m);
    var pts = [[a.x1, a.y1], [a.x2, a.y2], [b.x1, b.y1], [b.x2, b.y2]];
    var tmin = Infinity, tmax = -Infinity;
    pts.forEach(function (p) { var t = (p[0] - f.cx) * f.dx + (p[1] - f.cy) * f.dy; if (t < tmin) tmin = t; if (t > tmax) tmax = t; });
    var s = {
      x1: f.cx + tmin * f.dx, y1: f.cy + tmin * f.dy, x2: f.cx + tmax * f.dx, y2: f.cy + tmax * f.dy,
      n: m.n, rms: f.rms, kind: a.kind, moments: m,
      sigmaDeg: Math.min(a.sigmaDeg, b.sigmaDeg) * 0.9
    };
    normalizeDirection(s);
    s.length = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    return s;
  }

  // ----------------------------------------------------------- 3D geometry

  function v3(x, y, z) { return [x, y, z]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function norm(a) { var l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function scl(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }

  // Camera: pinhole, principal point at image centre. f in pixels.
  // focal35: 35mm-equivalent focal length (diagonal convention). Phones are ~24-28mm.
  function makeCamera(w, h, focal35) {
    var diag = Math.hypot(w, h);
    return { w: w, h: h, cx: w / 2, cy: h / 2, f: (focal35 || 26) / 43.27 * diag, focal35: focal35 || 26 };
  }
  function ray(cam, u, v) { return [(u - cam.cx) / cam.f, (v - cam.cy) / cam.f, 1]; }

  // Gravity in camera coordinates (x right, y down, z forward) from DeviceOrientation
  // beta/gamma (degrees) and the screen orientation angle (degrees).
  // Derived from the W3C spec: device-frame gravity = (sin g cos b, -sin b, -cos g cos b).
  function deviceGravity(betaDeg, gammaDeg) {
    var b = betaDeg * DEG, g = gammaDeg * DEG;
    return [Math.sin(g) * Math.cos(b), -Math.sin(b), -Math.cos(g) * Math.cos(b)];
  }
  function gravityFromOrientation(betaDeg, gammaDeg, screenAngleDeg) {
    return deviceToCamera(deviceGravity(betaDeg, gammaDeg), screenAngleDeg);
  }
  // Device frame (x right, y up, z out of the screen) -> back-camera image frame
  // (x right, y down, z forward), for the given screen orientation angle.
  function deviceToCamera(gd, screenAngleDeg) {
    var a = (screenAngleDeg || 0) * DEG;
    var gdx = gd[0], gdy = gd[1], gdz = gd[2];
    var ux = gdx, uy = -gdy; // portrait image coords
    var x = ux * Math.cos(a) + uy * Math.sin(a);
    var y = -ux * Math.sin(a) + uy * Math.cos(a);
    return norm([x, y, -gdz]);
  }

  // roll: angle (degrees, clockwise on screen) at which true horizontal appears in the image.
  // pitch: degrees the camera is aimed above horizontal.
  function rollPitch(g) {
    return { roll: Math.atan2(-g[0], g[1]) / DEG, pitch: Math.asin(Math.max(-1, Math.min(1, -g[2]))) / DEG };
  }

  // Robust estimate of gravity from near-vertical segments: every 3D vertical line's
  // image plane contains the gravity direction, so gravity is the vector most
  // perpendicular to all their plane normals (smallest eigenvector, IRLS with Cauchy weights).
  function gravityFromVerticals(segs, cam) {
    var vs = segs.filter(function (s) { return s.kind === 'v'; });
    if (vs.length < 2) return null;
    var ns = vs.map(function (s) { return norm(cross(ray(cam, s.x1, s.y1), ray(cam, s.x2, s.y2))); });
    var wts = vs.map(function (s) { return s.length; });
    var g = [0, 1, 0];
    var scale = 0.02; // ~1.1 deg
    for (var it = 0; it < 15; it++) {
      var M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], tw = 0;
      for (var i = 0; i < ns.length; i++) {
        var r = dot(ns[i], g) / scale;
        var w = wts[i] / (1 + r * r);
        tw += w;
        for (var a = 0; a < 3; a++) for (var b = 0; b < 3; b++) M[a][b] += w * ns[i][a] * ns[i][b];
      }
      var e = smallestEigenvector(M);
      if (e[1] < 0) e = scl(e, -1);
      g = e;
      if (it === 4) scale = 0.01;
    }
    // count how many verticals agree within ~1 degree
    var support = 0, supportLen = 0, ids = [];
    for (var k = 0; k < ns.length; k++) if (Math.abs(dot(ns[k], g)) < 0.0175) { support++; supportLen += wts[k]; ids.push(vs[k].id); }
    if (support < 2) return null;
    return { g: g, support: support, supportLen: supportLen, ids: ids };
  }

  // Jacobi eigen-decomposition for a symmetric 3x3; returns eigenvector of smallest eigenvalue.
  function smallestEigenvector(A) {
    var a = [A[0].slice(), A[1].slice(), A[2].slice()];
    var V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (var sweep = 0; sweep < 50; sweep++) {
      var off = a[0][1] * a[0][1] + a[0][2] * a[0][2] + a[1][2] * a[1][2];
      if (off < 1e-30) break;
      for (var p = 0; p < 2; p++) for (var q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        var theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        var t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        var c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (var k = 0; k < 3; k++) {
          var akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq;
        }
        for (k = 0; k < 3; k++) {
          var apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk;
        }
        for (k = 0; k < 3; k++) {
          var vkp = V[k][p], vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
        }
      }
    }
    var idx = 0;
    if (a[1][1] < a[idx][idx]) idx = 1;
    if (a[2][2] < a[idx][idx]) idx = 2;
    return norm([V[0][idx], V[1][idx], V[2][idx]]);
  }

  // Frame of reference on the wall: g (down), wall normal w (assumed: the wall faces the
  // camera horizontally, i.e. the photo is taken straight on, any up/down aim), h (right).
  function wallFrame(g, wallNormal) {
    g = norm(g);
    var z = wallNormal || [0, 0, 1];
    var w = norm(sub(z, scl(g, dot(z, g))));
    var h = norm(cross(g, w));
    if (h[0] < 0) h = scl(h, -1);
    return { g: g, w: w, h: h };
  }

  // Tilt of an image segment as a line on the wall.
  // kind 'h': degrees, + = right end higher. kind 'v': degrees, + = top leans right.
  function segmentTilt(cam, frame, x1, y1, x2, y2, kind) {
    var n = cross(ray(cam, x1, y1), ray(cam, x2, y2));
    var d = norm(cross(n, frame.w));
    if (kind === 'h') {
      if (dot(d, frame.h) < 0) d = scl(d, -1);
      return Math.asin(Math.max(-1, Math.min(1, -dot(d, frame.g)))) / DEG;
    }
    if (dot(d, frame.g) > 0) d = scl(d, -1); // point up
    return Math.asin(Math.max(-1, Math.min(1, dot(d, frame.h)))) / DEG;
  }

  // ------------------------------------------------------------- items

  // Group segments into items: rectangles (frames, cabinets, windows), then lone edges.
  function buildItems(segs, cam, frame, strict) {
    var diag = Math.hypot(cam.w, cam.h);
    segs.forEach(function (s, i) {
      s.id = i;
      s.tilt = segmentTilt(cam, frame, s.x1, s.y1, s.x2, s.y2, s.kind);
    });
    var hs = segs.filter(function (s) { return s.kind === 'h'; });
    var vs = segs.filter(function (s) { return s.kind === 'v'; });
    function yAt(s, x) { return s.y1 + (s.y2 - s.y1) * (x - s.x1) / ((s.x2 - s.x1) || 1e-9); }
    function xAt(s, y) { return s.x1 + (s.x2 - s.x1) * (y - s.y1) / ((s.y2 - s.y1) || 1e-9); }
    var tol = diag * 0.025;

    var rects = [];
    for (var i = 0; i < hs.length; i++) for (var j = 0; j < hs.length; j++) {
      var top = hs[i], bot = hs[j];
      if (i === j) continue;
      var L = Math.max(top.x1, bot.x1), R = Math.min(top.x2, bot.x2);
      var shorter = Math.min(top.length, bot.length);
      if (R - L < 0.6 * shorter) continue;
      if (Math.max(top.length, bot.length) > 1.6 * shorter) continue;
      var mid = (L + R) / 2, gapY = yAt(bot, mid) - yAt(top, mid);
      if (gapY < diag * 0.012) continue;
      // find left and right sides
      var xl = (top.x1 + bot.x1) / 2, xr = (top.x2 + bot.x2) / 2;
      var yt = yAt(top, mid), yb = yAt(bot, mid);
      var left = null, right = null;
      for (var k = 0; k < vs.length; k++) {
        var v = vs[k];
        var cover = Math.min(v.y2, yb) - Math.max(v.y1, yt);
        if (cover < 0.5 * gapY) continue;
        // the side must not run far past the top or bottom edge: that would be a
        // different, bigger box (e.g. a TV's sides paired with the stand below it)
        var endTol = Math.max(0.22 * gapY, 6);
        if (v.y1 < yt - endTol || v.y2 > yb + endTol) continue;
        // and must actually reach close to both edges
        if (v.y1 > yt + endTol || v.y2 < yb - endTol) continue;
        var vx = xAt(v, (yt + yb) / 2);
        if (Math.abs(vx - xl) < tol && (!left || v.length > left.length)) left = v;
        if (Math.abs(vx - xr) < tol && (!right || v.length > right.length)) right = v;
      }
      if (!left || !right || left === right) continue;
      // a real frame on the wall is a rectangle: top and bottom parallel, sides parallel, and
      // sides square to the top. Furniture seen in perspective fails this.
      var ht = (top.tilt + bot.tilt) / 2, vl = (left.tilt + right.tilt) / 2;
      if (strict && (Math.abs(top.tilt - bot.tilt) > 2 || Math.abs(left.tilt - right.tilt) > 2.5 || Math.abs(ht + vl) > 2.5)) continue;
      rects.push({ top: top, bot: bot, left: left, right: right, area: (xr - xl) * gapY });
    }
    rects.sort(function (a, b) { return b.area - a.area; });
    var usedSeg = {}, items = [];
    var chosen = [];
    rects.forEach(function (r) {
      var ids = [r.top.id, r.bot.id, r.left.id, r.right.id];
      if (ids.some(function (id) { return usedSeg[id]; })) {
        // nested inside an already chosen rectangle? absorb its segments into that item
        return;
      }
      var bx = { x0: Math.min(r.left.x1, r.left.x2), x1: Math.max(r.right.x1, r.right.x2), y0: Math.min(r.top.y1, r.top.y2), y1: Math.max(r.bot.y1, r.bot.y2) };
      for (var c = 0; c < chosen.length; c++) {
        var cb = chosen[c].box;
        if (bx.x0 >= cb.x0 - tol && bx.x1 <= cb.x1 + tol && bx.y0 >= cb.y0 - tol && bx.y1 <= cb.y1 + tol) {
          // Average aligned moldings only. An independently rotated inner
          // picture must not bias its enclosing frame.
          var outer = chosen[c].r;
          if (Math.abs(r.top.tilt - outer.top.tilt) > 0.5 ||
              Math.abs(r.left.tilt - outer.left.tilt) > 0.5) continue;
          ids.forEach(function (id) { usedSeg[id] = true; });
          chosen[c].inner.push(r);
          return;
        }
      }
      ids.forEach(function (id) { usedSeg[id] = true; });
      chosen.push({ r: r, box: bx, inner: [] });
    });
    chosen.forEach(function (c) {
      var r = c.r;
      var hsegs = [r.top, r.bot], vsegs = [r.left, r.right];
      c.inner.forEach(function (ir) { hsegs.push(ir.top, ir.bot); vsegs.push(ir.left, ir.right); });
      items.push(makeItem('rect', hsegs, vsegs, c.box));
    });

    // edges that sit inside a frame (picture border, mat, glass) belong to that frame
    function inside(s, b) {
      return Math.min(s.x1, s.x2) >= b.x0 - tol && Math.max(s.x1, s.x2) <= b.x1 + tol &&
             Math.min(s.y1, s.y2) >= b.y0 - tol && Math.max(s.y1, s.y2) <= b.y1 + tol;
    }
    chosen.forEach(function (c) {
      c.extraH = []; c.extraV = [];
      segs.forEach(function (s) {
        if (usedSeg[s.id] || !inside(s, c.box)) return;
        usedSeg[s.id] = true;
        (s.kind === 'h' ? c.extraH : c.extraV).push(s);
      });
    });
    chosen.forEach(function (c, ci) {
      var it = items[ci];
      c.extraH.forEach(function (s) { it.inner.push(s.id); });
      c.extraV.forEach(function (s) { it.inner.push(s.id); });
    });

    // remaining horizontals: group close parallel edges (e.g. shelf top + bottom)
    var restH = hs.filter(function (s) { return !usedSeg[s.id]; }).sort(function (a, b) { return b.length - a.length; });
    var groups = [];
    restH.forEach(function (s) {
      for (var g = 0; g < groups.length; g++) {
        var base = groups[g][0];
        var L2 = Math.max(base.x1, s.x1), R2 = Math.min(base.x2, s.x2);
        if (R2 - L2 < 0.5 * s.length || Math.abs(base.tilt - s.tilt) > 1.5) continue;
        var m2 = (L2 + R2) / 2;
        if (Math.abs(yAt(base, m2) - yAt(s, m2)) < diag * 0.03) { groups[g].push(s); return; }
      }
      groups.push([s]);
    });
    groups.forEach(function (g) { items.push(makeItem('edge', g, [], null)); });

    // remaining verticals: group close parallel edges (both sides of a door post or cabinet side)
    var restV = vs.filter(function (s) { return !usedSeg[s.id]; }).sort(function (a, b) { return b.length - a.length; });
    var vgroups = [];
    restV.forEach(function (s) {
      for (var g = 0; g < vgroups.length; g++) {
        var base = vgroups[g][0];
        var T = Math.max(base.y1, s.y1), B = Math.min(base.y2, s.y2);
        if (B - T < 0.5 * s.length || Math.abs(base.tilt - s.tilt) > 1.5) continue;
        var m2 = (T + B) / 2;
        if (Math.abs(xAt(base, m2) - xAt(s, m2)) < diag * 0.03) { vgroups[g].push(s); return; }
      }
      vgroups.push([s]);
    });
    vgroups.forEach(function (g) { items.push(makeItem('vertical', [], g, null)); });

    var order = { rect: 0, edge: 1, vertical: 2 };
    items.sort(function (a, b) { return order[a.type] - order[b.type] || b.weight - a.weight; });
    return items;
  }

  function makeItem(type, hsegs, vsegs, box) {
    function wmean(list) {
      var tw = 0, acc = 0, sig = 0;
      list.forEach(function (s) { tw += s.length; acc += s.tilt * s.length; });
      list.forEach(function (s) { sig += Math.pow(s.length / tw, 2) * s.sigmaDeg * s.sigmaDeg; });
      return tw ? { tilt: acc / tw, sigma: Math.sqrt(sig), len: tw } : null;
    }
    var hm = wmean(hsegs), vm = wmean(vsegs);
    var item = {
      type: type, hsegs: hsegs.map(function (s) { return s.id; }), vsegs: vsegs.map(function (s) { return s.id; }),
      box: box, inner: [], tilt: null, sigma: null, lean: null, weight: (hm ? hm.len : 0) + (vm ? vm.len : 0)
    };
    if (hm) { item.tilt = hm.tilt; item.sigma = hm.sigma; }
    if (vm) { item.lean = vm.tilt; if (!hm) item.sigma = vm.sigma; }
    // frames: combine horizontal edges and the rotation implied by the sides
    if (type === 'rect' && hm && vm) {
      item.combined = (hm.tilt * hm.len + (-vm.tilt) * vm.len) / (hm.len + vm.len);
      item.sigma = Math.hypot(hm.len * hm.sigma, vm.len * vm.sigma) / (hm.len + vm.len);
      item.disagree = Math.abs(hm.tilt + vm.tilt);
      item.hShare = hm.len / (hm.len + vm.len);
    }
    return item;
  }

  // Degrees of change in a horizontal reading per degree of error in the wall's angle.
  function yawSensitivity(cam, frame, sg) {
    var k = cross(frame.g, frame.w);
    var at = function (yd) {
      var c = Math.cos(yd * DEG), sn = Math.sin(yd * DEG);
      var w = norm([frame.w[0] * c + k[0] * sn, frame.w[1] * c + k[1] * sn, frame.w[2] * c + k[2] * sn]);
      return segmentTilt(cam, wallFrame(frame.g, w), sg.x1, sg.y1, sg.x2, sg.y2, 'h');
    };
    return Math.abs(at(1) - at(-1)) / 2;
  }

  function tiltSegments(list, cam, frame) {
    list.forEach(function (sg) { sg.tilt = segmentTilt(cam, frame, sg.x1, sg.y1, sg.x2, sg.y2, sg.kind); });
    return list;
  }

  // ---------------------------------------------------------- tap to select
  // Find the object under a tapped point: the smallest box whose four sides surround the
  // tap (then grown outward over frame mouldings), or the single edge right under the tap.
  // segs: segments with .tilt set. minBox: only accept boxes strictly larger than this one.
  function selectAt(segs, cam, px, py, minBox) {
    var diag = Math.hypot(cam.w, cam.h), T = diag * 0.003;
    var hs = segs.filter(function (q) { return q.kind === 'h'; }), vs = segs.filter(function (q) { return q.kind === 'v'; });
    function yAt(q, x) { return q.y1 + (q.y2 - q.y1) * (x - q.x1) / ((q.x2 - q.x1) || 1e-9); }
    function xAt(q, y) { return q.x1 + (q.x2 - q.x1) * (y - q.y1) / ((q.y2 - q.y1) || 1e-9); }
    function distTo(q) {
      var dx = q.x2 - q.x1, dy = q.y2 - q.y1, t = ((px - q.x1) * dx + (py - q.y1) * dy) / (dx * dx + dy * dy);
      t = Math.max(0, Math.min(1, t));
      return Math.hypot(px - (q.x1 + t * dx), py - (q.y1 + t * dy));
    }
    function cands(list, isH, sign) {
      var out = [];
      list.forEach(function (q) {
        var m = 0.1 * q.length;
        if (isH) { if (px < q.x1 - m || px > q.x2 + m) return; var d = sign * (yAt(q, px) - py); if (d > 0) out.push({ q: q, d: d }); }
        else { if (py < q.y1 - m || py > q.y2 + m) return; var d2 = sign * (xAt(q, py) - px); if (d2 > 0) out.push({ q: q, d: d2 }); }
      });
      out.sort(function (a, b) { return a.d - b.d; });
      return out.slice(0, 7).map(function (o) { return o.q; });
    }
    function fitsH(q, xl, xr, slack) {
      var W = xr - xl, cov = (Math.min(q.x2, xr) - Math.max(q.x1, xl)) / W;
      return cov >= 0.55 && q.x1 >= xl - slack * W - T && q.x2 <= xr + slack * W + T;
    }
    function fitsV(q, yt, yb, slack) {
      var H = yb - yt, cov = (Math.min(q.y2, yb) - Math.max(q.y1, yt)) / H;
      return cov >= 0.55 && q.y1 >= yt - slack * H - T && q.y2 <= yb + slack * H + T;
    }
    var above = cands(hs, true, -1), below = cands(hs, true, 1), left = cands(vs, false, -1), right = cands(vs, false, 1);
    var best = null;
    function reachV(q, yt, yb) { var H = yb - yt; return q.y1 <= yt + 0.22 * H && q.y2 >= yb - 0.22 * H; }
    function consider(top, bot, lf, rt) {
      var missing = (top ? 0 : 1) + (bot ? 0 : 1) + (lf ? 0 : 1) + (rt ? 0 : 1);
      if (missing > 1) return;
      // a missing side (hidden behind objects, or too faint) is placed where its two neighbours end
      var yt = top ? yAt(top, px) : (lf.y1 + rt.y1) / 2, yb = bot ? yAt(bot, px) : (lf.y2 + rt.y2) / 2;
      var xl = lf ? xAt(lf, py) : (top.x1 + bot.x1) / 2, xr = rt ? xAt(rt, py) : (top.x2 + bot.x2) / 2;
      var W = xr - xl, H = yb - yt;
      if (W < 8 || H < 8 || px <= xl || px >= xr || py <= yt || py >= yb) return;
      if (!top || !bot) { if (Math.abs(lf.y1 - rt.y1) > 0.15 * H + T || Math.abs(lf.y2 - rt.y2) > 0.15 * H + T) return; }
      if (!lf || !rt) { if (Math.abs(top.x1 - bot.x1) > 0.15 * W + T || Math.abs(top.x2 - bot.x2) > 0.15 * W + T) return; }
      if (minBox && !(xl <= minBox.x0 + 2 && xr >= minBox.x1 - 2 && yt <= minBox.y0 + 2 && yb >= minBox.y1 - 2 && W * H > 1.15 * (minBox.x1 - minBox.x0) * (minBox.y1 - minBox.y0))) return;
      if ((top && !fitsH(top, xl, xr, 0.1)) || (bot && !fitsH(bot, xl, xr, 0.1))) return;
      if ((lf && (!fitsV(lf, yt, yb, 0.1) || !reachV(lf, yt, yb))) || (rt && (!fitsV(rt, yt, yb, 0.1) || !reachV(rt, yt, yb)))) return;
      // a rectangle on the wall: opposite sides parallel
      if ((top && bot && Math.abs(top.tilt - bot.tilt) > 3) || (lf && rt && Math.abs(lf.tilt - rt.tilt) > 3)) return;
      var area = W * H;
      if (!best || missing < best.missing || (missing === best.missing && area < best.area))
        best = { top: top, bot: bot, left: lf, right: rt, area: area, missing: missing, box: { x0: xl, x1: xr, y0: yt, y1: yb } };
    }
    above.forEach(function (top) { below.forEach(function (bot) { left.forEach(function (lf) { right.forEach(function (rt) { consider(top, bot, lf, rt); }); }); }); });
    if (!best) {
      left.forEach(function (lf) { right.forEach(function (rt) {
        above.forEach(function (top) { consider(top, null, lf, rt); });
        below.forEach(function (bot) { consider(null, bot, lf, rt); });
      }); });
      above.forEach(function (top) { below.forEach(function (bot) {
        left.forEach(function (lf) { consider(top, bot, lf, null); });
        right.forEach(function (rt) { consider(top, bot, null, rt); });
      }); });
    }

    if (best) {
      // grow outward across mouldings / mats: a parallel edge just outside replaces the side
      for (var round = 0; round < 3; round++) {
        var yt = best.box.y0, yb = best.box.y1, xl = best.box.x0, xr = best.box.x1, W = xr - xl, H = yb - yt, grew = false;
        var pick = function (list, isH, cur, lo, hi) {
          var found = null, fd = 1e9;
          list.forEach(function (q) {
            if (q === cur || Math.abs(q.tilt - cur.tilt) > 1.5) return;
            var pos = isH ? yAt(q, px) : xAt(q, py);
            if (pos <= lo || pos >= hi) return;
            if (isH ? !fitsH(q, xl, xr, 0.15) : !fitsV(q, yt, yb, 0.15)) return;
            var d = Math.abs(pos - (isH ? yAt(cur, px) : xAt(cur, py)));
            if (d < fd) { fd = d; found = q; }
          });
          return found;
        };
        var g = Math.max(0.12 * Math.min(W, H), T * 2), n;
        if (best.top && (n = pick(hs, true, best.top, yt - g, yt))) { best.top = n; best.box.y0 = yAt(n, px); grew = true; }
        if (best.bot && (n = pick(hs, true, best.bot, yb, yb + g))) { best.bot = n; best.box.y1 = yAt(n, px); grew = true; }
        if (best.left && (n = pick(vs, false, best.left, xl - g, xl))) { best.left = n; best.box.x0 = xAt(n, py); grew = true; }
        if (best.right && (n = pick(vs, false, best.right, xr, xr + g))) { best.right = n; best.box.x1 = xAt(n, py); grew = true; }
        if (!grew) break;
      }
    }
    // nearest single edge to the finger; horizontals are preferred (they are what gets levelled)
    var near = null, nd = diag * 0.03, nearRaw = 1e9;
    segs.forEach(function (q) {
      var d = distTo(q), dw = q.kind === 'h' ? d : d * 1.6;
      if (dw < nd) { nd = dw; near = q; nearRaw = d; }
    });

    if (best) {
      var b = best.box;
      var sides = [best.top, best.bot, best.left, best.right];
      var some = function (arr) { return arr.filter(function (q) { return !!q; }); };
      // the box wins unless the finger is right on some other line
      var onLine = near && sides.indexOf(near) < 0 && nearRaw < Math.min(diag * 0.006, 0.12 * Math.min(b.x1 - b.x0, b.y1 - b.y0));
      if (!onLine) return { type: 'rect', hsegs: some([best.top, best.bot]), vsegs: some([best.left, best.right]), box: b, sidesFound: 4 - best.missing };
    }
    if (near) {
      var isH = near.kind === 'h', grp = [near];
      (isH ? hs : vs).forEach(function (q) {
        if (q === near || Math.abs(q.tilt - near.tilt) > 1.5) return;
        var lo = Math.max(isH ? q.x1 : q.y1, isH ? near.x1 : near.y1), hi = Math.min(isH ? q.x2 : q.y2, isH ? near.x2 : near.y2);
        if (hi - lo < 0.5 * Math.min(q.length, near.length)) return;
        var mid = (lo + hi) / 2, d = isH ? Math.abs(yAt(q, mid) - yAt(near, mid)) : Math.abs(xAt(q, mid) - xAt(near, mid));
        if (d < diag * 0.02) grp.push(q);
      });
      return isH ? { type: 'edge', hsegs: grp, vsegs: [], box: null } : { type: 'vertical', hsegs: [], vsegs: grp, box: null };
    }
    return null;
  }

  // Reading for a selection (segments must carry .tilt for the current reference).
  function measureSelection(sel, cam, frame) {
    function wmean(list) {
      var tw = 0, acc = 0, sig = 0;
      list.forEach(function (q) { tw += q.length; acc += q.tilt * q.length; });
      list.forEach(function (q) { sig += Math.pow(q.length / tw, 2) * q.sigmaDeg * q.sigmaDeg; });
      return tw ? { tilt: acc / tw, sigma: Math.sqrt(sig), len: tw } : null;
    }
    var hm = wmean(sel.hsegs), vm = wmean(sel.vsegs);
    var out = { type: sel.type, box: sel.box, segs: sel.hsegs.concat(sel.vsegs), hsegs: sel.hsegs, vsegs: sel.vsegs, sidesFound: sel.sidesFound, tilt: hm ? hm.tilt : null, lean: vm ? vm.tilt : null,
      sigma: hm ? hm.sigma : vm.sigma, weight: (hm ? hm.len : 0) + (vm ? vm.len : 0), disagree: 0, hShare: 1, yawSens: 0, selected: true };
    if (hm) out.yawSens = yawSensitivity(cam, frame, sel.hsegs[0]);
    if (sel.type === 'rect' && hm && vm) {
      out.disagree = Math.abs(hm.tilt + vm.tilt);
      out.hShare = hm.len / (hm.len + vm.len);
      // top/bottom and the sides are two independent measurements of the same rotation
      out.value = (hm.tilt * hm.len - vm.tilt * vm.len) / (hm.len + vm.len);
      out.sigma = Math.sqrt(Math.pow(out.hShare * hm.sigma, 2) + Math.pow((1 - out.hShare) * vm.sigma, 2));
    } else out.value = hm ? hm.tilt : vm.tilt;
    return out;
  }

  function markReferences(it, ids, refs) {
    function uses(list) { return ids.some(function (id) { return list.indexOf(id) >= 0; }); }
    it.isWallReference = uses(refs.wall);
    it.isReference = uses(refs.gravity) || uses(refs.room);
    it.referenceDependent = it.isReference || it.isWallReference;
  }

  // A crop has its own segment numbering. Recover full-image IDs from overlapping
  // spans on the same line, never by comparing crop indices with global indices.
  function segmentIds(sel, result) {
    var ids = [];
    sel.hsegs.concat(sel.vsegs).forEach(function (q) {
      if (q.id != null && !sel.local) { ids.push(q.id); return; }
      var h = q.kind === 'h', lo = h ? q.x1 : q.y1, hi = h ? q.x2 : q.y2;
      result.segments.forEach(function (s) {
        if (s.kind !== q.kind) return;
        var a = Math.max(lo, h ? s.x1 : s.y1), b = Math.min(hi, h ? s.x2 : s.y2);
        if (b - a < 0.5 * Math.min(q.length, s.length)) return;
        function pos(l, x) {
          return h ? l.y1 + (x-l.x1)*(l.y2-l.y1)/(l.x2-l.x1)
                   : l.x1 + (x-l.y1)*(l.x2-l.x1)/(l.y2-l.y1);
        }
        if (Math.max(Math.abs(pos(q,a)-pos(s,a)), Math.abs(pos(q,b)-pos(s,b))) < 3) ids.push(s.id);
      });
    });
    return ids;
  }

  function resolveSelection(sel, result) {
    var ids = segmentIds(sel, result);
    var match = result.items.find(function (it) {
      if (it.type !== sel.type) return false;
      var common = it.hsegs.concat(it.vsegs).filter(function (id) { return ids.indexOf(id) >= 0; });
      if (!it.box) return common.length > 0;
      var a = it.box, b = sel.box;
      var area = Math.max(0, Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)) *
        Math.max(0, Math.min(a.y1,b.y1)-Math.max(a.y0,b.y0));
      var overlap = area / Math.max((a.x1-a.x0)*(a.y1-a.y0), (b.x1-b.x0)*(b.y1-b.y0));
      if (common.length >= 2 && overlap > 0.65) return true;
      // A tap can land on the inset molding or a three-sided subset of a
      // foreshortened frame. Require supporting segments and similar orientation.
      var inset = it.inner.filter(function (id) { return ids.indexOf(id) >= 0; });
      if (overlap < 0.55 || inset.length + common.length < 3) return false;
      var inner = remeasure(sel, result.camera, it.wall === 'side' ? result.sideFrame : result.frame);
      return Math.abs(inner.value - it.value) < 0.2;
    });
    var plane = match && match.measurementFrame ||
      (match && match.wall === 'side' ? result.sideFrame : result.frame);
    var out = remeasure(sel, result.camera, plane);
    out.local = !!sel.local;
    if (match) {
      out.key = match.key;
      out.wall = match.wall;
      out.measurementFrame = match.measurementFrame;
      out.yawSigma = match.yawSigma;
      ids = ids.concat(match.hsegs, match.vsegs, match.inner);
      // Keep the scan's full edges unless a local measurement improves the fit.
      if (!out.local || out.sigma >= match.sigma) {
        ['value','sigma','disagree','hShare','yawSens'].forEach(function (k) { out[k] = match[k]; });
      }
    }
    markReferences(out, ids, result.references);
    if (match && match.measurementFrame) {
      out.isWallReference = false;
      out.referenceDependent = out.isReference;
    }
    return out;
  }

  function remeasure(sel, cam, frame) {
    var copy = Object.assign({}, sel);
    function clone(q) { return Object.assign({}, q); }
    copy.hsegs = sel.hsegs.map(clone);
    copy.vsegs = sel.vsegs.map(clone);
    tiltSegments(copy.hsegs.concat(copy.vsegs), cam, frame);
    return measureSelection(copy, cam, frame);
  }

  // One-sigma uncertainty of a reading, degrees. ctx: { refSigma, yawSigma }.
  //  - fit: how well the edge pixels pin down the line
  //  - reference: how well true horizontal is known (sensor, door frames, ...)
  //  - perspective: unknown wall angle times how sensitive this edge is to it
  //  - disagreement: a box whose top/bottom and sides imply different rotations
  function uncertainty(item, ctx) {
    var fit = Math.max(item.sigma == null ? 0 : item.sigma, 0.03);
    var persp = (item.yawSens == null ? 0 : item.yawSens) * (item.yawSigma == null ? ctx.yawSigma : item.yawSigma) * (item.type === 'rect' ? (item.hShare == null ? 1 : item.hShare) : 1);
    var dis = (item.disagree == null ? 0 : item.disagree) / 2;
    return { total: Math.sqrt(fit * fit + ctx.refSigma * ctx.refSigma + persp * persp + dis * dis), fit: fit, ref: ctx.refSigma, persp: persp, dis: dis };
  }


  function verdict(value, u, tolerance) {
    if (![value,u,tolerance].every(Number.isFinite) || u < 0 || tolerance < 0) return 'uncertain';
    var a = Math.abs(value);
    if (a + u <= tolerance) return 'level';
    return a > tolerance + u ? 'off' : 'uncertain';
  }

  function evaluate(it, ctx) {
    var unc = uncertainty(it, ctx), value = it.value;
    var status = it.referenceDependent ? 'reference' : verdict(value, unc.total, ctx.tolerance);
    var reasons = [];
    if (status === 'reference') reasons.push('dependent');
    if (status === 'uncertain') {
      if (!Number.isFinite(value) || !Number.isFinite(unc.total)) reasons.push('invalid');
      else reasons.push(['fit','ref','persp','dis'].sort(function (a,b) { return unc[b]-unc[a]; })[0]);
    }
    var action = null;
    if (status === 'off' && it.type !== 'vertical') action = value > 0 ? 'lower-right' : 'lower-left';
    return { value: value, uncertainty: unc.total, tolerance: ctx.tolerance, status: status,
      reference: ctx.reference, referenceDependent: !!it.referenceDependent, reasons: reasons,
      recommendation: action, components: unc };
  }

  function planeNormal(cam, s) { return norm(cross(ray(cam, s.x1, s.y1), ray(cam, s.x2, s.y2))); }

  // Yaw (degrees) of the wall normal around gravity, relative to the camera's forward
  // direction, from one rectangle. Returns null when the rectangle is too small for its
  // vanishing points to be trusted.
  function rectWallYaw(cam, frame, segs, item) {
    var byId = function (id) { return segs[id]; };
    var hs = item.hsegs.map(byId), vs = item.vsegs.map(byId);
    if (hs.length < 2 || vs.length < 2) return null;
    function yawOf(top, bot, left, right) {
      var dh = cross(planeNormal(cam, top), planeNormal(cam, bot));
      var dv = cross(planeNormal(cam, left), planeNormal(cam, right));
      var w = cross(dh, dv);
      w = sub(w, scl(frame.g, dot(w, frame.g)));
      w = norm(w);
      if (w[2] < 0) w = scl(w, -1);
      // yaw relative to the straight-on normal frame.w, signed around g
      var s = dot(cross(frame.w, w), frame.g), c = dot(frame.w, w);
      return Math.atan2(s, c) / DEG;
    }
    var top = hs[0], bot = hs[1], left = vs[0], right = vs[1];
    var y0 = yawOf(top, bot, left, right);
    // sensitivity: rotate each edge by its fit uncertainty and see how far the yaw moves
    function rot(sg, ang) {
      var cx = (sg.x1 + sg.x2) / 2, cy = (sg.y1 + sg.y2) / 2, c = Math.cos(ang), sn = Math.sin(ang);
      function r(x, y) { var dx = x - cx, dy = y - cy; return [cx + dx * c - dy * sn, cy + dx * sn + dy * c]; }
      var p1 = r(sg.x1, sg.y1), p2 = r(sg.x2, sg.y2);
      return { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] };
    }
    var var_ = 0;
    [[0, top], [1, bot], [2, left], [3, right]].forEach(function (pair) {
      var sg = pair[1], d = Math.max(sg.sigmaDeg, 0.01) * DEG;
      var args = [top, bot, left, right]; args[pair[0]] = rot(sg, d);
      var dy = yawOf(args[0], args[1], args[2], args[3]) - y0;
      var_ += dy * dy;
    });
    return { yaw: y0, sigma: Math.sqrt(var_) };
  }

  function estimateWall(items, segs, cam, frame) {
    var ests = [];
    items.forEach(function (it) {
      if (it.type !== 'rect') return;
      // small frames' vanishing points are too unstable to tell the wall's angle
      if (it.box.x1 - it.box.x0 < 0.12 * cam.w || it.box.y1 - it.box.y0 < 0.08 * cam.h) return;
      var e = rectWallYaw(cam, frame, segs, it);
      if (e && isFinite(e.yaw) && e.sigma < 3 && Math.abs(e.yaw) < 55) ests.push(e);
    });
    if (!ests.length) return null;
    // inverse-variance weighted median
    ests.sort(function (a, b) { return a.yaw - b.yaw; });
    var tw = 0; ests.forEach(function (e) { e.wt = 1 / Math.max(e.sigma * e.sigma, 0.01); tw += e.wt; });
    var acc = 0, yaw = ests[0].yaw;
    for (var i = 0; i < ests.length; i++) { acc += ests[i].wt; if (acc >= tw / 2) { yaw = ests[i].yaw; break; } }
    var sig = 1 / Math.sqrt(tw);
    if (Math.abs(yaw) < Math.max(1, 2 * sig)) return { square: true, count: ests.length, sigma: Math.hypot(sig, yaw) }; // facing the wall squarely
    var c = Math.cos(yaw * DEG), s = Math.sin(yaw * DEG);
    // rotate frame.w around g by yaw (Rodrigues)
    var g = frame.g, w0 = frame.w, k = cross(g, w0);
    var w = norm([w0[0] * c + k[0] * s, w0[1] * c + k[1] * s, w0[2] * c + k[2] * s]);
    return { w: w, yaw: yaw, sigma: sig, count: ests.length };
  }

  // Without frames: a level line far above or below eye level only looks level in the photo
  // for one particular wall angle. If several long horizontal edges at clearly different
  // heights (ceiling line, skirting, shelves) agree on that angle, use it.
  function estimateWallFromLines(items, segs, cam, frame) {
    var ests = [];
    items.forEach(function (it) {
      if (it.type !== 'edge') return;
      var s = segs[it.hsegs[0]];
      if (s.length < 0.25 * cam.w) return;
      // tilt as a function of wall yaw; find the yaw where it is zero (bisection)
      var tiltAt = function (yawDeg) {
        var c = Math.cos(yawDeg * DEG), sn = Math.sin(yawDeg * DEG), k = cross(frame.g, frame.w);
        var w = norm([frame.w[0] * c + k[0] * sn, frame.w[1] * c + k[1] * sn, frame.w[2] * c + k[2] * sn]);
        return segmentTilt(cam, wallFrame(frame.g, w), s.x1, s.y1, s.x2, s.y2, 'h');
      };
      var slope = (tiltAt(1) - tiltAt(-1)) / 2; // degrees of tilt per degree of yaw
      if (Math.abs(slope) < 0.08) return;          // too close to eye level to tell
      var lo = -60, hi = 60, flo = tiltAt(lo), fhi = tiltAt(hi);
      if ((flo > 0) === (fhi > 0)) return;
      for (var i = 0; i < 50; i++) { var m = (lo + hi) / 2, fm = tiltAt(m); if ((fm > 0) === (flo > 0)) { lo = m; flo = fm; } else hi = m; }
      var mid = (s.y1 + s.y2) / 2;
      // walls meet at right angles, so a line on a side wall gives the main wall's angle +-90°
      var yv = (lo + hi) / 2; while (yv > 45) yv -= 90; while (yv <= -45) yv += 90;
      ests.push({ yaw: yv, wt: s.length * Math.abs(slope), y: mid, len: s.length, slope: Math.abs(slope), item: it });
    });
    return fitLineWall(ests, cam, frame);
  }

  function fitLineWall(ests, cam, frame) {
    if (ests.length < 2) return null;
    ests.sort(function (a, b) { return a.yaw - b.yaw; });
    var tw = 0; ests.forEach(function (e) { tw += e.wt; });
    var acc = 0, yaw = ests[0].yaw;
    for (var i = 0; i < ests.length; i++) { acc += ests[i].wt; if (acc >= tw / 2) { yaw = ests[i].yaw; break; } }
    // Only use independent groups that agree with each other, including at zero yaw.
    var agree = ests.filter(function (e) { return Math.abs(e.yaw - yaw) < 2; });
    var supporters = agree.filter(function (e) {
      return agree.some(function (other) {
        return Math.abs(e.y - other.y) >= 0.15 * cam.h && Math.abs(e.yaw - other.yaw) < 2;
      });
    });
    if (!supporters.some(function (e) { return e.yaw === yaw; })) return null;
    var c = Math.cos(yaw * DEG), sn = Math.sin(yaw * DEG), k = cross(frame.g, frame.w);
    var w = norm([frame.w[0] * c + k[0] * sn, frame.w[1] * c + k[1] * sn, frame.w[2] * c + k[2] * sn]);
    var ids = [], variance = 0;
    supporters.forEach(function (e) {
      ids.push.apply(ids, e.item.hsegs);
      var fit = Math.max(0.03, e.item.sigma) / e.slope;
      variance += fit * fit + Math.pow(e.yaw - yaw, 2);
    });
    return { w: w, yaw: yaw, sigma: Math.sqrt(variance / supporters.length),
      count: supporters.length, fromLines: true, ids: ids, candidates: ests, square: Math.abs(yaw) < 1.5 };
  }

  // Calibration against a door frame: compare the sensor's idea of "down" with the long
  // plumb lines in the photo. Returns the roll correction (degrees) to pass as ref.rollFix,
  // or null with a reason when the photo is not good enough.
  function calibrateRoll(det, gravity, focal35) {
    var cam = makeCamera(det.width, det.height, focal35);
    var segs = mergeCollinear(det.segments.map(function (q) { return Object.assign({}, q); }), Math.hypot(det.width, det.height));
    segs.forEach(function (q, i) { q.id = i; });
    var longV = segs.filter(function (q) { return q.kind === 'v' && q.length >= 0.3 * det.height; });
    if (longV.length < 2) return { ok: false, reason: 'no-lines' };
    var est = gravityFromVerticals(longV, cam);
    if (!est) return { ok: false, reason: 'disagree' };
    var rs = rollPitch(norm(gravity)), rv = rollPitch(est.g);
    var off = rs.roll - rv.roll;
    if (Math.abs(off) > 4 || Math.abs(rs.pitch - rv.pitch) > 12) return { ok: false, reason: 'implausible', offset: off };
    return { ok: true, offset: off, lines: est.support, length: est.supportLen / det.height };
  }

  // Full analysis given detected segments and a reference.
  // ref: { mode: 'sensor'|'auto'|'image', gravity?: [x,y,z] }
  function analyze(det, ref, focal35) {
    var cam = makeCamera(det.width, det.height, focal35);
    var diag = Math.hypot(det.width, det.height);
    var segs = mergeCollinear(det.segments.map(function (s) { return Object.assign({}, s); }), diag);
    var g = [0, 1, 0], used = 'image', note = '', refIds = [];
    if (ref && ref.mode === 'sensor' && ref.gravity) { g = ref.gravity; used = 'sensor'; }
    else if (ref && ref.mode === 'auto') {
      // Sides of frames are what the user is checking, so they must not set the reference.
      var pre = buildItems(segs, cam, wallFrame(g)), skip = {};
      pre.forEach(function (it) { if (it.type === 'rect') it.vsegs.concat(it.inner).forEach(function (id) { skip[id] = true; }); });
      var est = gravityFromVerticals(segs.filter(function (s) { return !skip[s.id]; }), cam);
      var rpE = est && rollPitch(est.g);
      // Phones photographing walls are rarely aimed more than ~20° up/down or rolled >10°;
      // a fit that says so latched onto non-vertical things (fabric, plants, patterns).
      if (est && (Math.abs(rpE.pitch) > 20 || Math.abs(rpE.roll) > 10)) { est = null; note = 'Could not find reliable door frames or wall corners; using the photo edges instead'; }
      if (est) { g = est.g; used = 'auto'; note = est.support + ' vertical lines agree'; refIds = est.ids; }
      else if (!note) note = 'Not enough vertical lines; using the photo edges instead';
    }
    // optional roll correction (degrees), e.g. from the room's own long lines
    if (ref && ref.rollFix) {
      var rf = -ref.rollFix * DEG, cr = Math.cos(rf), sr = Math.sin(rf);
      g = norm([g[0] * cr - g[1] * sr, g[0] * sr + g[1] * cr, g[2]]);
      if (ref.roomFix) note = (note ? note + '. ' : '') + 'Corrected by ' + Math.abs(ref.roomFix).toFixed(1) + '° using the room\'s long lines';
    }
    var frame = wallFrame(g);
    var items = buildItems(segs, cam, frame);
    // Photos taken at an angle to the wall: each detected frame/cabinet gives the wall's
    // orientation through its two vanishing points (top/bottom edges meet at one,
    // left/right sides at the other). If they agree, re-measure everything on that wall.
    var wall = estimateWall(items, segs, cam, frame) || estimateWallFromLines(items, segs, cam, frame);
    // Sanity check against the room itself: long edges (ceiling, skirting, shelves) are
    // almost always level, so a wall angle that makes them much less level is rejected.
    if (wall && !wall.square && !wall.fromLines) {
      var longScore = function (its) {
        var acc = 0, n = 0;
        its.forEach(function (it) {
          if (it.type !== 'edge') return;
          var sg = segs[it.hsegs[0]];
          if (sg.length < 0.25 * cam.w) return;
          acc += sg.length * Math.min(Math.abs(it.tilt), 10); n++;
        });
        return n ? acc : null;
      };
      var before = longScore(items);
      var trial = buildItems(segs, cam, wallFrame(g, wall.w));
      var after = longScore(trial);
      if (before !== null && after > before * 1.2 + 1) wall = estimateWallFromLines(items, segs, cam, frame);
    }
    var lineWall = wall && wall.fromLines ? wall : null;
    var wallKnown = !!wall;
    var references = { gravity: refIds, wall: wall && wall.ids || [], room: ref && ref.roomIds || [] };
    var yawSigma = wall ? Math.max(wall.sigma, Math.abs(wall.yaw || 0) > 30 ? 3 : 1.5) : 8;
    if (wall && wall.square) wall = null;
    if (!wall) items = buildItems(segs, cam, frame, true);
    if (wall) {
      frame = wallFrame(g, wall.w);
      items = buildItems(segs, cam, frame, true);
      note = (note ? note + '. ' : '') + 'Wall is ' + Math.abs(wall.yaw).toFixed(1) + '° off square to the camera, corrected using ' +
        (wall.fromLines ? wall.count + ' long horizontal lines (ceiling, floor, shelves)' : wall.count + (wall.count === 1 ? ' frame' : ' frames'));
    }
    // Rooms have walls at right angles. Lines that are wildly off on the main wall but close
    // to level on the perpendicular wall are on that side wall: measure them there.
    var k90 = cross(frame.g, frame.w), side = wallFrame(g, k90);
    var sideItems = buildItems(segs.map(function (sg) { return Object.assign({}, sg); }), cam, side, true);
    var mainById = {}; segs.forEach(function (sg) { mainById[sg.id] = sg; });
    var taken = {};
    items.forEach(function (it) { if (it.type === 'rect') it.hsegs.concat(it.vsegs, it.inner).forEach(function (id) { taken[id] = true; }); });
    var extra = [];
    sideItems.forEach(function (si) {
      if (si.type === 'vertical') return;
      var ids = si.hsegs.concat(si.vsegs, si.inner);
      if (ids.some(function (id) { return taken[id]; })) return;
      if (Math.abs(si.tilt) > 5) return;
      // must be clearly off on the main wall, so a slightly crooked item is never reassigned
      var mainTilt = 0, tw = 0;
      si.hsegs.forEach(function (id) { var sg = mainById[id]; mainTilt += sg.tilt * sg.length; tw += sg.length; });
      if (!tw || Math.abs(mainTilt / tw) < 5) return;
      si.wall = 'side';
      ids.forEach(function (id) { taken[id] = true; });
      extra.push(si);
    });
    if (extra.length) {
      items = items.filter(function (it) { return !it.hsegs.concat(it.vsegs).some(function (id) { return taken[id] && it.type !== 'rect'; }) || it.type === 'rect'; });
      items = items.concat(extra);
      var order = { rect: 0, edge: 1, vertical: 2 };
      items.sort(function (a, b) { return order[a.type] - order[b.type] || b.weight - a.weight; });
    }

    var result = { segments: segs, items: items, camera: cam, frame: frame, sideFrame: side,
      reference: used, references: references, wallKnown: wallKnown, yawSigma: yawSigma };
    items.forEach(function (it) {
      it.key = it.type + ':' + it.hsegs.concat(it.vsegs).sort(function (a,b) { return a-b; }).join(',');
      it.value = it.type === 'vertical' ? it.lean : (it.combined == null ? it.tilt : it.combined);
      var plane = it.wall === 'side' ? side : frame;
      it.yawSens = it.hsegs.length ? yawSensitivity(cam, plane, segs[it.hsegs[0]]) : 0;
      markReferences(it, it.hsegs.concat(it.vsegs, it.inner), references);
      // A reference edge is checkable only if other groups can independently
      // determine the wall without any of its segments.
      if (lineWall && it.isWallReference && it.type === 'edge' && !it.isReference) {
        var others = lineWall.candidates.filter(function (e) {
          return !e.item.hsegs.some(function (id) { return it.hsegs.indexOf(id) >= 0; });
        });
        var independent = fitLineWall(others, cam, wallFrame(g));
        if (!independent) return;
        var main = wallFrame(g, independent.square ? null : independent.w);
        var ownFrame = it.wall === 'side' ? wallFrame(g, cross(g, main.w)) : main;
        var edges = it.hsegs.map(function (id) { return segs[id]; });
        var reading = remeasure({type:'edge',hsegs:edges,vsegs:[]}, cam, ownFrame);
        it.measurementFrame = ownFrame;
        it.yawSigma = Math.max(independent.sigma, Math.abs(independent.yaw) > 30 ? 3 : 1.5);
        it.tilt = it.value = reading.value;
        it.yawSens = reading.yawSens;
        it.isWallReference = it.referenceDependent = false;
      }
    });
    // Rooms are built level to a fraction of a degree. If the long edges (ceiling line,
    // skirting, furniture) all lean the same way by about the same amount, the reference is
    // probably off (typically an uncalibrated phone sensor), not the whole room.
    var longs = [];
    items.forEach(function (it) {
      if (it.type !== 'edge' || it.wall === 'side' || it.referenceDependent || it.measurementFrame) return;
      var sg = segs[it.hsegs[0]];
      if (sg.length >= 0.3 * cam.w && Math.abs(it.tilt) < 3) longs.push({ t: it.tilt, w: sg.length, y: (sg.y1 + sg.y2) / 2, x1: sg.x1, x2: sg.x2, ids: it.hsegs });
    });
    var bias = null;
    if (longs.length >= 3) {
      longs.sort(function (a, b) { return a.t - b.t; });
      var tw2 = 0; longs.forEach(function (l) { tw2 += l.w; });
      var acc2 = 0, med = longs[0].t;
      for (var li = 0; li < longs.length; li++) { acc2 += longs[li].w; if (acc2 >= tw2 / 2) { med = longs[li].t; break; } }
      var agreeing = longs.filter(function (l) { return Math.abs(l.t - med) < 0.4; });
      var separated = [];
      agreeing.sort(function (a,b) { return a.y - b.y; }).forEach(function (l) {
        // Repeated shelves ending at the same two posts can all belong to
        // one tilted unit. Treat that footprint as a single vote.
        var duplicate = separated.some(function (other) {
          return Math.abs(l.x1 - other.x1) < cam.w * 0.04 && Math.abs(l.x2 - other.x2) < cam.w * 0.04;
        });
        if (!duplicate && (!separated.length || l.y - separated[separated.length - 1].y >= cam.h * 0.15)) separated.push(l);
      });
      if (Math.abs(med) >= 0.4 && separated.length >= 3 && agreeing.length >= 0.6 * longs.length) {
        separated.sort(function (a,b) { return a.t - b.t; });
        bias = separated[Math.floor(separated.length / 2)].t;
        result.roomIds = [];
        agreeing.forEach(function (l) { result.roomIds.push.apply(result.roomIds, l.ids); });
      }
    }
    var rp = rollPitch(frame.g);
    return Object.assign(result, { note: note, roll: rp.roll, pitch: rp.pitch,
      wallYaw: wall ? wall.yaw : 0, roomBias: bias });
  }

  return {
    resolveSelection: resolveSelection, verdict: verdict, evaluate: evaluate,
    rgbaToGray: rgbaToGray, detectSegments: detectSegments, detectSegmentsGray: detectSegmentsGray,
    analyze: analyze, segmentTilt: segmentTilt, wallFrame: wallFrame, makeCamera: makeCamera,
    gravityFromOrientation: gravityFromOrientation, deviceGravity: deviceGravity, deviceToCamera: deviceToCamera, gravityFromVerticals: gravityFromVerticals,
    rollPitch: rollPitch, mergeCollinear: mergeCollinear, selectAt: selectAt, measureSelection: measureSelection, remeasure: remeasure,
    calibrateRoll: calibrateRoll, detectRegion: detectRegion, selectFromTap: selectFromTap, uncertainty: uncertainty, tiltSegments: tiltSegments, yawSensitivity: yawSensitivity,
    _internal: { refineSegment: refineSegment, cross: cross, dot: dot, norm: norm, ray: ray, fitMoments: fitMoments }
  };
});
