"""Where the face points, from the face-mesh landmarks.

Landmarks come normalized like MediaPipe's: x and y in 0..1 of the frame's
width and height, z the depth (smaller = closer to the camera) in roughly
the same scale as x. Multiplying x and z by the width and y by the height
gives a 3D point cloud in pixels with true proportions.

Facing: a patch of skin seen straight on shows its own colour; seen at a
grazing angle (the far cheek when the head is turned) it shows little skin,
more shine and some background, and its "pulse" can't be trusted. For each
region we add up its triangles' normals (the direction each little surface
points, weighted by its size) and take the cosine of the angle between that
average direction and the line to the camera: 1 = facing the camera,
0 = edge-on, below 0 = turned away (hidden).

Motion: how many pixels the face moved since the previous frame. We take
the median over all landmarks, so one badly tracked point can't fake a
movement and a blink doesn't count as one.
"""

from __future__ import annotations

import numpy as np

MESH_POINTS = 468  # landmarks 468-477 are the irises; regions never use them


def _region_triangles(regions) -> tuple[np.ndarray, np.ndarray]:
    """All regions' triangles in one (T, 3) array, and where each region's run starts."""
    tris, starts = [], []
    for r in regions:
        starts.append(len(tris))
        tris.extend(r.triangles)
    return np.asarray(tris, dtype=np.int64), np.asarray(starts, dtype=np.int64)


def region_facing(landmarks: np.ndarray, regions, width: int, height: int) -> np.ndarray:
    """Cosine of the angle between each region and the camera: (R,), or (N, R) for (N, 478, 3).

    landmarks: (478, 3) or (N, 478, 3) normalized like MediaPipe (468 points
    is enough). Frames whose landmarks aren't finite give 0 for every region
    (unknown: treated as not facing the camera).
    """
    lm = np.asarray(landmarks, dtype=np.float64)
    if lm.shape[-1] < 3 or lm.shape[-2] < MESH_POINTS:
        raise ValueError(f"need landmarks (..., {MESH_POINTS}+, 3) with depth; got {lm.shape}")
    single = lm.ndim == 2
    if single:
        lm = lm[None]
    pts = lm[..., :3] * np.array([width, height, width], dtype=np.float64)  # pixels, true proportions
    tris, starts = _region_triangles(regions)
    p = pts[:, tris]  # (N, T, 3 corners, 3 coords)
    a, b = p[:, :, 1] - p[:, :, 0], p[:, :, 2] - p[:, :, 0]
    # Cross product written out (numpy 2's np.cross refuses some shapes). Its
    # length is twice the triangle's area, so big triangles count more.
    normal = np.stack([a[..., 1] * b[..., 2] - a[..., 2] * b[..., 1],
                       a[..., 2] * b[..., 0] - a[..., 0] * b[..., 2],
                       a[..., 0] * b[..., 1] - a[..., 1] * b[..., 0]], axis=-1)
    total = np.add.reduceat(normal, starts, axis=1)  # (N, R, 3): one summed normal per region
    length = np.linalg.norm(total, axis=-1)
    # Image coordinates have y pointing down and z pointing away from the
    # camera: the canonical face turned 180 degrees about the x axis. So a
    # surface facing the camera has a normal with NEGATIVE z here, and the
    # cosine to the camera is -z / length.
    with np.errstate(invalid="ignore", divide="ignore"):
        cos = np.where(length > 0, -total[..., 2] / np.where(length > 0, length, 1.0), 0.0)
    cos = np.nan_to_num(np.clip(cos, -1.0, 1.0), nan=0.0)
    return cos[0] if single else cos


def face_motion(landmarks: np.ndarray, width: int, height: int) -> np.ndarray:
    """How far the face moved since the previous frame, in pixels: (N,) for (N, 478, 2+).

    Median over landmarks of each point's 2D movement. The first frame, and
    any frame where it or the previous frame has no (finite) landmarks, gives
    NaN (unknown); compute_map ignores unknown values.
    """
    lm = np.asarray(landmarks, dtype=np.float64)
    if lm.ndim != 3 or lm.shape[-1] < 2:
        raise ValueError(f"need landmarks (N, points, 2+); got {lm.shape}")
    xy = lm[:, :MESH_POINTS, :2] * np.array([width, height], dtype=np.float64)
    out = np.full(len(xy), np.nan)
    if len(xy) > 1:
        step = np.linalg.norm(np.diff(xy, axis=0), axis=-1)  # (N-1, points)
        known = np.isfinite(step).all(axis=1)
        out[1:][known] = np.median(step[known], axis=1)
    return out
