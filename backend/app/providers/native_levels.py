"""Keep overloaded Apple model output intact before encoding a take."""
import math

from .base import pcm_to_wav


def native_wav(samples, sample_rate: int) -> bytes:
    import numpy as np

    if samples.dtype == np.int16:
        return pcm_to_wav(samples, sample_rate)
    if samples.dtype == np.float16:
        # Float16 rounds the PCM scale 32767 to 32768, reversing positive peaks.
        samples = samples.astype(np.float32)

    # Measure after trimming and fades. One gain across frames and channels
    # preserves the stereo image and relative peaks that PCM clipping loses.
    peak = float(np.abs(samples).max(initial=0))
    if not math.isfinite(peak):
        raise RuntimeError("native model returned non-finite samples")
    if peak > 1:
        samples = samples * (10 ** (-1 / 20) / peak)
    return pcm_to_wav(samples, sample_rate)
