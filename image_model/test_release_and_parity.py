"""Tests for FroggyImage EMA, cosine LR, split loading, ONNX export, and release packaging."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from export_onnx import export_checkpoint
from froggy_image import FroggyImage
from make_synthetic_dataset import generate_synthetic_dataset
from package_release import package_release
from prepare_dataset import load_manifest_entries, prepare_dataset
from train import build_alpha_bars, compute_learning_rate, update_ema

ROOT = Path(__file__).resolve().parent


class ReleaseAndParityTests(unittest.TestCase):
    def test_alpha_bar_parity_with_linear_beta_formula(self):
        actual = build_alpha_bars(10).numpy()
        betas = np.linspace(1e-4, 0.02, 10, dtype=np.float64)
        expected = np.cumprod(1.0 - betas).astype(np.float32)
        np.testing.assert_allclose(actual, expected, rtol=1e-6, atol=1e-7)

    def test_warmup_cosine_lr_and_ema_update(self):
        self.assertAlmostEqual(compute_learning_rate(1, 1e-3, 1e-5, 100, 10), 1e-4)
        self.assertAlmostEqual(compute_learning_rate(10, 1e-3, 1e-5, 100, 10), 1e-3)
        self.assertAlmostEqual(compute_learning_rate(100, 1e-3, 1e-5, 100, 10), 1e-5)

        model = FroggyImage(base=8)
        ema = FroggyImage(base=8)
        with torch.no_grad():
            for p in ema.parameters():
                p.zero_()
            for p in model.parameters():
                p.fill_(1.0)
        update_ema(ema, model, decay=0.5)
        self.assertTrue(torch.allclose(next(ema.parameters()), torch.full_like(next(ema.parameters()), 0.5)))

    def test_train_resume_export_and_package_with_weights_only_checkpoints(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw_dir = root / "raw"
            prep_dir = root / "prepared"
            ckpt = root / "ckpt.pt"
            best = root / "ckpt-best.pt"
            metrics = root / "metrics.jsonl"
            release = root / "release"

            manifest, _ = generate_synthetic_dataset(raw_dir, size=64, limit=8)
            splits, _, _ = prepare_dataset(
                load_manifest_entries(manifest), prep_dir,
                output_size=64, validation_split=0.25, seed=7, require_license=True,
            )
            common = [
                sys.executable, str(ROOT / "train.py"),
                "--data", str(prep_dir / "images"),
                "--split-file", str(splits),
                "--base", "8", "--batch-size", "2", "--timesteps", "20", "--device", "cpu",
                "--checkpoint", str(ckpt), "--best-checkpoint", str(best),
                "--metrics-file", str(metrics),
                "--eval-every", "2", "--sample-every", "0", "--save-every", "2",
                "--log-every", "1", "--warmup-steps", "2", "--ema-decay", "0.9", "--seed", "11",
            ]
            subprocess.run(common + ["--steps", "2"], check=True)
            subprocess.run(common + ["--steps", "4", "--resume"], check=True)

            saved = torch.load(ckpt, map_location="cpu", weights_only=True)
            self.assertEqual(saved["step"], 4)
            self.assertEqual(saved["base"], 8)
            self.assertIn("ema_model", saved)
            self.assertIsNotNone(saved["best_val_loss"])

            bundle = package_release(
                best, release, opset=17, use_ema=True,
                license_info="CC0-1.0", dataset_summary="Synthetic sanity dataset (8 images)",
            )
            self.assertTrue(bundle["onnx"].is_file())
            self.assertTrue(bundle["checksums"].is_file())
            self.assertIn("EXPERIMENTAL / UNDER-TRAINED", bundle["card"].read_text(encoding="utf-8"))
            self.assertEqual(bundle["metadata_json"]["base_channels"], 8)
            self.assertTrue(bundle["metadata_json"]["used_ema"])

            raw_onnx, _, raw_meta = export_checkpoint(best, root / "raw.onnx", use_ema=False)
            self.assertTrue(raw_onnx.is_file())
            self.assertFalse(raw_meta["used_ema"])


if __name__ == "__main__":
    unittest.main()
