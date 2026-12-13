# Level by Photo

Take or choose a photo; the app finds frames, shelves, cabinets and uprights and tells you how many degrees each is off level, with a fix hint ("lower the right side 3 mm"). Everything runs on the phone. No AI, no uploads: the same photo always gives the same numbers.

## How it works (all classical geometry)
1. Canny edge detection with sub-pixel edge positions.
2. Hough transform limited to near-horizontal and near-vertical lines, then a total-least-squares fit per segment (typical precision a few hundredths of a degree on a clear edge).
3. Segments are grouped into frames (four sides), shelves/edges and uprights.
4. True horizontal comes from one of:
   - **Phone tilt sensor** at the moment of capture (photos taken in the app). Optional two-step calibration in Settings removes sensor bias.
   - **Door frames and wall corners**: the gravity direction that makes the most long vertical lines plumb (robust fit, frame sides excluded so they can't hide their own tilt).
   - **Edges of the photo** (assumes the phone was held level).
5. A pinhole camera model removes keystone distortion from aiming the phone up or down, and frames' vanishing points correct for standing at an angle to the wall.

## Run and install
It is a Progressive Web App: plain static files, no build step.
- Local try-out on a computer: `python3 -m http.server 8000` in this folder, open http://localhost:8000.
- On a phone it must be served over HTTPS (camera and tilt sensor require it), e.g. GitHub Pages. Then open the link and use "Add to Home Screen" (iPhone: Share menu; Android: install prompt). It works offline after the first load.

## Tests
`node test/run.js` renders synthetic wall photos with known tilts and camera poses (roll, pitch, clutter, noise) and checks the measured tilts. `node test/yaw.js` checks photos taken 10 to 20 degrees off-axis.

## Assumptions and guesses (to confirm)
- Default tolerance 0.5° (adjustable 0.1° to 3°).
- Focal length: read from the photo's EXIF when present; otherwise 26 mm equivalent (28 mm for in-app captures, which are usually cropped to 16:9).
- Tilt sensor axis mapping follows the W3C DeviceOrientation spec; not yet verified on a real iPhone and Android phone.
- Lens distortion is assumed corrected by the phone (true for main cameras; not for ultra-wide).
- When there are no frames to fix the wall direction, the app assumes you are facing the wall squarely.
