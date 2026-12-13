# Level by Photo — reliability and accuracy improvement plan

Base revision `bf33027`. Keep the local, offline, dependency-free PWA and its worker. Prioritize trustworthy measurements over the number of conclusive results.

## Delivery order

1. **Geometry (P0).** Reproduce the ±2° shelf failure with an 800 × 600 synthetic scene and a shelf at (0, −0.72), width 2.4, height 0.04. Remove the single-line assumption. Require independent groups separated by at least 15% of image height with yaw estimates within 2°. Retain rectangle vanishing points. Track gravity, wall and room references even at zero yaw. Withhold verdicts for objects used to define level without independent evidence. Preserve side-wall geometry across taps. Require separated groups for optional room correction and confirmation before saving it.
2. **Verdicts (P0).** Share one evaluation across taps, scan, overlays, summaries and annotated exports. Use the full estimated interval. Confirm level only inside tolerance, off only strictly outside, otherwise uncertain. Label dependent references separately. Match by segment and geometry, propagate refinements, keep nested targets distinct and retain widths by object. Count all eligible objects, showing off, uncertain and level in that order. Separate construction lines.
3. **Capture (P0/P1).** Save validated v2 JPEG metadata including calibration presence, nullable offset, gravity, focal source and movement. Read v1 conservatively. Preserve original EXIF. Cancel abandoned camera, shutter and calibration jobs, stop tracks and remove listeners on exit or hide. Scope cache cleanup to this app and verify offline updates.
4. **Results (P2).** Show the selected angle to tenths with detailed precision, estimated uncertainty and practical guidance. Reserve directional and millimeter corrections for confirmed off-level readings. Label manual readings approximate.
5. **Validation.** Run the checks in README. Test projected object positions, independent references, nested objects, noisy scenes, tolerance boundaries and metadata round trips. Exercise camera cancellation, export and offline reload in Chromium. Record hardware results separately. Do not make accuracy claims from synthetic tests alone.

## Device acceptance protocol

Physical validation is pending. Use an independently verified inclinometer, iPhone Safari and Android Chrome, portrait and landscape. Cover 0°, ±0.5°, ±1°, ±2° and ±5° at 1, 2 and 3 m. Vary lighting, camera angle, calibration, and imported versus in-app photos. Include repeated captures. Record device, browser, pose, distance, lighting, source, reference, calibration, true and measured tilt, absolute error, estimated uncertainty and verdict for each trial.

For clear, calibrated, straight-on photos target median absolute error ≤0.2° and 95th percentile ≤0.5°. At the default 0.5° tolerance require zero confirmed level verdicts for tilts ≥1° in magnitude. Report uncertain and missed detection rates alongside errors. Require 100% agreement for identical scan/tap geometry and 100% calibration state preservation on tagged JPEG round trips.

## Later work

Schedule zoom and pan, sample photos, magnified manual controls, guided calibration and before/after comparison separately.
