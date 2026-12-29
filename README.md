# Pulsescape

**A heart rate, and a live 3D map of the pulse across a face, from an ordinary iPhone camera.**

With every heartbeat your skin changes colour by about a tenth of a percent.
You can't see it. A camera can. Pulsescape is a web page for the phone that
measures it, and a small server on your own PC that draws where on the face
the pulse shows, and how strongly.

![The PC's live view: an estimated heart rate of 72, how sure it is, and a 3D face coloured by the pulse](docs/viewer-demo.png)
*The live view on the PC, here with made-up demo data.*

> **Experimental, and not a medical device.** Every number is an estimate and
> can be wrong. Do not use it for diagnosis, treatment, fitness or safety
> decisions. If you are worried about your heart, see a doctor.

## What it does

- **Estimates a heart rate from the camera picture**, with nothing touching the skin.
- **Says how sure it is.** Every number comes with one of three words: *clear*,
  *likely* or *best guess*. A best guess is often wrong, and the page says why it doubts it.
- **Maps the pulse over 84 areas of the face in 3D**: how strongly each one
  pulses, how the left compares with the right, and what changed since a saved map.
- **Draws the map on your own face**, if you give it a [3D scan](#put-the-map-on-your-own-face).
- **Keeps the video on the phone.** Your PC gets only numbers: colour averages, face points,
  motion-sensor readings, camera settings and timestamps. There is no cloud, no account and no analytics.
- **Works away from the PC too.** Once loaded, the phone page estimates the heart rate by itself.

## What you need

- A **Windows PC** with **Python 3.12 or newer**.
- An **iPhone** with Safari, on the same Wi-Fi as the PC.
- Some patience the first time. Safari gives a page the camera only over
  HTTPS, so you make a certificate on your PC and install it on the phone.

It is tested on Windows 11 and iPhone Safari only. Other systems may work;
nobody has checked.

## 1. Install it on the PC

In PowerShell:

```powershell
git clone https://github.com/JackHP/pulsescape.git
cd pulsescape
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m pulsescape vendor
```

The last line downloads the face tracker, the 3D library and the font. Their
versions are pinned and every download is checked against a known hash.

Then make the certificate:

```powershell
winget install FiloSottile.mkcert
```

Open a new PowerShell window in the same folder, so it finds mkcert, and run:

```powershell
.venv\Scripts\python.exe -m pulsescape cert
```

Windows asks once whether to trust the "mkcert" authority. Choose **Yes**.

## 2. Try it without a phone

Start the server:

```powershell
.venv\Scripts\python.exe -m pulsescape serve
```

In a second window, start a pretend phone whose heart rate is 72:

```powershell
.venv\Scripts\python.exe -m pulsescape simulate --bpm 72
```

Open `https://localhost:8443/` on the PC and choose **On this PC: the live
map**. The number should settle near 72, and the map appears after about 20 seconds.

## 3. Connect the iPhone

This is done once per phone.

1. On the PC, run:
   ```powershell
   .venv\Scripts\python.exe -m pulsescape cert --serve-ca
   ```
2. In Safari on the iPhone, open the `http://...:8000/` address it prints and tap **Download profile**.
3. Open **Settings**, tap **Profile Downloaded**, then **Install**. "Not Verified" is expected.
4. Go to **Settings > General > About > Certificate Trust Settings** and turn on
   **mkcert local CA**. Safari ignores the certificate until you do.
5. Back on the PC, press Ctrl+C.

mkcert keeps a file called `rootCA-key.pem` on your PC. Never share it: whoever
has it could pretend to be any website to your phone. To undo all this later,
delete the profile under **Settings > General > VPN & Device Management**.

If the phone can't reach the PC, or the PC's address changes, see the
[guide](docs/guide.md#https-certificate-safari-needs-https-for-the-camera).

## 4. Measure

1. Start the server on the PC (`pulsescape serve`, as above).
2. In Safari on the iPhone, open `https://<your PC's address>:8443/` and choose
   **On the phone: measure**. The server prints the address when it starts.
3. Hold the phone at face height, about 40 cm away, in steady light. Better still, prop it up.
4. Tap **Start**, allow the camera, and keep still.

A first guess comes within about 12 seconds and a surer number can take
longer. Read the word beside it before you believe it:

| Word | What it means |
|---|---|
| **Collecting** | Not enough has been measured yet. |
| **Best guess** | The strongest rhythm found, but not confirmed. Often wrong. |
| **Likely** | The rate followed over the last minute has settled. |
| **Clear** | Two separate ways of measuring agree, and the rhythm looks like a pulse. |

If it stays on *best guess*: more light, less movement, the face larger in the picture.

## Put the map on your own face

By default the map is drawn on a plain mask. With a 3D scan it is drawn on you.
These steps use **Scaniverse**, a free scanning app for the iPhone (iOS 16.6 or
newer, iPhone XS or XR or later). An iPhone Pro's LiDAR sensor helps but is not needed.

> **Choose "Classic", not "New".** Scaniverse asks which version you want. *New*
> needs an account and sends your scan to its maker's servers to build the model.
> *Classic* builds it on your phone. Don't use its **Post** button either: that uploads the scan.

**Get ready**

- Even, soft light: outdoors in the shade, or indoors by a window.
- Hair off the forehead, glasses off, eyes open, face relaxed.
- Sit still and have someone else walk around you with the phone. It is hard to do alone.

**Scan**

1. In Scaniverse, tap **New Scan** and choose **Mesh**, not **Splat**. Pulsescape can't read a splat.
2. If it asks for a size, choose the smallest one that fits a head.
3. Tap the red button to record. Move slowly in an arc from one ear to the
   other: once level with the face, once from a little above, once from a little
   below. The red stripes on the screen vanish where enough has been seen.
4. Tap the button again to stop.
5. If it asks how to process the scan, choose **Detail**, the mode meant for people and small objects. Then **Save**.
6. Optional: **Edit**, then **Crop**, to cut away the room and shoulders.

**Export and send it to your PC**

1. In the scan, tap **Share**, then **Export Model**, then **GLB**, then **Save to Files**.
2. With the server running, open `https://<your PC's address>:8443/scan/` in Safari on the iPhone.
3. Tap **Choose the .glb file** and pick the one you saved. Wait for "Arrived on the PC".

**Fit it to the map**

1. On the PC, open the live map and press **S** for Setup.
2. Under **Face shape**, choose your scan and press **Find my face**.
3. Thin outlines appear on the scan. If they sit on your eyes, brows and lips,
   choose **Looks right: save**. If not, turn the scan to face you and choose
   **Find it from this view**, or **Click six points myself**.

The scan is kept in the `scans` folder on your PC and goes nowhere else. It is
a picture of your face, so treat it like one.

Scaniverse's buttons can change. These names come from its published release
notes and a university tutorial, some of them several years old. What matters:
a **mesh**, made **on the phone**, exported as **GLB**.

## How it works

1. **Find the face.** On the phone, Google's MediaPipe finds 478 points on the face in every frame.
2. **Average the colour.** The page averages red, green and blue over 84 areas
   of skin, leaving out eyes, brows, lips and the edge of the face. Averaging
   thousands of pixels is what makes so small a change measurable.
3. **Take out light and movement.** Those change all three colours together. Blood
   changes green the most. Combining the colours cleverly (the POS method, with CHROM and
   GREEN beside it for comparison) keeps the pulse and cancels most of the rest.
4. **Follow the rhythm.** One reading comes from the last 10 seconds. A tracker
   follows the rate over the last minute, much as you would follow a tune through noise.
5. **Doubt it.** Does the rhythm have blood's colours? Do all parts of the face
   show it? Is it only the head or the camera moving? The answers help choose the word you see.
6. **Draw the map.** Each area is compared with the whole face's beat. Areas that
   can't be trusted are hatched, not coloured in.

![The 84 areas of skin](docs/regions.png)

The code explains itself in plain language, for readers who are new to signal
processing. Good places to start: [`methods.py`](pulsescape/signal/methods.py) (colour
to pulse), [`track.py`](pulsescape/signal/track.py) (following the rate) and
[`believe.py`](pulsescape/confidence/believe.py) (the doubting).

## How accurate is it?

**Not validated.** This is a small test by the author, not a study: seven
recordings of two people, each with a single reference rate typed in by hand,
checked every 2.5 seconds.

| Word shown | How often it was shown | Within 3 beats a minute | Within 5 | Worst miss |
|---|---|---|---|---|
| Clear | 34% | 87% | 98% | 6 |
| Likely | 37% | 82% | 95% | 7 |
| Best guess | 29% | 45% | 59% | 47 |

The rule for *likely* was chosen on these same recordings, so expect worse on
yours. The recordings and raw results are not published, because they are dated
heart rates of real people.

**Where it goes wrong:**

- **It always looks for a rhythm.** Pointed at a photograph, which has no pulse,
  it still showed best guesses of 92, 134 and 166. A number alone proves nothing. Read the word.
- **Movement.** Walking, talking or a hand-held phone can hide the pulse or imitate one.
- **Light.** Dim, flickering or changing light spoils it.
- **Skin tone.** Darker skin reflects less of the light this method needs, and published
  studies of the technique report larger errors. It has not been tested here across skin tones.
- **Distance.** The smaller the face in the picture, the weaker the signal.
- **The map shows how strongly the skin's colour pulses.** It does not measure blood
  flow. Light, angle, pressure and skin thickness change it too.

### What didn't work

Much of the effort went into a moving or hand-held camera. To score ideas
fairly, a pulse of known rate was added to three hand-held clips, and each method
was marked right if it came within 3 beats a minute.

- **Hand-held is still mostly wrong.** Taking the tallest peak of each 10
  seconds was right in 10% of answers. The best of nine methods, the tracker used
  here, managed 21%.
- **Being sure and wrong could be fixed.** That simple method was confident and wrong in 19% of
  answers. The checks in step 5 above brought it under 1%, at the price of rarely being sure.
- **The phone's motion sensors** added nothing. The picture already shows the movement.
- **Other ways of mixing the colours** did no better than POS.
- **A vote between methods** misled: they can all agree on the shake.
- **Looking at a whole clip afterwards** did no better than live, and
  60 frames a second no better than 30.

These are small tests, so treat differences of a few points as noise.

## Your data

- The video is never sent or saved. It is read frame by frame in the phone's browser and dropped.
- Your PC keeps the numbers from each session in `recordings`, saved maps in
  `baselines` and scans in `scans`. Git ignores all three. Delete them whenever you like.
- Without the PC, the phone keeps those numbers itself until it can hand them over.
- The server is for your own network. **Anyone on the same Wi-Fi can open its
  pages**, so don't run it on a public or shared one, and never open its port to the internet.
- The program goes online for one thing: the `vendor` step's downloads.

These are measurements of a body. Treat them as private.

## Use it decently

Measure yourself, or people who know what this is and have agreed. Please don't use it:

- to measure anyone secretly or without their consent;
- to screen or judge people for jobs, insurance, policing, borders or school;
- to claim that someone is lying, stressed, ill or feeling something.

It can't do those things reliably, and people should not be measured without being asked.

## More

- [The guide](docs/guide.md): every view, option and command, recording and
  replaying, working without the PC, and amplifying the pulse in a video you filmed.
- [The messages between the parts](docs/phase2-contracts.md): what the phone, the server and the viewer send each other.
- Security notes and how to report a problem: [SECURITY.md](SECURITY.md).

To run the tests (some need [Node.js](https://nodejs.org) and are skipped without it):

```powershell
.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
.venv\Scripts\python.exe -m pytest
```

This is a personal project, shared as it is. Bug reports are welcome; replies may be slow.
Please don't attach recordings, scans or pictures of faces to an issue.

## Built on

The ideas are other people's published research, above all:

- W. Verkruysse, L. O. Svaasand and J. S. Nelson, "Remote plethysmographic imaging using ambient light", 2008 (GREEN)
- G. de Haan and V. Jeanne, "Robust pulse rate from chrominance-based rPPG", 2013 (CHROM)
- W. Wang, A. C. den Brinker, S. Stuijk and G. de Haan, "Algorithmic principles of remote PPG", 2017 (POS)

The software: [MediaPipe](https://github.com/google-ai-edge/mediapipe), [three.js](https://threejs.org),
[FastAPI](https://fastapi.tiangolo.com), [NumPy](https://numpy.org), [SciPy](https://scipy.org),
[mkcert](https://github.com/FiloSottile/mkcert) and the typeface
[Archivo](https://github.com/Omnibus-Type/Archivo).

## Licence

[Apache License 2.0](LICENSE). Other people's parts keep their own licences:
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

If you want to use this in a product, do your own patent and regulatory checks.
