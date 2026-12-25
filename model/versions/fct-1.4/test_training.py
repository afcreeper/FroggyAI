"""Unit and end-to-end tests for FCT 1.4 training, tokenization, and data prep.

Owned by the Gemini Training & Tokenization workstream. Intentionally lives
alongside test_model.py without modifying architecture tests.
"""
from __future__ import annotations

import json
import math
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import data_prep  # noqa: E402
import finetune  # noqa: E402
import pretrain  # noqa: E402
from model import FCT14  # noqa: E402
from tokenizer import (  # noqa: E402
    SPECIAL_TOKENS,
    inspect_tokenizer_quality,
    load_tokenizer,
    special_token_ids,
    tokenizer_fingerprint,
    train_tokenizer,
    validate_tokenizer,
    verify_tokenizer_matches_checkpoint,
)


def _sample_corpus_text(repeats: int = 8) -> str:
    paragraphs = [
        "FroggyAI builds FCT, a decoder-only language model trained from scratch on clean data.",
        "Transformers process token sequences with causal self-attention and rotary position embeddings.",
        "def add(a: int, b: int) -> int:\n    return a + b\n",
        "Validation and test splits must stay isolated from tokenizer fitting and gradient updates.",
        "Careful evaluation measures instruction following, consistency, and uncertainty handling.",
        "Unicode check: café, naïve, 日本語, frogs 🐸, and math x <= y.",
    ]
    blocks = []
    for idx in range(repeats):
        for p_idx, text in enumerate(paragraphs):
            blocks.append(f"[doc-{idx}-{p_idx}] {text}")
    return "\n\n".join(blocks) + "\n"


def _sample_conversations(count: int = 24) -> list[dict]:
    rows = []
    for idx in range(count):
        rows.append({
            "conversation_id": f"conv-{idx // 2}",
            "messages": [
                {"role": "user", "content": f"Question {idx}: explain gravity briefly."},
                {"role": "assistant", "content": f"Answer {idx}: masses attract one another."},
            ],
        })
    return rows


class TokenizerTests(unittest.TestCase):
    def test_train_validate_roundtrip_and_special_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            corpus = Path(tmp) / "corpus.txt"
            tok_path = Path(tmp) / "tokenizer.json"
            corpus.write_text(_sample_corpus_text(4), encoding="utf-8")

            tok = train_tokenizer(str(corpus), str(tok_path), vocab_size=400, min_frequency=2)
            mapping = validate_tokenizer(tok)
            self.assertEqual(set(mapping.keys()), set(SPECIAL_TOKENS))
            self.assertEqual(len(set(mapping.values())), len(SPECIAL_TOKENS))

            reloaded = load_tokenizer(str(tok_path))
            self.assertEqual(special_token_ids(reloaded), mapping)

            samples = [
                "Hello FCT 1.4!",
                "def foo(x):\n    return x * 2\n",
                "café naïve — frogs 🐸",
                "Line1\n\nLine2\tIndented",
            ]
            report = inspect_tokenizer_quality(reloaded, samples)
            self.assertEqual(report["roundtrip_exact"], len(samples))
            self.assertEqual(report["roundtrip_rate"], 1.0)
            self.assertEqual(report["unk_tokens"], 0)
            self.assertGreater(report["bytes_per_token"], 0.0)

    def test_rejects_empty_corpus_and_small_vocab(self):
        with tempfile.TemporaryDirectory() as tmp:
            empty = Path(tmp) / "empty.txt"
            empty.write_text("   \n\t ", encoding="utf-8")
            with self.assertRaises(ValueError):
                train_tokenizer(str(empty), str(Path(tmp) / "tok.json"), vocab_size=400)

            corpus = Path(tmp) / "c.txt"
            corpus.write_text("some text for testing", encoding="utf-8")
            with self.assertRaises(ValueError):
                train_tokenizer(str(corpus), str(Path(tmp) / "tok.json"), vocab_size=64)

    def test_verify_tokenizer_matches_checkpoint_and_detects_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            c1 = Path(tmp) / "c1.txt"
            c2 = Path(tmp) / "c2.txt"
            t1 = Path(tmp) / "t1.json"
            t2 = Path(tmp) / "t2.json"
            c1.write_text(_sample_corpus_text(3), encoding="utf-8")
            c2.write_text(_sample_corpus_text(3) + "\nextra alpha beta gamma delta\n" * 10, encoding="utf-8")

            tok1 = train_tokenizer(str(c1), str(t1), vocab_size=320)
            tok2 = train_tokenizer(str(c2), str(t2), vocab_size=320)
            sha1 = tokenizer_fingerprint(t1)
            sha2 = tokenizer_fingerprint(t2)
            self.assertNotEqual(sha1, sha2)

            ckpt = {
                "tokenizer_vocab_size": tok1.get_vocab_size(),
                "tokenizer_sha256": sha1,
                "tokenizer_special_tokens": special_token_ids(tok1),
            }
            verify_tokenizer_matches_checkpoint(tok1, t1, ckpt)

            with self.assertRaises(ValueError):
                verify_tokenizer_matches_checkpoint(tok2, t2, ckpt)

            # Legacy checkpoint without sha256 still works with warning.
            warnings = []
            legacy_ckpt = {"tokenizer_vocab_size": tok1.get_vocab_size()}
            verify_tokenizer_matches_checkpoint(tok1, t1, legacy_ckpt, warn_fn=warnings.append)
            self.assertEqual(len(warnings), 1)

    def test_missing_pad_token_rejected(self):
        from tokenizers import Tokenizer, models

        minimal = Tokenizer(models.BPE(unk_token="<|unk|>"))
        minimal.add_special_tokens(["<|unk|>", "<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>"])
        with self.assertRaises(ValueError):
            validate_tokenizer(minimal)


class DataPrepTests(unittest.TestCase):
    def test_normalize_dedup_and_overlap(self):
        text = "Doc one.\r\n\r\nDoc two.\n\nDoc one.\n\nDoc three."
        docs = data_prep.split_documents(text)
        self.assertEqual(len(docs), 4)
        unique, removed = data_prep.deduplicate_documents(docs)
        self.assertEqual(len(unique), 3)
        self.assertEqual(removed, 1)

        overlap = data_prep.check_split_overlap(["a", "b"], ["b", "c"], ["c", "d"])
        self.assertEqual(overlap["train_val_overlap"], 1)
        self.assertEqual(overlap["val_test_overlap"], 1)
        self.assertEqual(overlap["train_test_overlap"], 0)

    def test_secret_scanner_flags_patterns_without_leaking_values(self):
        fake_sk = "sk-" + "AbCdEfGhIjKlMnOpQrStUvWx"
        fake_gh = "ghp_" + "1234567890abcdefghij1234"
        sample = f"harmless line\nkey={fake_sk}\ntoken: {fake_gh}\n"
        findings = data_prep.scan_for_secrets(sample)
        patterns = {f["pattern"] for f in findings}
        self.assertIn("openai_style_key", patterns)
        self.assertIn("github_token", patterns)
        serialized = json.dumps(findings)
        self.assertNotIn(fake_sk, serialized)
        self.assertNotIn(fake_gh, serialized)

    def test_legacy_conversion_and_jsonl_dedup(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "in.jsonl"
            out = Path(tmp) / "out.jsonl"
            rows = [
                {"prompt": "User: Hi!\nFCT:", "response": "Hello!"},
                {"prompt": "User: Hi!\nFCT:", "response": "Hello!"},
                {"messages": [{"role": "user", "content": "What?"}, {"role": "assistant", "content": "This."}]},
            ]
            src.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            report = data_prep.validate_and_deduplicate_jsonl(src, output_path=out, convert_legacy=True)
            self.assertEqual(report["kept_conversations"], 2)
            self.assertEqual(report["duplicates_removed"], 1)
            self.assertEqual(report["legacy_rows_converted"], 2)
            loaded = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(loaded[0]["messages"][0]["content"], "Hi!")
            self.assertEqual(loaded[0]["messages"][1]["content"], "Hello!")


class PretrainHelpersTests(unittest.TestCase):
    def test_split_corpus_preserves_full_text(self):
        text = _sample_corpus_text(5)
        train_t, val_t, test_t = pretrain.split_corpus(text)
        self.assertEqual(train_t + val_t + test_t, text)
        self.assertTrue(train_t.strip() and val_t.strip() and test_t.strip())

    def test_split_corpus_documents_and_encode_boundaries(self):
        text = _sample_corpus_text(4)
        train_t, val_t, test_t, overlap = pretrain.split_corpus_documents(
            text, "\n\n", split_mode="shuffled-docs", seed=42
        )
        self.assertEqual(sum(overlap.values()), 0)
        self.assertTrue(train_t and val_t and test_t)

        with tempfile.TemporaryDirectory() as tmp:
            corpus = Path(tmp) / "c.txt"
            tok_path = Path(tmp) / "t.json"
            corpus.write_text(text, encoding="utf-8")
            tok = train_tokenizer(str(corpus), str(tok_path), vocab_size=320)
            bos = tok.token_to_id("<|bos|>")
            eos = tok.token_to_id("<|eos|>")
            ids = pretrain.encode_text_with_documents(tok, "one\n\ntwo\n\nthree", "\n\n")
            self.assertEqual(ids.count(bos), 3)
            self.assertEqual(ids.count(eos), 3)

    def test_optimizer_param_groups_exclude_norms_and_dedupe_tied_weights(self):
        model = FCT14(
            vocab_size=64, block_size=16, dim=32, num_layers=2,
            num_heads=4, num_kv_heads=2, hidden_dim=64,
        )
        groups = pretrain.build_optimizer_param_groups(model, weight_decay=0.1)
        decay_group = next(g for g in groups if g["weight_decay"] == 0.1)
        no_decay_group = next(g for g in groups if g["weight_decay"] == 0.0)
        self.assertTrue(all(p.ndim >= 2 for p in decay_group["params"]))
        self.assertTrue(all(p.ndim < 2 for p in no_decay_group["params"]))

        all_grouped_ids = [id(p) for g in groups for p in g["params"]]
        self.assertEqual(len(all_grouped_ids), len(set(all_grouped_ids)))
        self.assertEqual(
            len(all_grouped_ids),
            sum(1 for p in model.parameters() if p.requires_grad),
        )

    def test_lr_schedule_and_perplexity_and_eval_starts(self):
        self.assertAlmostEqual(pretrain.lr_at_step(1, 10, 2, 1e-3, 0.1), 5e-4)
        self.assertAlmostEqual(pretrain.lr_at_step(2, 10, 2, 1e-3, 0.1), 1e-3)
        self.assertAlmostEqual(pretrain.lr_at_step(10, 10, 2, 1e-3, 0.1), 1e-4)
        self.assertEqual(pretrain.safe_perplexity(float("nan")), float("inf"))
        self.assertTrue(math.isfinite(pretrain.safe_perplexity(1000.0)))

        starts = pretrain.make_eval_starts(data_len=100, block_size=16, eval_batches=4, batch_size=2, seed=7)
        self.assertEqual(tuple(starts.shape), (4, 2))
        self.assertGreaterEqual(int(starts.min()), 0)
        self.assertLessEqual(int(starts.max()), 100 - 16 - 1)


class FinetuneHelpersTests(unittest.TestCase):
    def _make_tokenizer(self, tmp: str):
        corpus = Path(tmp) / "c.txt"
        tok_path = Path(tmp) / "t.json"
        corpus.write_text(_sample_corpus_text(3), encoding="utf-8")
        return train_tokenizer(str(corpus), str(tok_path), vocab_size=320), tok_path

    def test_short_conversation_window_preserves_full_prompt_from_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            data_path = Path(tmp) / "chat.jsonl"
            data_path.write_text(
                "\n".join(json.dumps(r) for r in _sample_conversations(4)) + "\n",
                encoding="utf-8",
            )
            examples = finetune.load_examples(data_path, tok, block_size=256)
            tokens, mask = examples[0]
            self.assertLess(len(tokens), 257)
            rng = random.Random(123)
            for _ in range(10):
                x, labels = finetune.slice_window(tokens, mask, block_size=256, rng=rng)
                self.assertEqual(x[0], tok.token_to_id("<|bos|>"))
                self.assertEqual(len(x), len(tokens) - 1)
                self.assertIn(tok.token_to_id("<|user|>"), x)
                self.assertIn(tok.token_to_id("<|eos|>"), labels)
                self.assertTrue(any(v == -100 for v in labels))
                self.assertTrue(any(v != -100 for v in labels))

    def test_grouped_split_prevents_conversation_leakage(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            data_path = Path(tmp) / "chat.jsonl"
            data_path.write_text(
                "\n".join(json.dumps(r) for r in _sample_conversations(24)) + "\n",
                encoding="utf-8",
            )
            examples, groups = finetune.load_examples(data_path, tok, block_size=256, return_groups=True)
            train_d, val_d, test_d, split_name = finetune.split_grouped_examples(examples, groups, seed=9)
            self.assertEqual(split_name, "grouped-90-5-5")
            self.assertTrue(train_d and val_d and test_d)
            # Re-verify no exact (tokens, mask) pair appears across splits.
            to_set = lambda rows: {(tuple(t), tuple(m)) for t, m in rows}
            self.assertFalse(to_set(train_d) & to_set(val_d))
            self.assertFalse(to_set(train_d) & to_set(test_d))
            self.assertFalse(to_set(val_d) & to_set(test_d))

    def test_right_padding_does_not_change_non_pad_logits_or_loss(self):
        torch.manual_seed(0)
        model = FCT14(
            vocab_size=64, block_size=32, dim=16, num_layers=2,
            num_heads=4, num_kv_heads=2, hidden_dim=32, dropout=0.0,
        )
        model.eval()
        short_x = [2, 4, 10, 11, 5, 12]
        short_y = [-100, -100, -100, -100, 12, 3]
        long_x = [2, 4, 20, 21, 22, 23, 5, 24, 25, 26]
        long_y = [-100, -100, -100, -100, -100, -100, 24, 25, 26, 3]
        bx, by = finetune.collate_windows([(short_x, short_y), (long_x, long_y)], pad_id=0, device=torch.device("cpu"))
        with torch.no_grad():
            batched_logits, _ = model(bx)
            solo_logits, solo_loss = model(torch.tensor([short_x]), torch.tensor([short_y]))
            padded_slice_loss = torch.nn.functional.cross_entropy(
                batched_logits[0, :len(short_x)],
                by[0, :len(short_x)],
                ignore_index=-100,
            )
        torch.testing.assert_close(batched_logits[0, :len(short_x)], solo_logits[0], atol=1e-5, rtol=1e-5)
        torch.testing.assert_close(padded_slice_loss, solo_loss, atol=1e-5, rtol=1e-5)

    def test_deterministic_evaluate_dataset(self):
        torch.manual_seed(5)
        model = FCT14(
            vocab_size=64, block_size=16, dim=16, num_layers=1,
            num_heads=2, num_kv_heads=1, hidden_dim=32, dropout=0.0,
        )
        sample = [([2, 4, 10, 5, 11, 3], [False, False, False, False, True, True])]
        loss_a = finetune.evaluate_dataset(model, sample, pad_id=0, batch_size=2, device=torch.device("cpu"))
        loss_b = finetune.evaluate_dataset(model, sample, pad_id=0, batch_size=2, device=torch.device("cpu"))
        self.assertEqual(loss_a, loss_b)
        self.assertTrue(math.isfinite(loss_a))


class EndToEndPipelineTests(unittest.TestCase):
    def test_pretrain_resume_and_finetune_cli_pipeline(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus = root / "corpus.txt"
            corpus.write_text(_sample_corpus_text(14), encoding="utf-8")
            out_dir = root / "pretrain_out"

            # Stage 1: initial pretraining run (steps 1..3)
            cmd_pre = [
                sys.executable, str(HERE / "pretrain.py"),
                "--data", str(corpus), "--out", str(out_dir),
                "--vocab-size", "320", "--block-size", "16",
                "--dim", "32", "--layers", "2", "--heads", "4", "--kv-heads", "2",
                "--hidden-dim", "64", "--steps", "3", "--batch-size", "2",
                "--gradient-accumulation", "2", "--warmup-steps", "1",
                "--eval-interval", "2", "--eval-batches", "2",
                "--document-separator", "\\n\\n", "--save-last",
                "--device", "cpu", "--seed", "11",
            ]
            res_pre = subprocess.run(cmd_pre, capture_output=True, text=True, check=True)
            self.assertIn("held-out test loss=", res_pre.stdout)
            ckpt_path = out_dir / "fct-1.4-pretrain.pt"
            last_path = out_dir / "fct-1.4-pretrain-last.pt"
            tok_path = out_dir / "tokenizer.json"
            summary_path = out_dir / "training-summary.json"
            history_path = out_dir / "training-history.jsonl"
            for path in (ckpt_path, last_path, tok_path, summary_path, history_path, out_dir / "resume-state.pt"):
                self.assertTrue(path.is_file(), f"Missing artifact: {path}")

            ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)
            self.assertEqual(ckpt["tokenizer_sha256"], tokenizer_fingerprint(tok_path))
            self.assertIn("tokenizer_special_tokens", ckpt)
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
            self.assertTrue(math.isfinite(summary["held_out_test_loss"]))
            self.assertEqual(summary["data_split"], "chronological-docs-90-5-5")

            # Stage 1b: resume pretraining (steps 4..5)
            cmd_resume = [
                sys.executable, str(HERE / "pretrain.py"),
                "--data", str(corpus), "--out", str(out_dir),
                "--vocab-size", "320", "--block-size", "16",
                "--dim", "32", "--layers", "2", "--heads", "4", "--kv-heads", "2",
                "--hidden-dim", "64", "--steps", "5", "--batch-size", "2",
                "--gradient-accumulation", "2", "--warmup-steps", "1",
                "--eval-interval", "2", "--eval-batches", "2",
                "--document-separator", "\\n\\n", "--resume",
                "--device", "cpu", "--seed", "11",
            ]
            res_resume = subprocess.run(cmd_resume, capture_output=True, text=True, check=True)
            self.assertIn("Resumed FCT 1.4 pretraining from step 3", res_resume.stdout)
            resumed_summary = json.loads(summary_path.read_text(encoding="utf-8"))
            self.assertEqual(resumed_summary["last_step"], 5)

            # Stage 2: instruction fine-tuning chained from pretraining checkpoint
            chat_data = root / "conversations.jsonl"
            chat_data.write_text(
                "\n".join(json.dumps(r) for r in _sample_conversations(20)) + "\n",
                encoding="utf-8",
            )
            ft_out = root / "ft_out" / "fct-1.4-instruct.pt"
            cmd_ft = [
                sys.executable, str(HERE / "finetune.py"),
                "--data", str(chat_data),
                "--checkpoint", str(ckpt_path),
                "--tokenizer", str(tok_path),
                "--out", str(ft_out),
                "--steps", "4", "--batch-size", "2", "--gradient-accumulation", "2",
                "--warmup-steps", "1", "--eval-interval", "2",
                "--device", "cpu", "--seed", "11",
            ]
            res_ft = subprocess.run(cmd_ft, capture_output=True, text=True, check=True)
            self.assertIn("Held-out test loss:", res_ft.stdout)
            ft_ckpt = torch.load(ft_out, map_location="cpu", weights_only=True)
            self.assertEqual(ft_ckpt["tokenizer_sha256"], tokenizer_fingerprint(tok_path))
            self.assertEqual(ft_ckpt["training_objective"], "assistant-only-supervised-finetuning")
            ft_summary = json.loads(ft_out.with_name("fct-1.4-instruct-summary.json").read_text(encoding="utf-8"))
            self.assertEqual(ft_summary["data_split"], "grouped-90-5-5")
            self.assertIsNotNone(ft_summary["held_out_test_loss"])


if __name__ == "__main__":
    unittest.main()
