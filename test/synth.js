// Renders a synthetic wall photo with known object tilts and a known camera pose.
'use strict';
const DEG = Math.PI / 180;
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

function render(opts) {
  const { W, H, focal35 = 26, roll = 0, pitch = 0, yaw = 0, objects, seed = 1, noise = 3, ss = 3 } = opts;
  const f = focal35 / 43.27 * Math.hypot(W, H), cx = W / 2, cy = H / 2;
  // camera-from-world: R = Rz(roll) * Rx(pitch) * Ry(yaw)   (world: X right, Y down, Z into wall)
  const cr = Math.cos(roll * DEG), sr = Math.sin(roll * DEG), cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
  const cyw = Math.cos(yaw * DEG), syw = Math.sin(yaw * DEG);
  const Rz = [[cr, -sr, 0], [sr, cr, 0], [0, 0, 1]];
  // pitch + = camera aims up: a world point above (negative Y) moves toward the image centre
  const Rx = [[1, 0, 0], [0, cp, sp], [0, -sp, cp]];
  const Ry = [[cyw, 0, -syw], [0, 1, 0], [syw, 0, cyw]];
  const mul = (A, B) => A.map((r, i) => B[0].map((_, j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
  const R = mul(Rz, mul(Rx, Ry));
  const gravity = [R[0][1], R[1][1], R[2][1]];
  const D = 3; // metres to the wall
  const rnd = rng(seed);
  const img = new Uint8ClampedArray(W * H * 4);
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    let acc = 0;
    for (let a = 0; a < ss; a++) for (let b = 0; b < ss; b++) {
      // jittered sampling avoids the regular stair-steps that bias short, nearly axis-aligned edges
      const jx = opts.jitter ? rnd() : 0.5, jy = opts.jitter ? rnd() : 0.5;
      const rc = [(u + (b + jx) / ss - 0.5 - cx) / f, (v + (a + jy) / ss - 0.5 - cy) / f, 1];
      // world ray = R^T rc
      const rw = [R[0][0] * rc[0] + R[1][0] * rc[1] + R[2][0] * rc[2], R[0][1] * rc[0] + R[1][1] * rc[1] + R[2][1] * rc[2], R[0][2] * rc[0] + R[1][2] * rc[1] + R[2][2] * rc[2]];
      const t = D / rw[2];
      if (opts.sideX != null && rw[0] * t < opts.sideX) {
        // side wall at X = sideX (perpendicular to the back wall), coordinates (Z, Y)
        const t2 = opts.sideX / rw[0];
        acc += shade(rw[2] * t2, rw[1] * t2, opts.sideObjects || [], 160);
      } else acc += shade(rw[0] * t, rw[1] * t, objects);
    }
    let val = acc / (ss * ss);
    // gaussian-ish noise
    val += noise * ((rnd() + rnd() + rnd() - 1.5) * 2);
    const i = (v * W + u) * 4;
    img[i] = img[i + 1] = img[i + 2] = val; img[i + 3] = 255;
  }
  function project(x, y, z = D) {
    const [u,v,depth] = R.map(row => row[0]*x + row[1]*y + row[2]*z);
    return [cx + f*u/depth, cy + f*v/depth];
  }
  return { rgba: img, W, H, gravity, focal35, project };
}

function shade(X, Y, objects, base) {
  let c = (base || 185) + 10 * Math.sin(X * 0.7) + 8 * Y; // wall
  for (const o of objects) {
    const t = o.tilt * DEG, dx = X - o.x, dy = Y - o.y;
    const lx = dx * Math.cos(t) - dy * Math.sin(t), ly = dx * Math.sin(t) + dy * Math.cos(t);
    if (Math.abs(lx) <= o.w / 2 && Math.abs(ly) <= o.h / 2) {
      c = o.color;
      if (o.border && Math.abs(lx) <= o.w / 2 - o.border && Math.abs(ly) <= o.h / 2 - o.border) c = o.inner;
    }
  }
  return c;
}

// Identify the subject by its projected center, independently of the measured tilt.
function subject(im, result, object) {
  const [x,y] = im.project(object.x,object.y);
  const margin = Math.hypot(im.W,im.H) * 0.025;
  return result.items.find(it => {
    if (object.h > 0.1) {
      const b = it.box;
      return b && b.x0 < x && x < b.x1 && b.y0 < y && y < b.y1 &&
        Math.abs((b.x0+b.x1)/2-x) < margin && Math.abs((b.y0+b.y1)/2-y) < margin;
    }
    return it.type === 'edge' && it.hsegs.some(id => {
      const s = result.segments[id];
      return s.x1 <= x && x <= s.x2 &&
        Math.abs(y - s.y1 - (x-s.x1)*(s.y2-s.y1)/(s.x2-s.x1)) < margin;
    });
  });
}
module.exports = { render, subject };
