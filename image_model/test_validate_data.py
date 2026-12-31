"""Tests for FroggyImage dataset validation."""
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from validate_data import inspect_dataset


class DatasetValidationTests(unittest.TestCase):
    def test_valid_image_with_caption_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 24), "green").save(root / "frog.png")
            (root / "frog.txt").write_text("a green frog", encoding="utf-8")

            self.assertEqual(inspect_dataset(root), 0)

    def test_missing_caption_is_a_warning_not_an_error(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 24), "green").save(root / "frog.png")

            self.assertEqual(inspect_dataset(root), 0)

    def test_corrupt_image_fails_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "broken.png").write_bytes(b"not an image")

            self.assertEqual(inspect_dataset(root), 1)

    def test_empty_dataset_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(SystemExit):
                inspect_dataset(directory)


if __name__ == "__main__":
    unittest.main()
