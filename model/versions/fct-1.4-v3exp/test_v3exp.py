"""Unit and end-to-end tests for FCT 1.4-V3Exp (MLA, YaRN, MoE, MTP, FP8 quant, CLIs)."""
from __future__ import annotations

import json
import math
import subprocess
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
    sample_next_token,
)
import quant  # noqa: E402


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
        mtp_depth=0,
        mtp_loss_weight=0.2,
        max_seq_len=32,
        original_seq_len=32,
        dropout=0.0,
    )
    defaults.update(overrides)
    return FCTV3ExpConfig(**defaults)


def sample_corpus(repeats: int = 12) -> str:
    paras = [
        "FroggyAI builds FCT with Multi-Head Latent Attention and rotary position embeddings.",
        "DeepSeekMoE mixes shared experts and routed experts with bias-based load balancing.",
        "Multi-token prediction adds sequential future-token training supervision.",
        "Validation and test splits stay strictly separated from tokenizer fitting.",
    ]
    return "\n\n".join(f"[d-{i}-{j}] {p}" for i in range(repeats) for j, p in enumerate(paras)) + "\n"


class FCTV3ExpModelTests(unittest.TestCase):
    def test_config_presets_load_and_validate(self):
        configs_dir = HERE / "configs"
        for name in ("fct_v3exp_tiny.json", "fct_v3exp_base.json", "fct_v3exp_longctx.json"):
            cfg = FCTV3ExpConfig.from_json(configs_dir / name)
            self.assertGreater(cfg.dim, 0)
            self.assertGreaterEqual(cfg.max_seq_len, cfg.original_seq_len)

    def test_yarn_rope_scales_only_when_extending_context(self):
        base = precompute_freqs_cis(dim=8, max_seq_len=16, original_seq_len=16, factor=4.0)
        ext = precompute_freqs_cis(dim=8, max_seq_len=32, original_seq_len=16, factor=4.0)
        self.assertEqual(tuple(base.shape), (16, 4))
        self.assertEqual(tuple(ext.shape), (32, 4))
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

    def test_moe_gate_sigmoid_softmax_bias_balancing_and_stats(self):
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
        model = FCTV3Exp(cfg)
        ids = torch.randint(0, cfg.vocab_size, (2, 8))
        model(ids)
        stats = model.moe_stats()
        self.assertEqual(len(stats), 1)
        self.assertEqual(stats[0]["total_experts"], 4)
        self.assertGreaterEqual(stats[0]["active_experts"], 1)

        gate = model.layers[1].ffn.gate
        before = gate.bias.clone()
        gate.update_load_balance_bias(torch.tensor([10, 0, 10, 0]), step_size=0.05)
        self.assertLess(float(gate.bias[0]), float(before[0]))
        self.assertGreater(float(gate.bias[1]), float(before[1]))

    def test_moe_backprop_updates_gate_routed_and_shared_experts(self):
        torch.manual_seed(2)
        cfg = small_config()
        moe = DeepSeekMoE(cfg)
        x = torch.randn(2, 6, cfg.dim, requires_grad=True)
        y = moe(x)
        y.pow(2).mean().backward()
        self.assertIsNotNone(x.grad)
        self.assertIsNotNone(moe.gate.weight.grad)
        self.assertIsNotNone(moe.shared_experts.w1.weight.grad)
        self.assertTrue(any(exp.w1.weight.grad is not None for exp in moe.experts))

    def test_sequential_mtp_adds_loss_backpropagates_and_drafts(self):
        torch.manual_seed(10)
        cfg = small_config(mtp_depth=2, mtp_loss_weight=0.25)
        model = FCTV3Exp(cfg)
        ids = torch.randint(0, cfg.vocab_size, (2, 10))
        targets = ids.clone()
        targets[:, :3] = -100
        _, loss = model(ids, targets)
        bd = model.last_loss_breakdown
        self.assertGreater(bd["mtp_loss"], 0.0)
        self.assertAlmostEqual(bd["total_loss"], bd["main_loss"] + 0.25 * bd["mtp_loss"], places=4)
        loss.backward()
        for mtp in model.mtp_modules:
            self.assertIsNotNone(mtp.eh_proj.weight.grad)

        drafts = model.mtp_draft(ids[:, :5], temperature=0.0)
        self.assertEqual(len(drafts), 3)  # main next token + 2 MTP depths
        for d in drafts:
            self.assertEqual(tuple(d.shape), (2,))

    def test_training_step_reduces_loss_and_respects_ignore_index(self):
        torch.manual_seed(3)
        cfg = small_config(mtp_depth=1, mtp_loss_weight=0.2)
        model = FCTV3Exp(cfg)
        ids = torch.randint(0, cfg.vocab_size, (2, 10))
        targets = ids.clone()
        targets[:, :4] = -100
        opt = torch.optim.AdamW(model.parameters(), lr=3e-3)

        _, initial_loss = model(ids, targets)
        for _ in range(15):
            opt.zero_grad()
            _, loss = model(ids, targets)
            loss.backward()
            model.update_moe_biases(step_size=1e-3)
            opt.step()
        _, final_loss = model(ids, targets)
        self.assertLess(final_loss.detach().item(), initial_loss.detach().item())

    def test_sampling_generate_parity_and_batched_prompt_masking(self):
        torch.manual_seed(4)
        cfg = small_config(max_seq_len=24)
        model = FCTV3Exp(cfg).eval()
        prompt = torch.randint(0, cfg.vocab_size, (1, 5))
        uncached = model.generate(prompt, max_new_tokens=8, temperature=0.0, use_cache=False)
        cached = model.generate(prompt, max_new_tokens=8, temperature=0.0, use_cache=True)
        self.assertTrue(torch.equal(uncached, cached))

        # Force EOS stopping on first new token.
        first_new = int(cached[0, 5].item())
        stopped = model.generate(prompt, max_new_tokens=8, temperature=0.0, eos_token_id=first_new, use_cache=True)
        self.assertEqual(stopped.size(1), 6)

        # Nucleus sampling + exponential-race sampler produces valid token IDs.
        sampled = sample_next_token(torch.randn(3, cfg.vocab_size), temperature=0.8, top_k=10, top_p=0.9)
        self.assertEqual(tuple(sampled.shape), (3,))
        self.assertTrue(((sampled >= 0) & (sampled < cfg.vocab_size)).all().item())

        # Batched variable-length greedy generation matches individual uncached runs.
        p1 = [1, 2, 3, 4]
        p2 = [5, 6, 7, 8, 9, 10, 11]
        b_out = model.generate_batch([p1, p2], max_new_tokens=5, temperature=0.0)
        s1 = model.generate(torch.tensor([p1]), max_new_tokens=5, temperature=0.0, use_cache=False)[0, len(p1):].tolist()
        s2 = model.generate(torch.tensor([p2]), max_new_tokens=5, temperature=0.0, use_cache=False)[0, len(p2):].tolist()
        self.assertEqual(b_out[0], s1)
        self.assertEqual(b_out[1], s2)

    def test_checkpoint_weights_only_roundtrip(self):
        torch.manual_seed(5)
        cfg = small_config(mtp_depth=1)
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


class FP8QuantReferenceTests(unittest.TestCase):
    def test_activation_and_weight_block_fp8_roundtrip_and_ue8m0(self):
        torch.manual_seed(9)
        x = torch.randn(3, 64)
        for fmt in (None, "ue8m0"):
            q, s = quant.act_quant_fp8(x, block_size=32, scale_fmt=fmt)
            self.assertEqual(q.dtype, torch.float8_e4m3fn)
            rebuilt = quant.act_dequant_fp8(q, s, block_size=32)
            self.assertEqual(rebuilt.shape, x.shape)
            report = quant.quantization_error_report(x, block_size=32, scale_fmt=fmt)
            self.assertLess(report["relative_l2_error"], 0.15)
            if fmt == "ue8m0":
                exps = torch.log2(s)
                torch.testing.assert_close(exps, exps.round(), atol=1e-5, rtol=1e-5)

        # Non-multiple 2D weight shape.
        w = torch.randn(45, 70)
        qw, sw = quant.weight_quant_fp8(w, block_size=32, scale_fmt="ue8m0")
        rw = quant.weight_dequant_fp8(qw, sw, block_size=32)
        self.assertEqual(rw.shape, w.shape)
        self.assertTrue(torch.isfinite(rw).all().item())
        err = quant.quantization_error_report(w, block_size=32)
        self.assertLess(err["relative_l2_error"], 0.15)


class V3ExpEndToEndCLITests(unittest.TestCase):
    def test_pretrain_finetune_and_generate_cli_pipeline(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus = root / "corpus.txt"
            corpus.write_text(sample_corpus(14), encoding="utf-8")
            out_dir = root / "pre"

            # 1. Pretrain (with tiny config preset + MTP + aux-loss-free MoE)
            res_pre = subprocess.run([
                sys.executable, str(HERE / "pretrain.py"),
                "--data", str(corpus),
                "--config", str(HERE / "configs" / "fct_v3exp_tiny.json"),
                "--out", str(out_dir),
                "--vocab-size", "320", "--block-size", "16",
                "--steps", "3", "--batch-size", "2", "--warmup-steps", "1",
                "--eval-interval", "2", "--eval-batches", "2",
                "--document-separator", "\\n\\n",
                "--device", "cpu", "--seed", "7",
            ], capture_output=True, text=True, check=True)
            self.assertIn("held-out test loss=", res_pre.stdout)
            ckpt = out_dir / "fct-1.4-v3exp-pretrain.pt"
            tok = out_dir / "tokenizer.json"
            summary = json.loads((out_dir / "training-summary.json").read_text(encoding="utf-8"))
            self.assertTrue(math.isfinite(summary["held_out_test_loss"]))
            self.assertEqual(summary["architecture"], FCTV3Exp.architecture)

            # 2. Fine-tune (chained from pretrained checkpoint, distinct conversations)
            chat_data = root / "chats.jsonl"
            rows = [
                {"conversation_id": f"c-{i // 2}", "messages": [
                    {"role": "user", "content": f"Q{i}?"},
                    {"role": "assistant", "content": f"A{i}."},
                ]}
                for i in range(20)
            ]
            chat_data.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            ft_ckpt = root / "ft" / "fct-1.4-v3exp-instruct.pt"
            res_ft = subprocess.run([
                sys.executable, str(HERE / "finetune.py"),
                "--data", str(chat_data),
                "--checkpoint", str(ckpt),
                "--tokenizer", str(tok),
                "--out", str(ft_ckpt),
                "--steps", "3", "--batch-size", "2", "--eval-interval", "2",
                "--device", "cpu", "--seed", "7",
            ], capture_output=True, text=True, check=True)
            self.assertIn("Best validation loss:", res_ft.stdout)
            ft_summary = json.loads(ft_ckpt.with_name("fct-1.4-v3exp-instruct-summary.json").read_text(encoding="utf-8"))
            self.assertEqual(ft_summary["data_split"], "grouped-90-5-5")

            # 3. Generate (single prompt + batched input file)
            res_gen = subprocess.run([
                sys.executable, str(HERE / "generate.py"),
                "--checkpoint", str(ft_ckpt),
                "--tokenizer", str(tok),
                "--prompt", "FroggyAI",
                "--max-new-tokens", "6", "--device", "cpu",
            ], capture_output=True, text=True, check=True)
            self.assertEqual(res_gen.returncode, 0)

            prompts_file = root / "prompts.txt"
            prompts_file.write_text("FroggyAI\nDeepSeekMoE\n", encoding="utf-8")
            res_batch = subprocess.run([
                sys.executable, str(HERE / "generate.py"),
                "--checkpoint", str(ft_ckpt),
                "--tokenizer", str(tok),
                "--input-file", str(prompts_file),
                "--max-new-tokens", "4", "--device", "cpu",
            ], capture_output=True, text=True, check=True)
            self.assertIn(">>> FroggyAI", res_batch.stdout)
            self.assertIn(">>> DeepSeekMoE", res_batch.stdout)


if __name__ == "__main__":
    unittest.main()
