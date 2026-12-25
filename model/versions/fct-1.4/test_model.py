"""Smoke and regression tests for the isolated FCT 1.4 architecture."""
import unittest
from unittest.mock import patch

import torch
from model import FCT14, GroupedQueryAttention


class FCT14Tests(unittest.TestCase):
    def make_model(self, block_size=16):
        return FCT14(vocab_size=64, block_size=block_size, dim=32, num_layers=2,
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

    def test_cached_forward_matches_full_forward(self):
        torch.manual_seed(1234)
        model = self.make_model()
        model.eval()
        ids = torch.randint(0, 64, (2, 9))

        full_logits, _ = model(ids)
        _, _, prefix_cache = model(ids[:, :-1], use_cache=True)
        cached_logits, _, complete_cache = model(
            ids[:, -1:], past_key_values=prefix_cache, use_cache=True
        )

        torch.testing.assert_close(
            cached_logits[:, -1, :], full_logits[:, -1, :], rtol=1e-5, atol=1e-5
        )
        self.assertEqual(prefix_cache[0][0].size(-2), 8)
        self.assertEqual(complete_cache[0][0].size(-2), 9)

    def test_cached_forward_rejects_multiple_new_tokens(self):
        model = self.make_model()
        model.eval()
        _, _, cache = model(torch.tensor([[1, 2, 3]]), use_cache=True)
        with self.assertRaises(ValueError):
            model(torch.tensor([[4, 5]]), past_key_values=cache, use_cache=True)

    def test_rejects_invalid_gqa(self):
        with self.assertRaises(ValueError):
            GroupedQueryAttention(dim=30, num_heads=4, num_kv_heads=2, dropout=0.0)

    @staticmethod
    def fake_cached_forward(model, calls, chosen_token=3):
        def forward(input_ids, targets=None, past_key_values=None, use_cache=False):
            batch, seq_len = input_ids.shape
            past_len = 0 if past_key_values is None else past_key_values[0][0].size(-2)
            calls.append((seq_len, past_len, use_cache))
            logits = torch.zeros(batch, seq_len, 64, device=input_ids.device)
            logits[..., chosen_token] = 100.0
            if not use_cache:
                return logits, None
            total_len = past_len + seq_len
            cache_entry = (
                torch.zeros(batch, 2, total_len, 8, device=input_ids.device),
                torch.zeros(batch, 2, total_len, 8, device=input_ids.device),
            )
            return logits, None, tuple(cache_entry for _ in model.layers)
        return forward

    def test_generate_stops_at_eos_and_restores_training_mode(self):
        model = self.make_model()
        model.train()
        calls = []
        fake_forward = self.fake_cached_forward(model, calls, chosen_token=7)
        with patch.object(model, "forward", side_effect=fake_forward):
            result = model.generate(
                torch.tensor([[1]], dtype=torch.long),
                max_new_tokens=8, top_k=1, eos_token_id=7,
            )
        self.assertEqual(result.tolist(), [[1, 7]])
        self.assertEqual(len(calls), 1)
        self.assertTrue(model.training)

    def test_generate_uses_incremental_cache_and_rebuilds_at_window_limit(self):
        model = self.make_model(block_size=16)
        calls = []
        fake_forward = self.fake_cached_forward(model, calls, chosen_token=3)
        with patch.object(model, "forward", side_effect=fake_forward):
            result = model.generate(
                torch.ones((1, 15), dtype=torch.long),
                max_new_tokens=3, top_k=1,
            )

        self.assertEqual(tuple(result.shape), (1, 18))
        # Initial prompt prefill, one-token cache append, then sliding-window re-prefill.
        self.assertEqual([call[0] for call in calls], [15, 1, 16])
        self.assertEqual([call[1] for call in calls], [0, 15, 0])

    def test_generate_matches_full_recompute_across_window_rollover(self):
        torch.manual_seed(77)
        model = self.make_model(block_size=16)
        model.eval()
        prompt = torch.randint(0, 64, (1, 15))

        # Reference the original full-context recomputation semantics.
        expected = prompt.clone()
        with torch.no_grad():
            for _ in range(5):
                context = expected[:, -model.config["block_size"]:]
                logits, _ = model(context)
                next_id = logits[:, -1, :].argmax(dim=-1, keepdim=True)
                expected = torch.cat((expected, next_id), dim=1)

        # top_k=1 makes the sampling path deterministic (equivalent to argmax).
        actual = model.generate(prompt.clone(), max_new_tokens=5, top_k=1)
        self.assertTrue(torch.equal(actual, expected))

    def test_generate_restores_mode_after_forward_error(self):
        model = self.make_model()
        model.train()
        with patch.object(model, "forward", side_effect=RuntimeError("synthetic failure")):
            with self.assertRaisesRegex(RuntimeError, "synthetic failure"):
                model.generate(torch.tensor([[1]]), max_new_tokens=1)
        self.assertTrue(model.training)


if __name__ == "__main__":
    unittest.main()
