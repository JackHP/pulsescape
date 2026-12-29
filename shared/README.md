# Shared definitions

Used by both the phone's JavaScript and the PC's Python, so the two can't drift apart.

- `canonical_face_model.obj`: MediaPipe's standard face, 468 points and their
  triangles. Copyright The MediaPipe Authors, Apache License 2.0. Copied unchanged from
  [their repository](https://github.com/google-ai-edge/mediapipe).
- `patches.json`: three large patches of skin (forehead and both cheeks), for the pulse traces.
- `regions.json`: the 84 small areas of skin for the map. Made by
  `python -m pulsescape regions`; don't edit it by hand.
