"""Smoke and regression tests for the isolated FCT 1.4 architecture."""
import unittest
from unittest.mock import patch

import torch
from model import FCT14, GroupedQueryAttention


class FCT14Tests(unittest.TestCase):
    def make_model(self):
        return FCT14(vocab_size=64, block_size=16, dim=32, num_layers=2,
                     num_heads=4, num_kv_heads=2, hidden_dim=64, dropout=0.0)

    def test_forward_and_backward(self):
        model = self.make_model()
        ids = torch.randint(0, 64, (2, 12))
        logits, loss = model(ids, ids)
        self.assertEqual(tuple(logits.shape), (2, 12, 64))
        self.assertIsNotNone(loss)
        loss.backward()
        self.assertIsNotNone(model.token_embedding.weight.grad)

    def test_gqa_output_shape(self):
        layer = GroupedQueryAttention(
            dim=32, num_heads=4, num_kv_heads=2, dropout=0.0, max_seq_len=12
        )
        output = layer(torch.randn(2, 7, 32))
        self.assertEqual(tuple(output.shape), (2, 7, 32))

    def test_rope_cache_is_non_persistent(self):
        model = self.make_model()
        keys = model.state_dict().keys()
        self.assertFalse(any("rope_cos" in key or "rope_sin" in key for key in keys))
        self.assertEqual(tuple(model.layers[0].attn.rope_cos.shape), (1, 1, 16, 8))

    def test_rejects_sequence_beyond_rope_cache(self):
        layer = GroupedQueryAttention(
            dim=32, num_heads=4, num_kv_heads=2, dropout=0.0, max_seq_len=4
        )
        with self.assertRaises(ValueError):
            layer(torch.randn(1, 5, 32))

    def test_generate_stops_at_eos_and_restores_training_mode(self):
        model = self.make_model()
        model.train()
        logits = torch.zeros(1, 1, 64)
        logits[..., 7] = 100.0
        with patch.object(model, "forward", return_value=(logits, None)):
            result = model.generate(
                torch.tensor([[1]], dtype=torch.long),
                max_new_tokens=8, top_k=1, eos_token_id=7,
            )
        self.assertEqual(result.tolist(), [[1, 7]])
        self.assertTrue(model.training)

    def test_rejects_invalid_eos_token(self):
        model = self.make_model()
        with self.assertRaises(ValueError):
            model.generate(torch.tensor([[1]]), eos_token_id=64)

    def test_rejects_invalid_gqa(self):
        with self.assertRaises(ValueError):
            GroupedQueryAttention(dim=30, num_heads=4, num_kv_heads=2, dropout=0.0)


if __name__ == "__main__":
    unittest.main()
