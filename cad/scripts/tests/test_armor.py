"""The V1.1.0 appendix uses the same physical dot positions in both colors."""

from pathlib import Path
import unittest

import numpy as np
from PIL import Image
from scipy.ndimage import center_of_mass, label

from cad.scripts.lib.armor import MODULE, SPEC, led_centers


class ArmorAtlasTest(unittest.TestCase):
    def test_published_atlas_has_complete_dots_including_each_corner(self):
        path = Path(__file__).resolve().parents[3] / 'assets/robots/shared/armor-matrix.png'
        with Image.open(path) as image:
            self.assertEqual(image.format, 'PNG')
            pixels = np.asarray(image.convert('RGB'))
        self.assertFalse(np.any(np.ptp(pixels, axis=2)))
        tiles = pixels[:, :, 0].reshape(2, 512, 3, 512).transpose(0, 2, 1, 3).reshape(6, 512, 512)
        # Appendix 3, figures 3–14. Sixteen plus fourteen diodes per side pair
        # and one extra midpoint on each 45-degree edge give the 64-dot bezel.
        symbols = ('1', '3', '4', '7', 'base', 'outpost')
        self.assertEqual(tuple(SPEC['atlas']['order']), symbols)
        for symbol, count, tile in zip(symbols, (44, 54, 60, 51, 72, 58), tiles, strict=True):
            with self.subTest(symbol=symbol):
                self.assertFalse(tile[[0, -1]].any() or tile[:, [0, -1]].any())
                regions, total = label(tile > 128)
                self.assertEqual(total, count + 64)
                # Overlapping draw rectangles must not overwrite a quarter of
                # the neighbouring corner LED. Allow for pixel-grid rounding.
                areas = np.bincount(regions.ravel())[1:]
                self.assertGreater(areas.min() / areas.max(), .94)
                centers = np.asarray(center_of_mass(tile, regions, np.arange(1, total + 1)))
                mm = ((centers[:, ::-1] + .5) / 512 - .5) * [MODULE['screenWidth'], MODULE['screenHeight']]
                expected = np.array(list(led_centers(symbol))) * SPEC['matrix']['pitchMm']
                distance = np.linalg.norm(mm[:, None] - expected, axis=2)
                self.assertLess(distance.min(axis=0).max(), .05)
