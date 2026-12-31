"""Verify ONNX export supports the browser's paired CFG batch and matches PyTorch."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch

from export_onnx import BrowserModel
from froggy_image import FroggyImage, encode_prompt


class OnnxExportTests(unittest.TestCase):
    def test_dynamic_batch_two_matches_pytorch(self):
        torch.manual_seed(7)
        model = FroggyImage(base=8).eval()
        images = torch.randn(2, 3, 64, 64)
        timesteps = torch.tensor([17, 17], dtype=torch.int64)
        tokens = torch.stack([encode_prompt(""), encode_prompt("a green frog")])

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.onnx"
            torch.onnx.export(
                BrowserModel(model),
                (images[:1], timesteps[:1], tokens[:1]),
                str(path),
                input_names=["image", "timestep", "tokens"],
                output_names=["predicted_noise"],
                dynamic_axes={
                    "image": {0: "batch"},
                    "timestep": {0: "batch"},
                    "tokens": {0: "batch"},
                    "predicted_noise": {0: "batch"},
                },
                opset_version=17,
                dynamo=False,
            )
            graph = onnx.load(str(path))
            onnx.checker.check_model(graph)
            session = ort.InferenceSession(
                str(path), providers=["CPUExecutionProvider"]
            )
            with torch.no_grad():
                expected = model(images, timesteps, tokens).numpy()
            actual = session.run(
                ["predicted_noise"],
                {
                    "image": images.numpy(),
                    "timestep": timesteps.numpy(),
                    "tokens": tokens.numpy(),
                },
            )[0]

        self.assertEqual(actual.shape, (2, 3, 64, 64))
        np.testing.assert_allclose(actual, expected, rtol=1e-4, atol=1e-5)


if __name__ == "__main__":
    unittest.main()
