# The guide

Everything Pulsescape can do, in more detail than the [README](../README.md):
start there to install it. This page describes the full phone page (`/phone/`)
and the full viewer (`/viewer/`), which show every control and number. The
simpler pages linked from the server's front page use the same measuring code.

**Not a medical device.** Every number is an estimate and can be wrong.

- [HTTPS certificate](#https-certificate-safari-needs-https-for-the-camera)
- [Run](#run)
- [The pulse map](#the-pulse-map)
- [See the pulse](#see-the-pulse-amplified-on-purpose)
- [Cameras, how sure it is, and aiming](#cameras-how-sure-it-is-and-aiming)
- [Without the PC](#without-the-pc-the-estimate-worked-out-on-the-phone)

## HTTPS certificate (Safari needs HTTPS for the camera)

1. Install mkcert: `winget install FiloSottile.mkcert`
2. Make the certificate: `.venv\Scripts\python.exe -m pulsescape cert`
   - Windows asks once to trust the "mkcert" certificate authority. Click **Yes**.
3. Trust the certificate on the iPhone:
   `.venv\Scripts\python.exe -m pulsescape cert --serve-ca`, then open the
   printed `http://<pc-ip>:8000/` in Safari on the iPhone:
   - Tap **Download profile**. Safari may only show a download icon: tap it
     (or open Files → Downloads) and tap `pulsescape-ca.mobileconfig`.
   - Settings → **Profile Downloaded** (or General → VPN & Device
     Management) → **Install**. "Not Verified" is expected.
   - Settings → General → About → **Certificate Trust Settings** → turn on
     **mkcert local CA**. Safari ignores the certificate until you do this.
   - Press Ctrl+C on the PC when done.
4. Only if the iPhone can't reach the PC at all: it's the firewall. In an
   admin PowerShell:
   ```powershell
   Set-NetConnectionProfile -InterfaceAlias Wi-Fi -NetworkCategory Private
   New-NetFirewallRule -DisplayName "Pulsescape dev server" -Direction Inbound `
     -Protocol TCP -LocalPort 8443,8000 -Action Allow -Profile Private
   ```
   (Often not needed: Windows may have asked once and made the rule itself.)

Keep `rootCA-key.pem` (in the folder `mkcert -CAROOT` prints) on this PC only.
Anyone with that file could impersonate websites to your phone.

The certificate is tied to the PC's Wi-Fi IP. If the IP changes, the server
refuses to start and tells you to re-run step 2 (the iPhone doesn't need
re-trusting). A DHCP reservation in your router avoids this.

## Run

```powershell
.venv\Scripts\python.exe -m pulsescape serve
```
Then open `https://<pc-ip>:8443/` in Safari on the iPhone, choose **On the
phone: measure** (or, for every control and number described below, **The
full phone page**, `/phone/`) and tap Start. The server console prints one line per second, e.g.
`30.0 fps | face: yes (100%) | 478 landmarks | clock: mediaTime | ...`.
Optional URL settings: `?w=1280&h=720&fps=30`. (60 frames a second was
tried and taken out again: it gained nothing.)

On the PC, open `https://localhost:8443/` and choose **On this PC: the live
map**. **The full viewer** (`/viewer/`), described below, shows more: the pulse
wave per patch, the estimated heart rate by each method (POS / CHROM / GREEN
switch), signal quality, and frame timing.

No phone handy? A fake phone with a known heart rate (server must be running):
```powershell
.venv\Scripts\python.exe -m pulsescape simulate --bpm 72
.venv\Scripts\python.exe -m pulsescape simulate --bpm 72 --bob-bpm 90   # brightness bobbing: fools GREEN
.venv\Scripts\python.exe -m pulsescape simulate --asymmetry 0.7   # left side pulses at 0.7x: shows in the map
.venv\Scripts\python.exe -m pulsescape simulate --face <recording> --sweep-ms 200   # your face, simulated pulse wave
```
Simulator sessions are recorded like real ones; delete them from
`recordings/` when done.

To replay a recorded session, pick it in the viewer's "Replay a recording"
list (1x, 2x or 4x; in the live map, press **S** for Setup). It runs through exactly the same code as live: the
same frames give exactly the same numbers (updates may land at slightly
different moments than they did live). A phone connecting takes over the view.

A best guess can appear after about 6 s of face data; the 10 s reading, which
"clear" needs, after 12 s. That reading is withheld (with the reason shown) when
the face is lost, data has gaps, the light or colour jumps suddenly, or there
is no pulse-like signal. Old readings are dimmed
and labelled "not live".

## The pulse map

Below the heart rate, the viewer's **Pulse map** shows the face in 3D (as in
a mirror), each of 84 small skin regions coloured by how strongly it pulses
with the whole face's heartbeat (estimated, % of brightness). The map
appears after 20 s of steady face and uses the newest 30 s. Views: strength,
timing (earlier/later than the whole face), confidence, left vs right,
change vs a saved baseline, and the heartbeat in slow motion. Regions the
map doesn't trust (too few pixels, turned away, moving, clipped, not
following the heartbeat) are grey; point at one to see why. Save a map as a
baseline (stored in `baselines/`, never committed) and compare later
sessions with it: only changes bigger than the measured noise count. The
phone page's `?regions=0` turns region averaging off.

## See the pulse (amplified on purpose)

- **Live, on the face in the picture, in the phone's browser:** tap **Show pulse**
  (or open `/phone/?pulse`; `?pulse=200` sets the amplification). The
  camera picture stays as it is and a soft flush swells over your skin with
  every heartbeat, amplified 200x (slider: 30-400x). How it works
  (`web/phone/pulseface.js`, all on the phone, nothing extra sent or stored):
  - The **beat** comes from the three big patches (forehead, two cheeks):
    the middle of their three values each frame, so one disturbed patch
    can't drag it along.
  - Nothing is shown until that beat **repeats like a heartbeat**: about
    6 s for a clear pulse (2 s for the filters to settle, then at least
    4 s to judge), up to 12 s or more for a faint one. The shorter the
    stretch judged, the stricter the test, so filtered camera noise alone
    still never passes. The picture blanks for a moment whenever you move.
  - Each of the 84 skin regions then pulses as strongly as its **own
    estimated pulse** (how much of the beat is in its own signal, averaged
    over ~15 s). An area whose colour pulses less shows weaker; a cooled
    patch of skin may show this.
  - **A hand over your face pulses too, and that is correct:** it is skin
    with a pulse of its own, in step with your face. What must not happen
    is the cheek's strength being painted on the hand, or the hand counting
    as "the left side of your face". A hand is the same colour as a cheek,
    so it is noticed by its brightness instead: a region that is 8% brighter
    or darker than usual, compared with the rest of the face, for half a
    second, is marked "changed". Its evidence starts again from nothing, it
    is drawn only by what is measured there now (a hand: the hand's pulse,
    fading in over ~10 s; an ice pack: nothing), and it is left out of the
    right/left numbers; the line under the picture says how many areas.
    When it looks like itself again the same happens in reverse; if it
    stays different for 30 s it is accepted as how that region looks now.
    Limits (seen in one session, replayed): a hand lit much
    brighter than the cheek was caught almost whole; a hand lit like the
    cheek only in part (7-12 of ~20 regions), so the rest of it still
    counted as face and pulled that side's number down; and its shadow and
    the shifted face mesh also marked 12-19 regions on the uncovered side.
  - A region too noisy to tell (about 15 small ones at the face's edge on
    the author's sessions) is drawn like the rest of the face, not by its own
    unreliable number.
  - Under the picture: the estimated strength of your right and left side
    with a ± (100% = like the patches). On four recorded sessions where
    nothing was done to either side, the two differed by 7-14 points on
    average and up to ~40 for moments in the poorer ones, so only a clear,
    lasting gap means something. The PC's pulse map (left vs right,
    baselines) is the careful version of the same comparison.
  - The flush is a deep, darker red rather than a bright blood red, on
    purpose: the screen shines on the face it measures, and this colour is
    chosen so its glow doesn't feed back into the measurement. Good room
    light still matters; in a dim room the screen is a large part of the
    light and the result can't be trusted.

## Cameras, how sure it is, and aiming

- **Camera control (phone page, "Camera" panel, once started):** choose the
  camera (front, rear, or any single rear lens Safari lists: wide, ultra
  wide, telephoto), the picture size, and every control that camera lets
  the browser set, each as a slider, menu or switch built from what the
  camera reports about itself (on the author's iPhone front camera: zoom
  1-10x and white balance; a rear camera may add torch, focus, exposure).
  `/phone/?camera=rear` starts on the rear camera. After each change the
  page says what the camera actually did (set / ignored / refused; Safari
  can't confirm the torch), and the PC logs it with the recording. Settings
  are kept together with the automatic lock, so zoom survives the lock and
  the lock survives a zoom. Switching camera or size keeps the session and
  recording going; the lock and the pulse view start settling again.
  To film yourself from a distance: rear camera, phone on a tripod (hand
  shake is far bigger than a pulse), zoom until your face fills about half
  the picture, good steady light; heart rate and map appear in the PC viewer
  as usual. Only measure people who know and agree.
- **Always a best guess:** the display shows the best
  heart rate it can find and says how sure it is, instead of staying blank
  when the picture moves. Next to the 10 s reading, the server follows the
  rate through the last minute, using all the skin regions
  (`pulsescape/signal/clean.py`, `track.py`), which keeps going when
  regions drop out or the light jumps. The number on screen is that
  followed rate (on six recordings of two people with a reference rate it was closer than
  the 10 s reading: within 3 a minute in 79% of moments from 30 s on,
  against 72%). It comes with one of three words: **clear** (the 10 s
  reading stands out of the noise, is believable as a pulse and agrees with
  the followed rate within 3 a minute: two methods, one answer), **likely**
  (the tracker is at least 0.7 sure of the followed rate; on seven
  such recordings that number was within 5 a minute in 95% of moments),
  **best guess, not confirmed** (shown anyway, with the main doubt in
  words; within 5 in 59% of moments). None of this is a validation: see
  "How accurate is it?" in the README. Like any method that follows a rate,
  it can start on a wrong rate and correct itself; the
  word says which stage it is in. No rate is shown only when there is none:
  no face right now, or too little measured yet. Switching between the
  front and the rear camera starts the measurement afresh (about 5 s of
  "collecting"): the picture then shows another face, and the old one's
  rate must not be carried over. Still an estimate from an
  experimental setup, not a medical measurement.
- **Is it believable?** the pulse maths always finds
  some strongest rhythm, and a camera's shake or a flicker of the light can
  stand out as well as a pulse does. So before a heart rate is shown as
  "clear", the server asks whether the face's skin regions support it over
  the last 10 s: does the rhythm have blood's colours (green most, red
  least, in step), do all parts of the face show it in step, and is it not
  the rhythm of the face's own movement in the picture
  (`pulsescape/confidence/believe.py`, kept live by `livebelief.py`). If
  not, the viewer says "unclear: a rhythm, but not believable as a pulse"
  with the reason. A rate that fails the check is still shown,
  as a "best guess, not confirmed"; the check decides the word, not whether
  you see a number. The check is strict: it also doubts some right rates
  when the phone is hand-held or the light is uneven. `python -m pulsescape analyze <recording>` ends with
  what the live display would have shown, every 5 s.
- **Aiming:** under the picture the phone page shows
  - a **steadiness bar**: how far the face moves in the picture from frame
    to frame, as a share of its width. Green ("Steady") is the level at
    which the pulse was found on the author's recordings (phone propped up);
    red means prop the phone on something (`web/phone/aim.js`);
  - the **PC's estimate** ("Estimated heart rate (experimental, from the
    PC): about 100 a minute · clear signal"), because the operator is
    looking at the phone, not the PC. No number is shown without its
    quality, none when the signal is unclear, and an estimate older than
    3 s is not shown at all;
  - a **reference heart rate** field: type what a watch, a finger oximeter
    or a counted pulse says and tap Note; it is stored in the recording
    with its time. Afterwards: `python -m pulsescape note <recording> --bpm 72`.
    `analyze` then says whether the estimate agrees with it. Without a
    reference, a heart rate from a difficult recording can't be called
    right or wrong.
  The page also records the **phone's own movement** (gyroscope and
  accelerometer, about 60 samples a second; Safari asks "allow motion
  access?" when you tap Start; `?motion=0` switches it off). Only those
  sensor numbers are sent, with the frames (`web/phone/motion.js`,
  protocol version 3). `python -m pulsescape analyze <recording>` reports
  how much the phone shook and at what rhythm, and warns when the heart
  rate read from the face has the same rhythm as the shake (a hand holding
  a phone trembles with its owner's heartbeat). Taking the shake out of the
  colour signals with these sensors was tried and gained nothing. Try the chain without
  a phone: `python -m pulsescape simulate --seconds 25 --shake-bpm 66`,
  then `analyze` the recording it names.
- **A video you filmed yourself (opt-in):** film 30-60 s with the iPhone
  Camera app (phone on a stand, steady daylight, keep still; Settings >
  Camera: 1080p 30 fps, HDR Video off), copy it to the PC by USB cable
  (iPhone > Internal Storage > DCIM in File Explorer), then:
  ```powershell
  .venv\Scripts\python.exe -m pulsescape magnify C:\Users\you\Videos\IMG_0001.MOV
  ```
  It finds the heart rate in the video, amplifies the colour changes at that
  rate pixel by pixel (Eulerian video magnification), and writes
  `IMG_0001-magnified.mp4` (original | magnified side by side) to play at
  real speed. Pulsescape never records video itself; this tool only reads a
  file you chose to make, and refuses anything inside `recordings/`.

Every session is recorded (numbers only, no video) to `recordings/`:
```powershell
.venv\Scripts\python.exe -m pulsescape recordings          # list
.venv\Scripts\python.exe -m pulsescape analyze <name>      # heart rate per patch and method
.venv\Scripts\python.exe -m pulsescape analyze <name> --deep  # + the rate followed forward and backward through the whole recording
.venv\Scripts\python.exe -m pulsescape timing <name>       # fps, jitter, dropped frames, latency, and where the phone's time per frame went
.venv\Scripts\python.exe -m pulsescape map <name> --at 60  # pulse map at 60 s (default: the end): summary + map-*.png
.venv\Scripts\python.exe -m pulsescape engine-check <name> # the phone's own maths (JavaScript) against the server's, moment by moment
```

## Without the PC: the estimate worked out on the phone

The heart rate on the phone page is worked out **on the phone itself**
(`web/engine/`, run in a background worker by `web/phone/local.js`): the
10 s reading, the rate followed over the last minute, the believability
check and the rule for the word, the same steps as the server's, ported
from `pulsescape/signal/` and `pulsescape/confidence/` to plain
JavaScript. The line then reads "Estimated heart rate (experimental, on
this phone)". `?local=0` switches it off (the PC's estimate is shown, as
before).

- **Opening the page without the PC.** The first time the page is opened
  from the PC it keeps a copy of itself on the phone (`web/phone/sw.js`);
  the status row "Works without PC" says "yes" when the copy is complete.
  After that the same address opens with the PC switched off or out of
  reach, and Start measures as usual (no pulse map then). The copy belongs
  to the PC's address: if that changes, open the page from the PC once
  more. The copy is always
  one whole version of the page: when the PC's files have changed, all of
  them are fetched before the old copy is replaced.
- **Recording without the PC (outdoors).** If the PC has not answered
  within the first second and a half of frames, the session is kept on
  the phone instead: the same per-frame numbers the PC would have got
  (never video), in the browser's own storage (`web/phone/keep.js`). The
  row "Recording" then reads "on this phone: 42 s, 8.1 MB" (about 12 MB a
  minute) and "Link" reads "no PC". A reference heart rate typed in is
  kept with it. One page load is one recording: reload the page for the
  next one. Back home, just open the page: with the PC in reach it sends
  what it kept by itself and says "Sent to the PC: ..." (out of reach it
  says "Kept on this phone: 3 recordings, ..." with a button **Send to
  the PC** for later). Each session becomes an ordinary recording, named
  after the time it was made, and is deleted from the phone only once the
  PC has confirmed it (`pulsescape/sources/kept.py`). Nothing special is
  needed in the address: the same page records to the PC when it is
  there and to the phone when it is not. (`?keep=1` only exists to try
  the keeping at home, with the PC on.)
  Before going out: open the page from the PC once and see that "Works
  without PC" says "yes". Hand over soon: Safari may clear a site's
  storage after some weeks without a visit, and closing the page can
  cost the last second.
- **A face far away.** The face mesh first has to find the face, and
  its finder sees the picture shrunk to 128 x 128 pixels: in a 720 x 1280
  picture a face under about a sixth of the width is not found, however
  sharp it is. So while no face is found, the page also shows the finder
  square cut-outs of the picture and shifts the points back; colours are
  read from the full picture as always (`web/phone/farface.js`). It
  looks at squares around the middle, halving down to 64 pixels, and in
  turn at squares covering the whole picture, so a small face anywhere is
  found within about 7 s. **Tap the face on the picture** if it is not
  found by itself (very small, or the page follows something else): the
  search then looks only there, until you tap "Look everywhere". The row
  "Face" says "yes (far: found in a 180 px cut-out)". With the real model
  on a shrunk sample portrait (`experiments/far_face.mjs`): found down
  to 10 px wide in the middle or where tapped (before: 130 px) and 24 px
  anywhere else; a sharp picture, so the best case. For the greatest
  distance: phone on a tripod, the camera's full zoom, the LARGEST
  picture size (more real pixels of the face for the points and the
  colours). `?far=0` switches it off.
- **Is the phone's answer the server's answer?** `engine-check` replays a
  recording's bytes through both and prints them side by side; they should
  agree at every moment. With the PC connected, the phone also tells it
  what it worked out (a `local_estimate` message, kept in the recording).
- **Where does the phone's time go?** Once a second the phone reports how
  long each part of its work per frame took (copy the picture, face mesh,
  read the pixels back, average, send, draw: `web/phone/cost.js`) and how
  long each stage of its own pulse maths took. `timing` prints both. Read
  them as averages: Safari's clock ticks in whole milliseconds.
- **Comparing the page's modes in one go:** open the phone page with
  `?tour` (or `?tour=45` for 45 s per mode) and tap Start. Once the camera
  has settled it goes through its modes by itself, 60 s each: dots and
  outlines, nothing drawn, the pulse view, then nothing drawn with the
  phone's own maths off; it says on screen where it is and when it has
  finished. `timing` on that recording prints one block per mode
  (`web/phone/tour.js`).
- **Comparing ways of calling the face mesh** (the mesh is 85% of the
  phone's time per frame): `?tour=mesh` (or `?tour=mesh,45`) runs five
  modes instead, nothing drawn: the mesh given the camera picture directly
  (the usual way), given our copy of the picture (the way it
  was before), given a half-size picture, run on the processor instead of
  the graphics chip, and the usual way once more (the phone warms up
  meanwhile; the first and last show how much that alone changes).
  `timing` adds a table of the five side by side, and
  `experiments/mesh_probe.py <recording>` says what each did to the mesh
  itself (face found, how much the points tremble). `?mesh=canvas` (or
  `half`, `cpu`) uses another way for a whole session
  (`web/phone/meshfeed.js`). Only the mesh's input changes; colours always
  come from the full picture. On the author's iPhone the camera picture
  directly costs 10.5 ms a frame against 12.6 for our copy, with the mesh
  as steady, which is why it is the usual way.
- The band-pass filter's design is not redone in JavaScript: it is written
  by `python -m pulsescape.engine_table` into `web/engine/filter_table.js`.

## A 3D scan of your own face

The steps are in the [README](../README.md#put-the-map-on-your-own-face). To list the scans on this PC:

```powershell
.venv\Scripts\python.exe -m pulsescape scans
```

A scan is one folder in `scans/`; delete the folder to remove it. How a scan is
matched to the map is explained at the top of `web/viewer/scanfit.js`.

## The messages between the parts

What the phone, the server and the viewer send each other, for anyone changing
the code: [phase2-contracts.md](phase2-contracts.md).
