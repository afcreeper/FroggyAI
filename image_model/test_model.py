"""Fast smoke tests for FroggyImage's prompt encoder and network shape."""
import unittest

import torch

from froggy_image import FroggyImage, encode_prompt


class FroggyImageSmokeTests(unittest.TestCase):
    def test_prompt_encoding_is_fixed_length_utf8(self):
        tokens = encode_prompt("frog 🐸", max_length=16)
        self.assertEqual(tuple(tokens.shape), (16,))
        self.assertTrue(torch.all(tokens[len("frog 🐸".encode("utf-8")):] == 256))

    def test_model_predicts_noise_with_input_shape(self):
        model = FroggyImage(base=8)
        image = torch.randn(1, 3, 64, 64)
        timestep = torch.tensor([12], dtype=torch.long)
        tokens = encode_prompt("a frog").unsqueeze(0)
        with torch.no_grad():
            prediction = model(image, timestep, tokens)
        self.assertEqual(tuple(prediction.shape), (1, 3, 64, 64))


if __name__ == "__main__":
    unittest.main()
