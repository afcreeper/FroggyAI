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
            group_for = {(tuple(t), tuple(m)): g for (t, m), g in zip(examples, groups)}
            train_d, val_d, test_d, split_name = finetune.split_grouped_examples(examples, groups, seed=9)
            self.assertEqual(split_name, "grouped-90-5-5")
            self.assertTrue(train_d and val_d and test_d)
            # Re-verify no exact (tokens, mask) pair OR group ID appears in more than one split.
            to_set = lambda rows: {(tuple(t), tuple(m)) for t, m in rows}
            train_g = {group_for[(tuple(t), tuple(m))] for t, m in train_d}
            val_g = {group_for[(tuple(t), tuple(m))] for t, m in val_d}
            test_g = {group_for[(tuple(t), tuple(m))] for t, m in test_d}
            self.assertFalse(to_set(train_d) & to_set(val_d))
            self.assertFalse(to_set(train_d) & to_set(test_d))
            self.assertFalse(to_set(val_d) & to_set(test_d))
            self.assertFalse(train_g & val_g)
            self.assertFalse(train_g & test_g)
            self.assertFalse(val_g & test_g)
            self.assertEqual(len(train_g | val_g | test_g), len(set(groups)))

    def test_single_conversation_group_split_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            # Case 1: distinct rows sharing one conversation_id.
            shared_id_path = Path(tmp) / "shared_id.jsonl"
            shared_rows = [
                {
                    "conversation_id": "only-group",
                    "messages": [
                        {"role": "user", "content": f"Question {i}?"},
                        {"role": "assistant", "content": f"Answer {i}."},
                    ],
                }
                for i in range(4)
            ]
            shared_id_path.write_text("\n".join(json.dumps(r) for r in shared_rows) + "\n", encoding="utf-8")
            examples, groups = finetune.load_examples(shared_id_path, tok, block_size=256, return_groups=True)
            self.assertEqual(len(set(groups)), 1)
            with self.assertRaises(ValueError):
                finetune.split_grouped_examples(examples, groups, seed=1)

            # Case 2: exact duplicate rows with no conversation_id collapse to one hash group.
            dup_path = Path(tmp) / "dups.jsonl"
            single = {"messages": [{"role": "user", "content": "Same q"}, {"role": "assistant", "content": "Same a"}]}
            dup_path.write_text((json.dumps(single) + "\n") * 4, encoding="utf-8")
            dup_examples, dup_groups = finetune.load_examples(dup_path, tok, block_size=256, return_groups=True)
            self.assertEqual(len(set(dup_groups)), 1)
            with self.assertRaises(ValueError):
                finetune.split_grouped_examples(dup_examples, dup_groups, seed=1)

    def test_two_independent_groups_split_train_val_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            path = Path(tmp) / "two_groups.jsonl"
            rows = [
                {"conversation_id": "g1", "messages": [{"role": "user", "content": "Q1a"}, {"role": "assistant", "content": "A1a"}]},
                {"conversation_id": "g1", "messages": [{"role": "user", "content": "Q1b"}, {"role": "assistant", "content": "A1b"}]},
                {"conversation_id": "g2", "messages": [{"role": "user", "content": "Q2a"}, {"role": "assistant", "content": "A2a"}]},
            ]
            path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            examples, groups = finetune.load_examples(path, tok, block_size=256, return_groups=True)
            group_for = {(tuple(t), tuple(m)): g for (t, m), g in zip(examples, groups)}
            train_d, val_d, test_d, split_name = finetune.split_grouped_examples(examples, groups, seed=3)
            self.assertEqual(split_name, "grouped-train-val-only")
            self.assertEqual(test_d, [])
            train_g = {group_for[(tuple(t), tuple(m))] for t, m in train_d}
            val_g = {group_for[(tuple(t), tuple(m))] for t, m in val_d}
            self.assertFalse(train_g & val_g)
            self.assertEqual(train_g | val_g, {"id:g1", "id:g2"})

    def test_assistant_without_prior_user_is_filtered_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            path = Path(tmp) / "orphan.jsonl"
            rows = [
                {"messages": [{"role": "assistant", "content": "Unprompted reply."}]},
                {"messages": [{"role": "user", "content": "Q1"}, {"role": "assistant", "content": "A1"}]},
                {"messages": [{"role": "user", "content": "Q2"}, {"role": "assistant", "content": "A2"}]},
            ]
            path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            examples, stats = finetune.load_examples(path, tok, block_size=256, return_stats=True)
            self.assertEqual(len(examples), 2)
            self.assertEqual(stats["skipped_assistant_without_user"], 1)
            self.assertEqual(stats["assistant_without_user"], 1)
            user_id = tok.token_to_id("<|user|>")
            self.assertTrue(all(user_id in tokens for tokens, _ in examples))

            # Explicit opt-in still allows loading the orphan row when requested.
            all_examples, all_stats = finetune.load_examples(
                path, tok, block_size=256, return_stats=True, allow_assistant_without_user=True
            )
            self.assertEqual(len(all_examples), 3)
            self.assertEqual(all_stats["skipped_assistant_without_user"], 0)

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

    def test_400_rows_always_include_full_user_question_and_mask_user_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            bos_id = tok.token_to_id("<|bos|>")
            user_id = tok.token_to_id("<|user|>")
            asst_id = tok.token_to_id("<|assistant|>")
            eos_id = tok.token_to_id("<|eos|>")

            rows = [
                {
                    "messages": [
                        {"role": "user", "content": f"Question {i}: explain concept {i} clearly."},
                        {
                            "role": "assistant",
                            "content": f"Concept {i} solves problem {i} cleanly and predictably.",
                        },
                    ]
                }
                for i in range(400)
            ]
            data_path = Path(tmp) / "qa400.jsonl"
            data_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

            examples, stats = finetune.load_examples(
                data_path, tok, block_size=1024, return_stats=True
            )
            self.assertEqual(len(examples), 400)
            self.assertEqual(stats["full"], 400)
            rng = random.Random(1337)
            for row, (tokens, mask) in zip(rows, examples):
                x, labels = finetune.slice_window(
                    tokens, mask, block_size=1024, rng=rng, user_token_id=user_id
                )
                u_pos = tokens.index(user_id)
                a_pos = tokens.index(asst_id)
                expected_q = tok.encode(row["messages"][0]["content"], add_special_tokens=False).ids
                expected_a = tok.encode(row["messages"][1]["content"], add_special_tokens=False).ids

                self.assertEqual(x[0], bos_id)
                self.assertEqual(x[u_pos], user_id)
                self.assertEqual(x[u_pos + 1:a_pos], expected_q)
                self.assertEqual(x[a_pos], asst_id)
                # Every position strictly before the first assistant token must be masked (-100).
                self.assertTrue(all(label == -100 for label in labels[:a_pos]))
                # Every assistant content token plus <|eos|> must be supervised.
                self.assertEqual(labels[a_pos:], expected_a + [eos_id])

    def test_loss_ignores_user_tokens_and_trains_assistant_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            data_path = Path(tmp) / "one.jsonl"
            rows = [
                {
                    "messages": [
                        {"role": "user", "content": "What is FroggyAI?"},
                        {"role": "assistant", "content": "FroggyAI builds the FCT model."},
                    ]
                },
                {
                    "messages": [
                        {"role": "user", "content": "Hello."},
                        {"role": "assistant", "content": "Hi there."},
                    ]
                },
            ]
            data_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            examples = finetune.load_examples(data_path, tok, block_size=128)
            tokens, mask = examples[0]
            x, labels = finetune.slice_window(
                tokens, mask, block_size=128, user_token_id=tok.token_to_id("<|user|>")
            )
            asst_pos = tokens.index(tok.token_to_id("<|assistant|>"))

            torch.manual_seed(7)
            model = FCT14(
                vocab_size=tok.get_vocab_size(), block_size=128, dim=16, num_layers=1,
                num_heads=2, num_kv_heads=1, hidden_dim=32, dropout=0.0,
            )
            bx, by = finetune.collate_windows([(x, labels)], pad_id=tok.token_to_id("<|pad|>"), device=torch.device("cpu"))
            logits, loss_orig = model(bx, by)
            self.assertTrue(torch.isfinite(loss_orig))

            # User/special target positions (labels[:asst_pos]) are all -100; perturbing logits
            # at those positions must change the loss by exactly zero.
            altered_logits = logits.detach().clone()
            altered_logits[0, :asst_pos, 0] += 50.0
            loss_user_perturbed = torch.nn.functional.cross_entropy(
                altered_logits.reshape(-1, altered_logits.size(-1)),
                by.reshape(-1),
                ignore_index=-100,
            )
            torch.testing.assert_close(loss_user_perturbed, loss_orig.detach(), atol=0.0, rtol=0.0)

            # Perturbing logits at assistant target positions must change the loss.
            asst_perturbed = logits.detach().clone()
            asst_perturbed[0, asst_pos:, 0] += 50.0
            loss_asst_perturbed = torch.nn.functional.cross_entropy(
                asst_perturbed.reshape(-1, asst_perturbed.size(-1)),
                by.reshape(-1),
                ignore_index=-100,
            )
            self.assertNotAlmostEqual(float(loss_asst_perturbed), float(loss_orig.detach()), places=3)

            # Confirm backward produces non-zero gradients on model weights.
            loss_orig.backward()
            self.assertGreater(float(model.token_embedding.weight.grad.abs().sum()), 0.0)

    def test_long_multiturn_drops_older_turns_and_keeps_latest_user_question(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            bos_id = tok.token_to_id("<|bos|>")
            user_id = tok.token_to_id("<|user|>")
            asst_id = tok.token_to_id("<|assistant|>")
            eos_id = tok.token_to_id("<|eos|>")

            q2 = "Final question?"
            a2 = "Final answer."
            rows = [
                {
                    "messages": [
                        {"role": "user", "content": "Old turn 1 question " * 8},
                        {"role": "assistant", "content": "Old turn 1 answer " * 8},
                        {"role": "user", "content": q2},
                        {"role": "assistant", "content": a2},
                    ]
                },
                {
                    "messages": [
                        {"role": "user", "content": "Short q"},
                        {"role": "assistant", "content": "Short a"},
                    ]
                },
            ]
            data_path = Path(tmp) / "multiturn.jsonl"
            data_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

            examples, stats = finetune.load_examples(
                data_path, tok, block_size=64, return_stats=True
            )
            self.assertEqual(stats["dropped_older_turns"], 1)
            tokens, mask = examples[0]
            self.assertLessEqual(len(tokens), 65)
            self.assertEqual(tokens[0], bos_id)
            self.assertEqual(tokens[1], user_id)

            x, labels = finetune.slice_window(tokens, mask, block_size=64, user_token_id=user_id)
            expected_q2 = tok.encode(q2, add_special_tokens=False).ids
            expected_a2 = tok.encode(a2, add_special_tokens=False).ids
            a_pos = x.index(asst_id)
            self.assertEqual(x[2:a_pos], expected_q2)
            self.assertTrue(all(v == -100 for v in labels[:a_pos]))
            self.assertEqual(labels[a_pos:], expected_a2 + [eos_id])

    def test_long_assistant_reply_keeps_user_question_and_omits_synthetic_eos(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            bos_id = tok.token_to_id("<|bos|>")
            user_id = tok.token_to_id("<|user|>")
            asst_id = tok.token_to_id("<|assistant|>")
            eos_id = tok.token_to_id("<|eos|>")

            question = "Why is sky blue?"
            rows = [
                {
                    "messages": [
                        {"role": "user", "content": question},
                        {"role": "assistant", "content": "Blue light scatters strongly in air. " * 12},
                    ]
                },
                {
                    "messages": [
                        {"role": "user", "content": "Short q"},
                        {"role": "assistant", "content": "Short a"},
                    ]
                },
            ]
            data_path = Path(tmp) / "long_asst.jsonl"
            data_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

            examples, stats = finetune.load_examples(
                data_path, tok, block_size=40, return_stats=True
            )
            self.assertEqual(stats["truncated_assistant"], 1)
            tokens, mask = examples[0]
            self.assertEqual(len(tokens), 41)
            x, labels = finetune.slice_window(tokens, mask, block_size=40, user_token_id=user_id)
            expected_q = tok.encode(question, add_special_tokens=False).ids
            self.assertEqual(x[0], bos_id)
            self.assertEqual(x[1], user_id)
            a_pos = x.index(asst_id)
            self.assertEqual(x[2:a_pos], expected_q)
            self.assertTrue(all(v == -100 for v in labels[:a_pos]))
            self.assertTrue(any(v != -100 for v in labels[a_pos:]))
            self.assertNotIn(eos_id, labels)

    def test_overlong_user_prompt_is_skipped_and_counted(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok, _ = self._make_tokenizer(tmp)
            rows = [
                {
                    "messages": [
                        {"role": "user", "content": "Very long user prompt text " * 20},
                        {"role": "assistant", "content": "Answer."},
                    ]
                },
                {"messages": [{"role": "user", "content": "Q1"}, {"role": "assistant", "content": "A1"}]},
                {"messages": [{"role": "user", "content": "Q2"}, {"role": "assistant", "content": "A2"}]},
            ]
            data_path = Path(tmp) / "overlong_prompt.jsonl"
            data_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            examples, stats = finetune.load_examples(
                data_path, tok, block_size=32, return_stats=True
            )
            self.assertEqual(len(examples), 2)
            self.assertEqual(stats["skipped_overlong_prompts"], 1)

    def test_slice_window_direct_overlong_preserves_preceding_user_or_raises(self):
        # [bos, user, u1, u2, asst, a1, a2, a3, a4, eos]
        tokens = [2, 4, 10, 11, 5, 20, 21, 22, 23, 3]
        mask = [False, False, False, False, False, True, True, True, True, True]
        # Span from user (index 1) through eos (index 9) is 9 tokens = block_size + 1 for block_size=8.
        x, labels = finetune.slice_window(tokens, mask, block_size=8, rng=None, user_token_id=4)
        self.assertEqual(x[0], 4)
        self.assertTrue(any(v != -100 for v in labels))

        # Cannot fit user (pos 1) through last supervised token (pos 9) in block_size=7.
        with self.assertRaises(ValueError):
            finetune.slice_window(tokens, mask, block_size=7, rng=None, user_token_id=4)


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
            short_rows = [
                {
                    "conversation_id": f"c-{i // 2}",
                    "messages": [
                        {"role": "user", "content": f"Q{i}?"},
                        {"role": "assistant", "content": f"A{i}."},
                    ],
                }
                for i in range(20)
            ]
            chat_data.write_text(
                "\n".join(json.dumps(r) for r in short_rows) + "\n",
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
            self.assertEqual(ft_summary["data_fitting_stats"]["full"], 20)
            self.assertIsNotNone(ft_summary["held_out_test_loss"])


if __name__ == "__main__":
    unittest.main()
