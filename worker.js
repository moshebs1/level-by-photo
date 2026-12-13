/* Runs the heavy work off the main thread and keeps the full-resolution pixels so a tap
   can be examined up close without sending the photo across again. */
importScripts('cv.js');
var CV = self.LevelCV, cur = null; // { gray, w, h, det }
self.onmessage = function (e) {
  var d = e.data;
  try {
    if (d.type === 'detect') {
      var t0 = Date.now();
      var gray = CV.rgbaToGray(d.rgba, d.width, d.height);
      var det = CV.detectSegmentsGray(gray, d.width, d.height, d.options);
      det.ms = Date.now() - t0;
      if (d.keep !== false) cur = { gray: gray, w: d.width, h: d.height, det: det };
      self.postMessage({ id: d.id, det: det });
    } else if (d.type === 'tap') {
      if (!cur) throw new Error('no photo loaded');
      var res = CV.analyze(cur.det, d.ref, d.focal35);
      var sel = CV.selectFromTap(cur.gray, cur.w, cur.h, res, d.x, d.y, d.minBox || null);
      self.postMessage({ id: d.id, sel: sel });
    }
  } catch (err) {
    self.postMessage({ id: d.id, error: String(err && err.message || err) });
  }
};
