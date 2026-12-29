import numpy as np
import pytest

from pulsescape import config
from pulsescape.frame import Frame


@pytest.fixture(autouse=True)
def isolated_recordings(tmp_path, monkeypatch):
    """Every test records into its own temporary folder, never recordings/ (nor baselines/)."""
    from pulsescape.sources import kept, live

    from pulsescape.hub import HUB

    root = tmp_path / "recordings"
    monkeypatch.setattr(config, "RECORDINGS_DIR", root)
    monkeypatch.setattr(config, "BASELINES_DIR", tmp_path / "baselines")
    live._SESSIONS.clear()
    kept.reset()
    HUB.reset()
    yield root
    live._SESSIONS.clear()
    kept.reset()
    HUB.reset()


@pytest.fixture
def make_frame():
    """Build a plausible Frame: 30 fps media-time timestamps, 478 landmarks."""

    def _make(
        i: int = 0,
        *,
        face: bool = True,
        t_media_ms: float | None = None,
        t_capture_ms: float = float("nan"),
        presented: int | None = None,
        patches: int = 0,
    ) -> Frame:
        rng = np.random.default_rng(i)
        return Frame(
            frame_index=i,
            presented_frames=presented if presented is not None else i + 1,
            t_callback_ms=1000.0 + i * 33.4,
            t_capture_ms=t_capture_ms,
            t_media_ms=t_media_ms if t_media_ms is not None else i * 1000.0 / 30,
            t_send_ms=1008.0 + i * 33.4,
            processing_ms=8.5,
            width=720,
            height=1280,
            face_found=face,
            landmarks=rng.random((478 if face else 0, 3), dtype=np.float32),
            transform=np.arange(16, dtype=np.float32) if face else None,
            patch_rgb=(rng.random((patches, 3), dtype=np.float32) * 255).astype(np.float32),
            patch_clipped=np.full(patches, 0.02, np.float32),
            patch_count=np.full(patches, 4000, np.uint32),
        )

    return _make
