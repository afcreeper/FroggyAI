"""Tests for FroggyImage prompt-gallery diagnostic metrics."""
import unittest

from PIL import Image

from evaluate import summarize_image


class EvaluationDiagnosticTests(unittest.TestCase):
    def test_solid_image_is_reported_as_single_color(self):
        report = summarize_image(Image.new("RGB", (8, 8), "green"))
        self.assertEqual(report["width"], 8)
        self.assertEqual(report["height"], 8)
        self.assertEqual(report["unique_colors"], 1)
        self.assertEqual(report["channel_stddev"], [0.0, 0.0, 0.0])

    def test_pixel_diagnostics_do_not_claim_semantic_quality(self):
        report = summarize_image(Image.new("RGB", (8, 8), "blue"))
        self.assertIn("channel_mean", report)
        self.assertIn("unique_colors", report)


if __name__ == "__main__":
    unittest.main()
