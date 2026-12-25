"""Unit tests for the experimental FCT 1.4-V3Exp module (MLA + YaRN + MoE)."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from model import (  # noqa: E402
    DeepSeekMoE,
    DeepSeekMoEGate,
    FCTV3Exp,
    FCTV3ExpConfig,
    MultiHeadLatentAttention,
    precompute_freqs_cis,
)


def small_config(**overrides) -> FCTV3ExpConfig:
    defaults = dict(
        vocab_size=64,
        dim=32,
        inter_dim=64,
        moe_inter_dim=32,
        n_layers=2,
        n_dense_layers=1,
        n_heads=4,
        q_lora_rank=16,
        kv_lora_rank=12,
        qk_nope_head_dim=6,
        qk_rope_head_dim=4,
        v_head_dim=8,
        n_routed_experts=4,
        n_shared_experts=1,
        n_activated_experts=2,
        n_expert_groups=2,
        n_limited_groups=1,
        score_func="sigmoid",
        max_seq_len=32,
        original_seq_len=32,
        dropout=0.0,
    )
    defaults.update(overrides)
    return FCTV3ExpConfig(**defaults)


class FCTV3ExpTests(unittest.TestCase):
    def test_yarn_rope_scales_only_when_extending_context(self):
        base = precompute_freqs_cis(dim=8, max_seq_len=16, original_seq_len=16, factor=4.0)
        ext = precompute_freqs_cis(dim=8, max_seq_len=32, original_seq_len=16, factor=4.0)
        self.assertEqual(tuple(base.shape), (16, 4))
        self.assertEqual(tuple(ext.shape), (32, 4))
        # Extended context should differ from unscaled base frequencies on low-frequency bands.
        self.assertFalse(torch.allclose(base, ext[:16]))

    def test_mla_absorbed_cache_matches_full_sequence_attention(self):
        torch.manual_seed(0)
        cfg = small_config(max_seq_len=24, original_seq_len=16)
        mla = MultiHeadLatentAttention(cfg).eval()
        freqs = precompute_freqs_cis(
            cfg.qk_rope_head_dim, cfg.max_seq_len, cfg.original_seq_len, cfg.rope_theta, cfg.rope_factor
        )
        x = torch.randn(2, 9, cfg.dim)
        mask = torch.triu(torch.full((9, 9), float("-inf")), diagonal=1).view(1, 9, 1, 9)
        with torch.no_grad():
            full_out, _ = mla(x, freqs[:9], mask=mask, cache=None)
            # Prefill first 5 tokens, then decode 4 tokens incrementally via latent KV cache.
            prefill_mask = torch.triu(torch.full((5, 5), float("-inf")), diagonal=1).view(1, 5, 1, 5)
            out_p, cache = mla(x[:, :5], freqs[:5], mask=prefill_mask, cache={})
            pieces = [out_p]
            for pos in range(5, 9):
                step_out, cache = mla(x[:, pos:pos + 1], freqs[pos:pos + 1], mask=None, cache=cache)
                pieces.append(step_out)
            cached_out = torch.cat(pieces, dim=1)
        self.assertEqual(tuple(cache["kv"].shape), (2, 9, cfg.kv_lora_rank))
        self.assertEqual(tuple(cache["pe"].shape), (2, 9, cfg.qk_rope_head_dim))
        torch.testing.assert_close(cached_out, full_out, atol=1e-5, rtol=1e-5)

    def test_moe_gate_sigmoid_softmax_and_bias_balancing(self):
        torch.manual_seed(1)
        for score_func in ("sigmoid", "softmax"):
            cfg = small_config(score_func=score_func, use_bias_balancing=True)
            gate = DeepSeekMoEGate(cfg)
            weights, indices = gate(torch.randn(10, cfg.dim))
            self.assertEqual(tuple(weights.shape), (10, cfg.n_activated_experts))
            self.assertEqual(tuple(indices.shape), (10, cfg.n_activated_experts))
            if score_func == "sigmoid":
                torch.testing.assert_close(weights.sum(dim=-1), torch.ones(10), atol=1e-5, rtol=1e-5)

        cfg = small_config(use_bias_balancing=True)
        gate = DeepSeekMoEGate(cfg)
        before = gate.bias.clone()
        counts = torch.tensor([10, 0, 10, 0])
        gate.update_load_balance_bias(counts, step_size=0.05)
        self.assertLess(float(gate.bias[0]), float(before[0]))
        self.assertGreater(float(gate.bias[1]), float(before[1]))

    def test_moe_backprop_updates_gate_routed_and_shared_experts(self):
        torch.manual_seed(2)
        cfg = small_config()
        moe = DeepSeekMoE(cfg)
        x = torch.randn(2, 6, cfg.dim, requires_grad=True)
        y = moe(x)
        self.assertEqual(tuple(y.shape), (2, 6, cfg.dim))
        y.pow(2).mean().backward()
        self.assertIsNotNone(x.grad)
        self.assertIsNotNone(moe.gate.weight.grad)
        self.assertIsNotNone(moe.shared_experts.w1.weight.grad)
        self.assertTrue(any(exp.w1.weight.grad is not None for exp in moe.experts))

    def test_model_forward_backward_training_and_ignore_index(self):
        torch.manual_seed(3)
        cfg = small_config()
        model = FCTV3Exp(cfg)
        ids = torch.randint(0, cfg.vocab_size, (2, 10))
        targets = ids.clone()
        targets[:, :4] = -100
        opt = torch.optim.AdamW(model.parameters(), lr=3e-3)

        logits, initial_loss = model(ids, targets)
        self.assertEqual(tuple(logits.shape), (2, 10, cfg.vocab_size))
        self.assertTrue(torch.isfinite(initial_loss))
        for _ in range(15):
            opt.zero_grad()
            _, loss = model(ids, targets)
            loss.backward()
            model.update_moe_biases(step_size=1e-3)
            opt.step()
        _, final_loss = model(ids, targets)
        self.assertLess(final_loss.detach().item(), initial_loss.detach().item())

    def test_cached_greedy_generation_matches_uncached_and_stops_on_eos(self):
        torch.manual_seed(4)
        cfg = small_config(max_seq_len=24)
        model = FCTV3Exp(cfg).eval()
        prompt = torch.randint(0, cfg.vocab_size, (1, 5))
        uncached = model.generate(prompt, max_new_tokens=8, temperature=0.0, use_cache=False)
        cached = model.generate(prompt, max_new_tokens=8, temperature=0.0, use_cache=True)
        self.assertTrue(torch.equal(uncached, cached))

        # Force EOS stopping when eos_token_id equals the first generated token.
        first_new = int(cached[0, 5].item())
        stopped = model.generate(prompt, max_new_tokens=8, temperature=0.0, eos_token_id=first_new, use_cache=True)
        self.assertEqual(stopped.size(1), 6)

    def test_checkpoint_weights_only_roundtrip(self):
        torch.manual_seed(5)
        cfg = small_config()
        model = FCTV3Exp(cfg).eval()
        sample = torch.randint(0, cfg.vocab_size, (1, 6))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "v3exp.pt"
            torch.save({
                "architecture": FCTV3Exp.architecture,
                "config": cfg.to_dict(),
                "model_state": model.state_dict(),
            }, path)
            loaded = torch.load(path, map_location="cpu", weights_only=True)
            rebuilt = FCTV3Exp(FCTV3ExpConfig(**loaded["config"])).eval()
            rebuilt.load_state_dict(loaded["model_state"], strict=True)
        with torch.no_grad():
            a, _ = model(sample)
            b, _ = rebuilt(sample)
        torch.testing.assert_close(a, b)


if __name__ == "__main__":
    unittest.main()
