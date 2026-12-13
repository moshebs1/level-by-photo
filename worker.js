/* Runs the heavy edge and line detection off the main thread. */
importScripts('cv.js');
self.onmessage = function (e) {
  var d = e.data;
  try {
    var t0 = Date.now();
    var det = self.LevelCV.detectSegments(d.rgba, d.width, d.height, d.options);
    det.ms = Date.now() - t0;
    self.postMessage({ id: d.id, det: det });
  } catch (err) {
    self.postMessage({ id: d.id, error: String(err && err.message || err) });
  }
};
