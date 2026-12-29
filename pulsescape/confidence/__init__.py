"""How much to trust each region of the pulse map (a separate, swappable module).

The map maths (signal/maps.py) measures each region's pulse; this package
judges whether that measurement deserves to be shown:

  geometry.py  where the face points: how squarely each region faces the
               camera (region_facing) and how much the face moves between
               frames (face_motion), from the face-mesh landmarks.
  score.py     one number per region, 0..1, plus short plain-word reasons
               ("few pixels", "turned away", ...). The viewer greys out
               regions below 0.5.

  believe.py   a different question, about the whole face's heart rate: is the
               proposed rate believable as a pulse at all (blood's colours,
               all parts of the face in step, not the face's own movement)?
               Used live by livebelief.py.

To try a different confidence model, replace score_regions with another
function taking the same inputs and returning RegionScores.
"""

from .geometry import face_motion, region_facing
from .score import SHOW_THRESHOLD, RegionScores, score_regions

__all__ = ["face_motion", "region_facing", "score_regions", "RegionScores", "SHOW_THRESHOLD"]
