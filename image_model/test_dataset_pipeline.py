"""Tests for CC0 synthetic dataset generation and leak-free dataset preparation."""
import json
import tempfile
import unittest
from pathlib import Path

from make_synthetic_dataset import generate_synthetic_dataset
from prepare_dataset import load_manifest_entries, prepare_dataset
from validate_data import inspect_dataset


class DatasetPipelineTests(unittest.TestCase):
    def test_synthetic_dataset_validates_and_prepares_disjoint_splits(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw_dir = root / "raw"
            prepared_dir = root / "prepared"

            manifest_path, count = generate_synthetic_dataset(raw_dir, size=64, limit=12)
            self.assertEqual(count, 12)
            self.assertEqual(inspect_dataset(raw_dir), 0)

            entries = load_manifest_entries(manifest_path)
            # Inject an exact duplicate and an unlicensed entry to verify filtering.
            duplicate = dict(entries[0])
            unlicensed = {**entries[0], "license": ""}
            entries.extend([duplicate, unlicensed])

            splits_path, manifest_out, summary = prepare_dataset(
                entries,
                prepared_dir,
                output_size=64,
                validation_split=0.25,
                seed=123,
                require_license=True,
                require_caption=True,
            )
            self.assertEqual(summary["kept"], 12)
            self.assertEqual(summary["skipped"], 2)
            self.assertEqual(summary["licenses"], {"CC0-1.0": 12})
            self.assertEqual(summary["train_count"], 9)
            self.assertEqual(summary["val_count"], 3)

            splits = json.loads(splits_path.read_text(encoding="utf-8"))
            self.assertFalse(set(splits["train"]) & set(splits["val"]))
            self.assertTrue(manifest_out.is_file())


if __name__ == "__main__":
    unittest.main()
