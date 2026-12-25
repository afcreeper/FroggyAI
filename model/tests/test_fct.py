"""Regression tests for the FCT 1.0 model engine.

Run from the repository root:
    PYTHONPATH=model python -m unittest discover -s model/tests -v
"""
import tempfile
import unittest
from pathlib import Path

import torch

from froggy_model import FCT, FCT_VERSION, LegacyFCT, model_from_checkpoint, FCT_ARCHITECTURE, LEGACY_ARCHITECTURE


class FCTReleaseTests(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(7)
        self.model = FCT(
            vocab_size=256,
            block_size=32,
            n_embd=16,
            n_head=2,
            n_layer=1,
            dropout=0.0,
        )
        self.model.eval()

    def test_release_version(self):
        self.assertEqual(FCT_VERSION, "1.2.0")

    def test_forward_shape_and_finite_loss(self):
        tokens = torch.randint(0, 256, (2, 8))
        targets = torch.randint(0, 256, (2, 8))
        logits, loss = self.model(tokens, targets)
        self.assertEqual(tuple(logits.shape), (2, 8, 256))
        self.assertIsNotNone(loss)
        self.assertTrue(torch.isfinite(loss).item())

    def test_causal_attention_does_not_leak_future_tokens(self):
        first = torch.randint(0, 256, (1, 10))
        changed = first.clone()
        changed[:, 5:] = (changed[:, 5:] + 37) % 256
        with torch.inference_mode():
            first_logits, _ = self.model(first)
            changed_logits, _ = self.model(changed)
        self.assertTrue(torch.allclose(first_logits[:, :5], changed_logits[:, :5], atol=1e-6))

    def test_backward_produces_gradients(self):
        tokens = torch.randint(0, 256, (2, 8))
        targets = torch.randint(0, 256, (2, 8))
        _, loss = self.model(tokens, targets)
        loss.backward()
        self.assertTrue(any(p.grad is not None for p in self.model.parameters()))

    def test_generation_returns_valid_byte_ids(self):
        prompt = torch.tensor([[72, 105]], dtype=torch.long)
        result = self.model.generate(prompt, max_new_tokens=4, top_k=10)
        self.assertEqual(tuple(result.shape), (1, 6))
        self.assertTrue(torch.all((result >= 0) & (result <= 255)).item())

    def test_state_dict_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weights.pt"
            torch.save(self.model.state_dict(), path)
            restored = FCT(
                vocab_size=256,
                block_size=32,
                n_embd=16,
                n_head=2,
                n_layer=1,
                dropout=0.0,
            )
            restored.load_state_dict(torch.load(path, weights_only=True))
            for name, tensor in self.model.state_dict().items():
                self.assertTrue(torch.equal(tensor, restored.state_dict()[name]))

    def test_v2_is_decoder_only_and_supports_longer_context(self):
        self.assertEqual(FCT_ARCHITECTURE, "decoder-only-causal-transformer-v2")
        self.assertEqual(self.model.block_size, 32)
        long_tokens = torch.randint(0, 256, (1, 24))
        with torch.inference_mode():
            logits, _ = self.model(long_tokens)
        self.assertEqual(tuple(logits.shape), (1, 24, 256))

    def test_legacy_checkpoint_factory(self):
        legacy = LegacyFCT(block_size=16, n_embd=16, n_head=2, n_layer=1, dropout=0.0)
        checkpoint = {
            "architecture": LEGACY_ARCHITECTURE,
            "model_config": {
                "vocab_size": 256, "block_size": 16, "n_embd": 16,
                "n_head": 2, "n_layer": 1, "dropout": 0.0,
            },
        }
        restored = model_from_checkpoint(checkpoint)
        self.assertIsInstance(restored, LegacyFCT)
        restored.load_state_dict(legacy.state_dict())

    def test_invalid_shapes_are_rejected(self):
        with self.assertRaises(ValueError):
            self.model(torch.ones(4, dtype=torch.long))
        with self.assertRaises(ValueError):
            self.model(torch.empty((1, 0), dtype=torch.long))


if __name__ == "__main__":
    unittest.main()
