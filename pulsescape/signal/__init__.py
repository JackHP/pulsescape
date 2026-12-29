"""Signal processing: from patch colours over time to a pulse wave and heart rate.

The chain, in order:
  resample.py   uneven frame times -> evenly spaced samples
  methods.py    colour (R, G, B) -> one pulse signal (POS, CHROM, GREEN)
  filters.py    keep only heart-rate frequencies (0.7-4 Hz = 42-240 BPM)
  heart_rate.py pulse signal -> spectrum -> BPM and signal-to-noise ratio
  artifacts.py  spot sudden brightness jumps (exposure, lighting, movement)
  analyze.py    runs the chain on a recording
"""
