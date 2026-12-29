"""MediaPipe's canonical face: the reference face the landmark numbers refer to.

`shared/canonical_face_model.obj` comes from MediaPipe (Apache-2.0, commit
a908d668, unchanged since 2020). It holds the 468 face-mesh points in a
standard front-facing pose, in centimetres, with y pointing up and z
towards the camera. Point i in the file is landmark i from Face Landmarker.
(Landmarks 468-477 are the irises; they aren't in this file.)

We use it to design and check patches: where they sit on a typical face,
whether their outlines are clean, and which landmark mirrors which.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import config

CANONICAL_OBJ = config.SHARED_DIR / "canonical_face_model.obj"
CANONICAL_SHA256 = "8bac80443397e113f41a8b565ea72c59390bc031d9defab289dba7bc0c54e618"


@dataclass
class CanonicalFace:
    vertices: np.ndarray  # (468, 3) x, y, z in cm
    triangles: np.ndarray  # (898, 3) landmark indices of each mesh triangle

    def mirror_map(self) -> np.ndarray:
        """For each landmark, the landmark on the opposite side of the face.

        Reflect every point across the face's centre line (x -> -x) and take
        the nearest point. Landmarks on the centre line map to themselves.
        """
        reflected = self.vertices * np.array([-1.0, 1.0, 1.0])
        d = np.linalg.norm(reflected[:, None, :] - self.vertices[None, :, :], axis=2)
        return d.argmin(axis=1)


def load_canonical_face(path: Path = CANONICAL_OBJ) -> CanonicalFace:
    vertices, triangles = [], []
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "v":
            vertices.append([float(p) for p in parts[1:4]])
        elif parts[0] == "f":
            # "f a/ta b/tb c/tc": a, b, c are 1-based vertex numbers.
            triangles.append([int(p.split("/")[0]) - 1 for p in parts[1:4]])
    return CanonicalFace(np.array(vertices), np.array(triangles, dtype=np.int64))
