"""Tests for CC0 dataset fetching, preparation, provenance schema, and leak-free splits."""
import json
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from fetch_cc0_dataset import build_met_caption, fetch_met_dataset, is_allowed_met_object, truncate_utf8_bytes
from make_synthetic_dataset import generate_synthetic_dataset
from prepare_dataset import load_manifest_entries, prepare_dataset
from validate_data import inspect_dataset


class DatasetPipelineTests(unittest.TestCase):
    def test_synthetic_dataset_prepares_and_passes_strict_provenance_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw_dir = root / "raw"
            prepared_dir = root / "prepared"

            manifest_path, count = generate_synthetic_dataset(raw_dir, size=64, limit=12)
            self.assertEqual(count, 12)
            self.assertEqual(inspect_dataset(raw_dir), 0)

            entries = load_manifest_entries(manifest_path)
            # Inject duplicate, unlicensed, and missing-license-url records to verify filtering.
            duplicate = dict(entries[0])
            unlicensed = {**entries[0], "license": ""}
            missing_url = {**entries[0], "license_url": ""}
            entries.extend([duplicate, unlicensed, missing_url])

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
            self.assertEqual(summary["skipped"], 3)
            self.assertEqual(summary["licenses"], {"CC0-1.0": 12})
            self.assertEqual(summary["train_count"], 9)
            self.assertEqual(summary["val_count"], 3)
            self.assertEqual(manifest_out.name, "dataset-manifest.json")

            splits = json.loads(splits_path.read_text(encoding="utf-8"))
            self.assertFalse(set(splits["train"]) & set(splits["val"]))

            # Prepared output MUST pass validate_data.py --require-provenance strictly.
            self.assertEqual(inspect_dataset(prepared_dir, require_provenance=True), 0)

    def test_met_license_gate_and_caption_truncation(self):
        valid = {
            "isPublicDomain": True,
            "primaryImageSmall": "https://images.metmuseum.org/CRDImages/example.jpg",
            "objectURL": "https://www.metmuseum.org/art/collection/search/123",
            "title": "A Very Nice Green Frog",
            "objectName": "Sculpture",
            "medium": "Glazed ceramic",
        }
        self.assertTrue(is_allowed_met_object(valid))
        self.assertFalse(is_allowed_met_object({**valid, "isPublicDomain": False}))
        self.assertFalse(is_allowed_met_object({**valid, "isPublicDomain": "true"}))
        self.assertFalse(is_allowed_met_object({**valid, "primaryImageSmall": ""}))
        self.assertFalse(is_allowed_met_object({**valid, "objectURL": "http://insecure.example/1"}))

        caption = build_met_caption(valid)
        self.assertIn("Green Frog", caption)
        self.assertLessEqual(len(caption.encode("utf-8")), 128)

        long_text = "🐸" * 40  # 160 UTF-8 bytes
        trimmed = truncate_utf8_bytes(long_text, max_bytes=128)
        self.assertLessEqual(len(trimmed.encode("utf-8")), 128)

    def test_met_fetcher_resumes_existing_manifest_without_overwriting_records(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            existing_image = root / "met_123.jpg"
            existing_image.write_bytes(b"existing-image-bytes")
            manifest = root / "manifest.jsonl"
            existing_record = {
                "image": existing_image.name,
                "caption": "A green frog",
                "license": "CC0-1.0",
                "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
                "source": "https://www.metmuseum.org/art/collection/search/123",
                "query": "frog",
                "object_id": 123,
            }
            manifest.write_text(json.dumps(existing_record) + "\n", encoding="utf-8")

            with patch("fetch_cc0_dataset.fetch_json") as fetch_json:
                fetch_json.return_value = {"objectIDs": [123]}
                result_path, records, skipped = fetch_met_dataset(
                    root, queries=["frog"], per_query=1, delay=0
                )

            self.assertEqual(result_path, manifest)
            self.assertEqual(records, [existing_record])
            self.assertEqual(skipped, 0)
            fetch_json.assert_called_once()  # Search runs; the existing object is not refetched.
            self.assertEqual(
                json.loads(manifest.read_text(encoding="utf-8").strip()),
                existing_record,
            )

    def test_met_fetcher_rejects_corrupt_existing_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "manifest.jsonl").write_text("{not-json}\\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Invalid existing manifest JSON"):
                fetch_met_dataset(root, queries=["frog"], per_query=1, delay=0)

    def test_met_title_relevance_filter_rejects_off_topic_hits(self):
        from fetch_cc0_dataset import matches_query_metadata
        self.assertTrue(matches_query_metadata({"title": "Bronze frog", "objectName": "Statuette"}, "frog"))
        self.assertTrue(matches_query_metadata({"title": "Two frogs", "objectName": "Print"}, "frog"))
        self.assertTrue(matches_query_metadata({"title": "Landscape with River", "objectName": "Painting"}, "landscape"))
        self.assertFalse(matches_query_metadata({"title": "Pair of candlesticks", "objectName": "Candlestick"}, "bird"))
        self.assertFalse(matches_query_metadata({"title": "Evening coat", "objectName": "Coat"}, "house"))
        self.assertFalse(matches_query_metadata({"title": "Cathedral Interior", "objectName": "Drawing"}, "cat"))
        self.assertFalse(matches_query_metadata({"title": "Education of the Virgin", "objectName": "Painting"}, "cat"))

    def test_dataset_auditor_reports_stats_and_detects_near_duplicates(self):
        from PIL import Image
        from audit_dataset import audit_dataset
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw_dir = root / "raw"
            prep_dir = root / "prepared"
            manifest_path, _ = generate_synthetic_dataset(raw_dir, size=64, limit=8)
            prepare_dataset(
                load_manifest_entries(manifest_path), prep_dir,
                output_size=64, validation_split=0.25, seed=42, require_license=True,
            )
            # Add a slightly altered copy of one image to confirm dHash near-duplicate detection.
            sample = sorted((prep_dir / "images").glob("*.png"))[0]
            near = prep_dir / "images" / "999999_near.png"
            with Image.open(sample) as img:
                pixels = img.copy()
                pixels.putpixel((0, 0), (1, 1, 1))
                pixels.save(near)
            near.with_suffix(".txt").write_text("near duplicate test", encoding="utf-8")

            report = audit_dataset(prep_dir)
            self.assertEqual(report["total_images"], 9)
            self.assertEqual(report["corrupted"], [])
            self.assertGreaterEqual(report["near_duplicate_count"], 1)
            self.assertTrue(report["split_leakage"]["checked"])
            self.assertEqual(report["split_leakage"]["exact_overlap"], [])
            self.assertEqual(report["provenance"]["licenses"], {"CC0-1.0": 8})

    def test_prepare_dataset_groups_near_duplicates_without_split_leakage(self):
        from PIL import Image
        from audit_dataset import audit_dataset
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw_dir = root / "raw"
            manifest_path, _ = generate_synthetic_dataset(raw_dir, size=64, limit=8)
            entries = load_manifest_entries(manifest_path)

            # Create two distinct-SHA256 near-duplicate copies of the first image.
            base_img = Path(entries[0]["image"])
            for idx in range(2):
                dup_path = raw_dir / f"near_copy_{idx}.png"
                with Image.open(base_img) as img:
                    tweaked = img.copy()
                    tweaked.putpixel((idx, idx), (10 + idx, 20, 30))
                    tweaked.save(dup_path)
                entries.append({
                    **entries[0],
                    "image": dup_path,
                    "source": f"https://example.org/near-copy-{idx}",
                })

            for seed in (1, 7, 42, 99):
                prep_dir = root / f"prepared_{seed}"
                splits_path, _, summary = prepare_dataset(
                    entries, prep_dir, output_size=64, validation_split=0.25,
                    seed=seed, require_license=True, near_duplicate_hamming=4,
                )
                self.assertGreaterEqual(summary["near_duplicate_groups_multi"], 1)
                self.assertTrue(splits_path.is_file())
                report = audit_dataset(prep_dir)
                self.assertEqual(report["split_leakage"]["exact_overlap"], [])
                self.assertEqual(report["split_leakage"]["near_duplicate_overlap"], [])


if __name__ == "__main__":
    unittest.main()
