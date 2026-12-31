"""Tests for FroggyImage prompt-gallery diagnostic metrics."""
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from evaluate import load_prompts, summarize_image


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

    def test_load_prompts_supports_structured_json_file(self):
        with tempfile.TemporaryDirectory() as directory:
            prompt_file = Path(directory) / "prompts.json"
            prompt_file.write_text(json.dumps({
                "prompts": [
                    {"category": "animal", "text": "a green frog"},
                    "a blue bird",
                    {"category": "empty", "text": "   "},
                ]
            }), encoding="utf-8")
            self.assertEqual(load_prompts(["ignored"], prompt_file), ["a green frog", "a blue bird"])
        self.assertEqual(load_prompts(["one", "two"], None), ["one", "two"])

    def test_evaluate_checkpoint_cfg_sweep_reports_diagnostics(self):
        import torch
        from evaluate import evaluate_checkpoint
        from froggy_image import FroggyImage

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ckpt = root / "tiny.pt"
            out = root / "grid.png"
            model = FroggyImage(base=8)
            torch.save({
                "model": model.state_dict(),
                "ema_model": model.state_dict(),
                "base": 8,
                "timesteps": 10,
                "step": 1,
                "best_val_loss": 1.25,
            }, ckpt)
            grid_path, report_path, report = evaluate_checkpoint(
                ckpt, out, ["a green frog", "a red apple"], [0.0, 1.5],
                steps=2, seed=7, use_ema=True, device="cpu",
            )
            self.assertTrue(grid_path.is_file())
            self.assertTrue(report_path.is_file())
            self.assertEqual(report["guidance_scale"], [0.0, 1.5])
            self.assertEqual(len(report["scales"]), 2)
            self.assertEqual(report["scales"][0]["mean_l2_from_unconditional"], 0.0)
            self.assertIn("mean_l2_from_unconditional", report["scales"][1])
            self.assertIn("mean_inter_prompt_l2", report["scales"][1])
            self.assertIn("clipped_fraction", report["scales"][1]["prompts"][0])
            self.assertIn("do not measure prompt alignment", report["quality_note"])


if __name__ == "__main__":
    unittest.main()
