"""Tests for FroggyImage training preview generation."""
import tempfile
import unittest
from pathlib import Path

import torch
from PIL import Image
from torch import nn

from train import save_sample_grid


class ZeroNoiseModel(nn.Module):
    def forward(self, image, timestep, tokens):
        return torch.zeros_like(image)


class SampleGridTests(unittest.TestCase):
    def test_preview_grid_is_saved_and_training_mode_restored(self):
        model = ZeroNoiseModel()
        model.train()
        alpha_bars = torch.linspace(0.99, 0.8, 10)
        prompts = ["frog", "apple", "house", "bird"]
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "preview.png"
            result = save_sample_grid(
                model, alpha_bars, 10, "cpu", output, prompts, seed=7,
                sample_steps=5
            )
            self.assertEqual(result, output)
            self.assertTrue(output.is_file())
            with Image.open(output) as image:
                self.assertEqual(image.size, (128, 128))
            self.assertTrue(model.training)


if __name__ == "__main__":
    unittest.main()
