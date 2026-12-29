# Other people's work in and around Pulsescape

Pulsescape's own code is under the [Apache License 2.0](LICENSE). The parts
below belong to others and keep their own licences.

## In this repository

| What | Where | From | Licence |
|---|---|---|---|
| The canonical face model (468 points and their triangles) | `shared/canonical_face_model.obj`, unchanged | MediaPipe, Copyright The MediaPipe Authors | Apache 2.0 |
| Lists of which face points outline the eyes, brows, lips and face | used in `pulsescape/regions_build.py`; `shared/regions.json` and `shared/patches.json` are built on the same numbering | MediaPipe, Copyright The MediaPipe Authors | Apache 2.0 |

The areas of skin in `shared/regions.json` and `shared/patches.json` are
Pulsescape's own design, drawn on that model.

## Downloaded by `python -m pulsescape vendor`

Not in this repository. The command fetches fixed versions, checks each one
against a known hash and puts them in `web/vendor/`, which Git ignores.

| What | Used for | Licence |
|---|---|---|
| `@mediapipe/tasks-vision` | finding the face, in the browser | Apache 2.0 |
| The `face_landmarker` model | the same | Apache 2.0, with a model card |
| three.js | drawing the face in 3D | MIT, Copyright three.js authors |
| Archivo | the typeface | SIL Open Font License 1.1, Copyright The Archivo Project Authors |

The licence texts of three.js and Archivo are saved beside them. Read the face
model's card before you build on it: Google describes what the model is meant
for, and it is not meant for decisions that anyone's life or health depends on.

## Installed by `pip`

| What | Licence |
|---|---|
| FastAPI, Uvicorn, websockets, httpx, pytest | MIT or BSD |
| NumPy, SciPy | BSD |
| imageio-ffmpeg | BSD |

imageio-ffmpeg brings an FFmpeg program with it, which is under the GNU General
Public License. Pulsescape runs it as a separate program, and only for
`pulsescape magnify`. If you pass on a bundle that contains it, the GPL's terms
apply to that program.

## Installed by you

[mkcert](https://github.com/FiloSottile/mkcert) (BSD) makes the local HTTPS certificate.
