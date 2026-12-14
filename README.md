# Level by Photo

Take or choose a photo and tap a frame, shelf or TV. The app estimates its tilt, shows how uncertain the estimate is and, when the result is clear, suggests which side to lower. Enter the width in centimeters for an approximate adjustment in millimeters. Analysis runs locally on your device. The app does not upload photos.

## Getting a useful measurement

Stand directly in front of the object, near its height. Keep the phone upright and still. Get close enough to see clear edges. Include independent upright features such as door posts when possible. Use the main camera to minimize lens distortion.

- **Level** means the full estimated range is inside the selected tolerance, including the boundaries.
- **Off level** means the full range is outside the tolerance on one side. The adjustment assumes the other end stays fixed.
- **Uncertain** means the range overlaps a boundary or there is insufficient evidence for a verdict. For example, 0.46° ±0.30° could exceed the default 0.5° tolerance.
- **Reference** means the app used the feature to establish the measurement and cannot independently verify it. Include another reference or try another angle.

Scan everything counts detected frames and horizontal edges, including uncertain objects and rows beyond the current page. Expand the secondary section for references and uprights. A scan can miss an object or detect only an edge, especially on a side wall. Tap to check the intended outline. Use “Pick a bigger box” for nested objects. The hand-placed two-point tool gives an approximate reading.

Each measured edge has one colored line. The white dashed guide shows estimated level or plumb for the active selection. Close, nearly parallel segments can support a reading when they overlap most of the longest segment. Turn on “Show every detected line” to inspect individual detections in blue. This diagnostic overlay stays out of saved images.

## How it works

1. A worker finds subpixel edges with Canny detection, extracts near-horizontal and near-vertical lines with a Hough transform and refines line fits against the original pixels. The app can repeat detection locally around a tap.
2. The gravity reference comes from the phone sensor at capture, a robust fit to verticals outside detected frames, or the assumption that the photo itself is upright. Optional calibration estimates sensor roll error using a plumb door frame.
3. A pinhole camera model corrects for aiming up or down. Frame vanishing points can determine wall orientation. Without them, a line-based estimate requires agreeing groups separated vertically by at least 15% of the image. A contributing edge needs other groups to verify it independently. Without a reliable wall angle the app assumes a square-on photo and increases perspective uncertainty.
4. The estimated range combines fit error, reference uncertainty, perspective sensitivity and disagreement between frame sides. Scan, taps, overlays and annotated exports share one verdict calculation using unrounded values. Expand the uncertainty line for the signed angle and tolerance.
5. Optional room correction assumes separate long features are level. Repeated shelf spans are discounted, but pixels alone cannot prove features are independent. Only use this correction if you know the room features are level. Saving the correction for future photos requires confirmation.

## Camera and saved photos

The on-screen line estimates level from phone orientation. The shutter waits briefly for a steady reading and requests a full-resolution still if supported, falling back to the preview. Leaving or hiding the camera stops its tracks and cancels pending work.

Original JPEGs saved by the app use a LevelByPhoto v2 comment with gravity, focal length and source, calibration presence and offset, and movement. A calibrated zero offset is distinct from an uncalibrated device. Legacy v1 zero offsets are ambiguous and treated as uncalibrated. Legacy movement information is unavailable. Editing or sharing can remove metadata. Invalid tags fall back to ordinary photo analysis. The results screen exports an annotated JPEG separately. Temporary room corrections, tolerance changes and selections are not part of the original photo.

## Run and install

The app consists of static files with no build step. Run the following from the repository root.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open http://127.0.0.1:8000/ on the same computer. Phone camera and tilt access require HTTPS, such as GitHub Pages. Use Add to Home Screen to install. The service worker caches the app for offline use after the first successful load. Bump the cache version when releasing changed assets.

## Tests

Node alone runs the synthetic suites. Single-threaded mode avoids a Node shutdown hang observed in the cloud environment.

```sh
for test in reliability run yaw ceiling corner refine tap calibrate
do
  node --single-threaded "test/$test.js" || exit 1
done
```

These checks cover projected subject positions, tolerance boundaries, independent reference groups, noisy scenes, camera poses, side walls, nesting, tap selection, refinement and calibration.

For browser tests, run the local server above and use a development environment with the Playwright Node module and Chromium installed. If using system Chromium, set `CHROMIUM_PATH` to its executable. No browser testing packages are loaded by the app.

```sh
node --single-threaded test/browser.js http://127.0.0.1:8000/
```

The suite uses synthetic photos and a simulated camera. It checks scan and tap agreement, tolerance, width adjustment, export, cancellation, JPEG metadata, cache cleanup and offline analysis. An optional `RESULT_SCREENSHOT` path saves a mobile-sized result screenshot.

## Accuracy limits

The default tolerance is 0.5°, adjustable from 0.1° to 3°. Without EXIF or saved metadata, the default 35 mm equivalent focal length is 26 mm, or 28 mm for the cropped preview. Reference uncertainty estimates are 0.25° for a calibrated sensor, 0.8° uncalibrated, 0.3° for inferred verticals, 0.2° for room correction and 2° for photo edges. Actual movement can widen the range.

These estimates have no validated confidence percentage. The camera model assumes corrected lens distortion and perpendicular side walls. Device orientation mapping, real sensor accuracy and capture timing still need iPhone and Android validation. See [the implementation plan and physical test protocol](IMPLEMENTATION_PLAN.md) for acceptance targets.
