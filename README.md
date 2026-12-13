# Level by Photo

Take or choose a photo, tap a frame, shelf or TV, and the app tells you how many degrees it is off level, how sure it is (± range), and how to fix it ("lower the right side 3 mm"). "Scan everything" lists every frame and long edge it can find on its own. Everything runs on the phone. No AI, no uploads: the same photo always gives the same numbers.

## How it works (all classical geometry)
1. Canny edge detection with sub-pixel edge positions.
2. Hough transform limited to near-horizontal and near-vertical lines, then a total-least-squares fit per segment (typical precision a few hundredths of a degree on a clear edge).
3. Each line is re-fitted on the full-resolution pixels. A tap selects the smallest box of edges around the finger (looking closer at that part of the photo when needed), or the single edge under it. The scan groups segments into frames (four sides), shelves/edges and uprights.
4. True horizontal comes from one of:
   - **Phone tilt sensor** at the moment of capture (photos taken in the app). A one-time calibration against a door frame (first launch, or Settings) removes the sensor's roll error; the app also notices when a whole room leans the same way and offers to correct by that.
   - **Door frames and wall corners**: the gravity direction that makes the most long vertical lines plumb (robust fit, frame sides excluded so they can't hide their own tilt).
   - **Edges of the photo** (assumes the phone was held level).
5. A pinhole camera model removes keystone distortion from aiming the phone up or down, and frames' vanishing points correct for standing at an angle to the wall.

6. Every reading carries an uncertainty built from four parts: how well the edge pixels fix the line, how well true horizontal is known (calibrated sensor, uncalibrated sensor, door frames, photo edges), how much an unknown wall angle could change this edge, and whether a box's sides agree with its top and bottom. The verdict is "level" only when reading and uncertainty are both inside the tolerance, "off" only when the reading is outside by more than the uncertainty, and "too close to call" otherwise.

## Camera
The camera view shows a line that stays truly level as the phone turns; drag it onto an edge for a quick look. The shutter waits until the phone is still, then takes a full-resolution still when the browser supports it (otherwise the preview frame).

## Run and install
It is a Progressive Web App: plain static files, no build step.
- Local try-out on a computer: `python3 -m http.server 8000` in this folder, open http://localhost:8000.
- On a phone it must be served over HTTPS (camera and tilt sensor require it), e.g. GitHub Pages. Then open the link and use "Add to Home Screen" (iPhone: Share menu; Android: install prompt). It works offline after the first load.

## Tests
`node test/run.js` renders synthetic wall photos with known tilts and camera poses (roll, pitch, clutter, noise) and checks the measured tilts. `node test/yaw.js`, `ceiling.js` and `corner.js` check photos taken off-axis and room corners; `refine.js`, `tap.js` and `calibrate.js` check full-resolution fitting, tap selection and door-frame calibration.

## Assumptions and guesses (to confirm)
- Default tolerance 0.5° (adjustable 0.1° to 3°).
- Focal length: read from the photo's EXIF when present; otherwise 26 mm equivalent (28 mm for in-app captures, which are usually cropped to 16:9).
- Reference uncertainties are estimates: calibrated sensor 0.25°, uncalibrated 0.8°, door frames 0.3°, room-corrected 0.2°.
- Tilt sensor axis mapping follows the W3C DeviceOrientation spec; not yet verified on a real iPhone and Android phone.
- Lens distortion is assumed corrected by the phone (true for main cameras; not for ultra-wide).
- When there are no frames to fix the wall direction, the app assumes you are facing the wall squarely.
