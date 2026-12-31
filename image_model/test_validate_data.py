"""Tests for FroggyImage dataset validation."""
import io
import tempfile
import unittest
from contextlib import redirect_stdout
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

    def test_truncated_image_fails_full_decode(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            buffer = io.BytesIO()
            Image.new("RGB", (64, 64), "blue").save(buffer, format="JPEG")
            raw = buffer.getvalue()
            (root / "truncated.jpg").write_bytes(raw[: len(raw) // 2])

            self.assertEqual(inspect_dataset(root), 1)

    def test_invalid_utf8_caption_fails_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 32), "green").save(root / "frog.png")
            (root / "frog.txt").write_bytes(b"\xff\xfe invalid utf8")

            self.assertEqual(inspect_dataset(root), 1)

    def test_duplicate_and_extreme_aspect_ratio_emit_warnings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = root / "a.png"
            second = root / "b.png"
            Image.new("RGB", (120, 20), "red").save(first)
            second.write_bytes(first.read_bytes())
            output = io.StringIO()
            with redirect_stdout(output):
                code = inspect_dataset(root)
            text = output.getvalue()
            self.assertEqual(code, 0)
            self.assertIn("Duplicate images (SHA-256): 1", text)
            self.assertIn("extreme aspect ratio", text)

    def test_required_provenance_rejects_missing_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 32), "green").save(root / "frog.png")
            output = io.StringIO()
            with redirect_stdout(output):
                code = inspect_dataset(root, require_provenance=True)
            self.assertEqual(code, 1)
            self.assertIn("Required provenance manifest is missing", output.getvalue())

    def test_complete_provenance_manifest_passes(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 32), "green").save(root / "frog.png")
            manifest = {
                "images": [{
                    "path": "frog.png",
                    "source": "Creator-provided test asset",
                    "license": "CC0-1.0",
                    "license_url": "https://creativecommons.org/publicdomain/zero/1.0/"
                }]
            }
            (root / "dataset-manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )
            self.assertEqual(inspect_dataset(root, require_provenance=True), 0)

    def test_provenance_rejects_path_traversal(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            Image.new("RGB", (32, 32), "green").save(root / "frog.png")
            manifest = {"images": [{
                "path": "../outside.png", "source": "source",
                "license": "license", "license_url": "https://example.com/license"
            }]}
            (root / "dataset-manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )
            output = io.StringIO()
            with redirect_stdout(output):
                code = inspect_dataset(root, require_provenance=True)
            self.assertEqual(code, 1)
            self.assertIn("unsafe image path", output.getvalue())

    def test_empty_dataset_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(SystemExit):
                inspect_dataset(directory)


if __name__ == "__main__":
    unittest.main()
