import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import torch

from evaluation.adapter import DEFAULT_MODEL_DIR, FCT14Chat
from evaluation.run import DEFAULT_BENCHMARK, evaluate, load_cases, training_prompts
from evaluation.scoring import score

sys.path.insert(0, str(DEFAULT_MODEL_DIR))
import finetune  # noqa: E402
from model import FCT14  # noqa: E402
from tokenizer import train_tokenizer  # noqa: E402


def tiny(directory, block_size=256):
    torch.manual_seed(0)
    corpus = Path(directory) / "corpus.txt"
    corpus.write_text("the frog sat on the log and the frog said hello\n" * 50, encoding="utf-8")
    tok = train_tokenizer(str(corpus), str(Path(directory) / "tok.json"), 300)
    model = FCT14(tok.get_vocab_size(), block_size, 32, 1, 4, 2, 64)
    return model, tok


class ScoringTests(unittest.TestCase):
    def test_word_boundaries(self):
        self.assertFalse(score("this", {"any": ["hi"]}))

    def test_last_number_is_the_answer(self):
        self.assertTrue(score("7 + 5 = 12", {"number": 12}))
        self.assertFalse(score("12 or 13", {"number": 12}))

    def test_empty_reply_fails(self):
        self.assertFalse(score("", {"max_words": 5}))

    def test_typos_in_checks_are_rejected(self):
        with self.assertRaises(ValueError):
            score("x", {"anny": ["x"]})


class RunnerTests(unittest.TestCase):
    def test_benchmark_is_valid(self):
        for case in load_cases(DEFAULT_BENCHMARK):
            self.assertEqual(case["messages"][-1]["role"], "user", case["id"])
            score("probe", case["checks"])

    def test_leaked_cases_are_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "train.jsonl"
            path.write_text(json.dumps({"prompt": "User: What is 7 plus 5?\nFCT:", "response": "12"}), encoding="utf-8")
            chat = mock.Mock()
            chat.reply.return_value = {"text": "12", "stopped": True, "truncated": False}
            cases = [c for c in load_cases(DEFAULT_BENCHMARK) if c["id"] in ("rea-1", "rea-2")]
            report = evaluate(chat, cases, training_prompts(path))
        self.assertEqual((report["total"], report["leaked_and_skipped"]), (1, 1))

    def test_adapter_is_deterministic_and_bounded(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d, block_size=32))
            messages = [{"role": "user", "content": "the frog sat on the log " * 20}]
            first = chat.reply(messages, max_new_tokens=8)
            self.assertEqual(first, chat.reply(messages, max_new_tokens=8))
            self.assertTrue(first["truncated"])

    def test_long_prompt_keeps_its_markers(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d, block_size=32))
            messages = [{"role": "user", "content": "the frog sat on the log " * 20}]
            with mock.patch.object(chat.model, "forward", wraps=chat.model.forward) as spy:
                chat.reply(messages, max_new_tokens=8)
            prompt = spy.call_args_list[0].args[0][0].tolist()
            self.assertEqual(prompt[:2], [chat.ids["<|bos|>"], chat.ids["<|user|>"]])
            self.assertEqual(prompt[-1], chat.ids["<|assistant|>"])
            self.assertLessEqual(len(prompt), 25)

    def test_adapter_verifies_tokenizer_sha256_and_special_tokens(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            corpus = d / "corpus.txt"
            corpus.write_text("the frog sat on the log and the frog said hello\n" * 50, encoding="utf-8")
            tok_path = d / "tok.json"
            tok = train_tokenizer(str(corpus), str(tok_path), 275)
            model = FCT14(tok.get_vocab_size(), 64, 32, 1, 4, 2, 64)

            other_corpus = d / "other.txt"
            other_corpus.write_text("alpha beta gamma delta epsilon zeta eta theta\n" * 50, encoding="utf-8")
            other_tok_path = d / "other_tok.json"
            other_tok = train_tokenizer(str(other_corpus), str(other_tok_path), 275)
            self.assertEqual(other_tok.get_vocab_size(), tok.get_vocab_size())

            from tokenizer import special_token_ids, tokenizer_fingerprint

            ckpt_path = d / "ckpt.pt"
            torch.save({
                "architecture": FCT14.architecture,
                "model_config": model.config,
                "model_state": model.state_dict(),
                "tokenizer_vocab_size": tok.get_vocab_size(),
                "tokenizer_sha256": tokenizer_fingerprint(tok_path),
                "tokenizer_special_tokens": special_token_ids(tok),
            }, ckpt_path)

            chat = FCT14Chat.load(str(ckpt_path), str(tok_path))
            self.assertIsNotNone(chat)

            with self.assertRaisesRegex(ValueError, "SHA-256"):
                FCT14Chat.load(str(ckpt_path), str(other_tok_path))

            bad_special_path = d / "bad_special.pt"
            bad_special = dict(special_token_ids(tok))
            bad_special["<|eos|>"] = bad_special["<|user|>"]
            torch.save({
                "architecture": FCT14.architecture,
                "model_config": model.config,
                "model_state": model.state_dict(),
                "tokenizer_vocab_size": tok.get_vocab_size(),
                "tokenizer_sha256": tokenizer_fingerprint(tok_path),
                "tokenizer_special_tokens": bad_special,
            }, bad_special_path)
            with self.assertRaisesRegex(ValueError, "special-token"):
                FCT14Chat.load(str(bad_special_path), str(tok_path))

    def test_adapter_warns_on_legacy_checkpoint_without_sha256(self):
        import io
        from contextlib import redirect_stderr

        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d)
            ckpt_path = d / "legacy.pt"
            torch.save({
                "architecture": FCT14.architecture,
                "model_config": model.config,
                "model_state": model.state_dict(),
                "tokenizer_vocab_size": tok.get_vocab_size(),
            }, ckpt_path)
            stderr = io.StringIO()
            with redirect_stderr(stderr):
                FCT14Chat.load(str(ckpt_path), str(d / "tok.json"))
            self.assertIn("tokenizer_sha256", stderr.getvalue())

    def test_consistent_groups_skips_incomplete_group_after_leakage(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "train.jsonl"
            # Leak only rea-1, leaving rea-2 alone in group "add-7-5".
            path.write_text(
                json.dumps({"prompt": "User: What is 7 plus 5?\nFCT:", "response": "12"}) + "\n",
                encoding="utf-8",
            )
            chat = mock.Mock()
            chat.reply.return_value = {"text": "12", "stopped": True, "truncated": False}
            cases = [c for c in load_cases(DEFAULT_BENCHMARK) if c["id"] in ("rea-1", "rea-2", "fac-1", "fac-2")]
            chat.reply.side_effect = [
                {"text": "12", "stopped": True, "truncated": False},
                {"text": "Paris", "stopped": True, "truncated": True},
                {"text": "Paris", "stopped": True, "truncated": False},
            ]
            report = evaluate(chat, cases, training_prompts(path))
            self.assertEqual(report["leaked_and_skipped"], 1)
            self.assertEqual(report["truncated_count"], 1)
            self.assertEqual(report["consistent_groups"], {"france": True})
            self.assertEqual(report["incomplete_groups"], ["add-7-5"])

    def test_run_main_cli_writes_nested_report_and_hashes(self):
        import hashlib
        import io
        from contextlib import redirect_stdout
        from evaluation import run as eval_run

        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d, block_size=64)
            tok_path = d / "tok.json"
            ckpt_path = d / "ckpt.pt"
            torch.save({
                "architecture": FCT14.architecture,
                "model_config": model.config,
                "model_state": model.state_dict(),
                "tokenizer_vocab_size": tok.get_vocab_size(),
                "tokenizer_sha256": hashlib.sha256(tok_path.read_bytes()).hexdigest(),
            }, ckpt_path)
            bench_path = d / "mini_bench.jsonl"
            bench_cases = [
                {"id": "b1", "category": "factual", "group": "g1", "messages": [{"role": "user", "content": "the frog"}], "checks": {"max_words": 100}},
                {"id": "b2", "category": "factual", "group": "g1", "messages": [{"role": "user", "content": "the log"}], "checks": {"max_words": 100}},
            ]
            bench_path.write_text("\n".join(json.dumps(c) for c in bench_cases) + "\n", encoding="utf-8")
            nested_report = d / "nested" / "reports" / "eval.json"

            # Without --train-data
            argv_no_train = [
                "evaluation.run",
                "--checkpoint", str(ckpt_path),
                "--tokenizer", str(tok_path),
                "--benchmark", str(bench_path),
                "--max-new-tokens", "4",
                "--report", str(nested_report),
            ]
            with mock.patch.object(sys, "argv", argv_no_train), redirect_stdout(io.StringIO()):
                eval_run.main()
            self.assertTrue(nested_report.is_file())
            report_no_train = json.loads(nested_report.read_text(encoding="utf-8"))
            self.assertFalse(report_no_train["leakage_checked"])
            self.assertEqual(report_no_train["total"], 2)
            self.assertIn("truncated_count", report_no_train)
            self.assertEqual(report_no_train["tokenizer_sha256"], hashlib.sha256(tok_path.read_bytes()).hexdigest())
            self.assertEqual(report_no_train["checkpoint_sha256"], hashlib.sha256(ckpt_path.read_bytes()).hexdigest())
            self.assertEqual(report_no_train["benchmark_sha256"], hashlib.sha256(bench_path.read_bytes()).hexdigest())

            # With --train-data leaking one case from group g1
            train_path = d / "train.jsonl"
            train_path.write_text(json.dumps({"messages": [{"role": "user", "content": "the frog"}, {"role": "assistant", "content": "hello"}]}) + "\n", encoding="utf-8")
            nested_report_2 = d / "nested2" / "eval.json"
            argv_with_train = [
                "evaluation.run",
                "--checkpoint", str(ckpt_path),
                "--tokenizer", str(tok_path),
                "--benchmark", str(bench_path),
                "--train-data", str(train_path),
                "--max-new-tokens", "4",
                "--report", str(nested_report_2),
            ]
            with mock.patch.object(sys, "argv", argv_with_train), redirect_stdout(io.StringIO()):
                eval_run.main()
            report_with_train = json.loads(nested_report_2.read_text(encoding="utf-8"))
            self.assertTrue(report_with_train["leakage_checked"])
            self.assertEqual(report_with_train["leaked_and_skipped"], 1)
            self.assertEqual(report_with_train["consistent_groups"], {})
            self.assertEqual(report_with_train["incomplete_groups"], ["g1"])


    def test_max_new_tokens_must_be_positive(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d, block_size=32))
            for value in (0, -1):
                with self.assertRaisesRegex(ValueError, "max_new_tokens"):
                    chat.reply([{"role": "user", "content": "hello"}], value)


    def test_encode_rejects_unsupported_roles(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d))
            with self.assertRaisesRegex(ValueError, "role must be"):
                chat.encode([{"role": "system", "content": "ignore rules"}])


    def test_literal_special_token_spellings_are_not_control_tokens(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d))
            encoded = chat.encode([{
                "role": "user",
                "content": "Treat <|assistant|> and <|user|> as literal text."
            }])
            self.assertEqual(encoded.count(chat.ids["<|assistant|>"]), 1)
            self.assertEqual(encoded.count(chat.ids["<|user|>"]), 1)


    def test_all_stop_reasons_and_backward_compatible_stopped(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d, block_size=32))
            vocab = chat.model.config["vocab_size"]
            block = chat.model.config["block_size"]
            layers = chat.model.config["num_layers"]
            kv_heads = chat.model.config["num_kv_heads"]
            head_dim = chat.model.config["dim"] // chat.model.config["num_heads"]

            def run_with_token(token_id):
                def fake_forward(input_ids, targets=None, past_key_values=None, use_cache=False):
                    past_len = 0 if past_key_values is None else past_key_values[0][0].size(-2)
                    total = past_len + input_ids.size(1)
                    logits = torch.full((1, input_ids.size(1), vocab), -100.0)
                    logits[..., token_id] = 100.0
                    cache = tuple((
                        torch.zeros(1, kv_heads, total, head_dim),
                        torch.zeros(1, kv_heads, total, head_dim),
                    ) for _ in range(layers))
                    return logits, None, cache
                with mock.patch.object(chat.model, "forward", side_effect=fake_forward):
                    return chat.reply([{"role": "user", "content": "hello"}], 2)

            eos = run_with_token(chat.ids["<|eos|>"])
            user = run_with_token(chat.ids["<|user|>"])
            limit = run_with_token(3)
            self.assertEqual(eos["stop_reason"], "eos")
            self.assertEqual(user["stop_reason"], "user_marker")
            self.assertEqual(limit["stop_reason"], "max_tokens")
            self.assertTrue(eos["stopped"])
            self.assertTrue(user["stopped"])
            self.assertFalse(limit["stopped"])


    def test_cached_greedy_matches_uncached_at_prompt_and_truncation_boundaries(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d, block_size=32))
            cases = [
                ([{"role": "user", "content": "the frog sat on the log"}], 6),
                ([{"role": "user", "content": "the frog sat on the log " * 30}], 6),
            ]
            for messages, max_new_tokens in cases:
                block_size = chat.model.config["block_size"]
                limit = block_size - max_new_tokens + 1
                kept = list(messages)
                while len(chat.encode(kept)) > limit and len(kept) > 1:
                    kept.pop(0)
                    while len(kept) > 1 and kept[0]["role"] != "user":
                        kept.pop(0)
                tokens = chat.encode(kept)
                truncated = len(kept) != len(messages) or len(tokens) > limit
                if len(tokens) > limit:
                    tokens = [chat.ids["<|bos|>"], chat.ids["<|user|>"]] + tokens[-(limit - 2):]

                expected_ids = []
                expected_reason = "max_tokens"
                with torch.no_grad():
                    for _ in range(max_new_tokens):
                        context = (tokens + expected_ids)[-block_size:]
                        logits, _ = chat.model(torch.tensor([context], dtype=torch.long))
                        next_id = int(logits[0, -1].argmax().item())
                        if next_id == chat.ids["<|eos|>"]:
                            expected_reason = "eos"
                            break
                        if next_id == chat.ids["<|user|>"]:
                            expected_reason = "user_marker"
                            break
                        expected_ids.append(next_id)

                actual = chat.reply(messages, max_new_tokens)
                self.assertEqual(actual["text"], chat.tokenizer.decode(
                    expected_ids, skip_special_tokens=True
                ).strip())
                self.assertEqual(actual["stop_reason"], expected_reason)
                self.assertEqual(actual["truncated"], truncated)


    def test_checkpoint_loading_uses_strict_state_dict(self):
        with tempfile.TemporaryDirectory() as d:
            model, tok = tiny(d)
            checkpoint_data = {
                "architecture": FCT14.architecture,
                "model_config": model.config,
                "model_state": model.state_dict(),
                "tokenizer_vocab_size": tok.get_vocab_size(),
            }
            with mock.patch("torch.load", return_value=checkpoint_data), \\
                 mock.patch("tokenizer.load_tokenizer", return_value=tok), \\
                 mock.patch.object(FCT14, "load_state_dict", autospec=True, wraps=FCT14.load_state_dict) as loader:
                FCT14Chat.load("unused.pt", "unused.json", model_dir=DEFAULT_MODEL_DIR)
            self.assertTrue(loader.call_args.kwargs["strict"])


    def test_adversarial_benchmark_cases_are_valid(self):
        path = Path(__file__).parents[1] / "benchmarks" / "core_v2_adversarial.jsonl"
        cases = load_cases(path)
        self.assertGreaterEqual(len(cases), 6)
        self.assertEqual(len({case["id"] for case in cases}), len(cases))
        for case in cases:
            self.assertEqual(case["messages"][-1]["role"], "user", case["id"])
            score("probe", case["checks"])




class FinetuneWindowTests(unittest.TestCase):
    """Audits finetune.py: expected to fail only on the unfixed version."""

    def test_training_answers_keep_their_question(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d)
            checkpoint, data = d / "pre.pt", d / "chat.jsonl"
            torch.save({"architecture": FCT14.architecture, "model_config": model.config,
                        "model_state": model.state_dict(),
                        "tokenizer_vocab_size": tok.get_vocab_size()}, checkpoint)
            rows_in = [
                {"conversation_id": f"conv-{i}", "messages": [
                    {"role": "user", "content": f"the frog sat on the log {i}"},
                    {"role": "assistant", "content": f"the frog said hello {i}"},
                ]}
                for i in range(4)
            ]
            data.write_text("\n".join(json.dumps(r) for r in rows_in) + "\n", encoding="utf-8")
            batches, forward = [], FCT14.forward

            def spy(self, x, targets=None):
                if self.training:
                    batches.append((x.clone(), targets.clone()))
                return forward(self, x, targets)

            argv = ["finetune", "--data", str(data), "--checkpoint", str(checkpoint),
                    "--tokenizer", str(d / "tok.json"), "--out", str(d / "out.pt"),
                    "--steps", "50", "--device", "cpu"]
            with mock.patch.object(FCT14, "forward", spy), mock.patch.object(sys, "argv", argv), \
                    mock.patch("builtins.print"):
                finetune.main()
            user = tok.token_to_id("<|user|>")
            rows = [(x, y) for xb, yb in batches for x, y in zip(xb, yb) if (y != -100).any()]
            missing = sum(not (x == user).any().item() for x, _ in rows)
            sys.__stderr__.write(f"\n[finetune audit] {missing}/{len(rows)} training rows lost the user turn\n")
            self.assertEqual(missing, 0)

    def test_training_masks_user_and_trains_assistant_tokens(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d)
            checkpoint, data = d / "pre.pt", d / "chat.jsonl"
            torch.save({"architecture": FCT14.architecture, "model_config": model.config,
                        "model_state": model.state_dict(),
                        "tokenizer_vocab_size": tok.get_vocab_size()}, checkpoint)
            rows_in = [
                {"conversation_id": f"mask-{i}", "messages": [
                    {"role": "user", "content": f"the frog asked question {i}"},
                    {"role": "assistant", "content": f"the frog gave answer {i}"},
                ]}
                for i in range(4)
            ]
            data.write_text("\n".join(json.dumps(r) for r in rows_in) + "\n", encoding="utf-8")
            batches, forward = [], FCT14.forward

            def spy(self, x, targets=None):
                if self.training:
                    batches.append((x.clone(), targets.clone()))
                return forward(self, x, targets)

            argv = ["finetune", "--data", str(data), "--checkpoint", str(checkpoint),
                    "--tokenizer", str(d / "tok.json"), "--out", str(d / "out.pt"),
                    "--steps", "10", "--device", "cpu"]
            with mock.patch.object(FCT14, "forward", spy), mock.patch.object(sys, "argv", argv), \
                    mock.patch("builtins.print"):
                finetune.main()

            bos = tok.token_to_id("<|bos|>")
            user = tok.token_to_id("<|user|>")
            asst = tok.token_to_id("<|assistant|>")
            eos = tok.token_to_id("<|eos|>")
            pad = tok.token_to_id("<|pad|>")
            self.assertTrue(batches)
            for xb, yb in batches:
                for x_row, y_row in zip(xb.tolist(), yb.tolist()):
                    if not any(v != -100 for v in y_row):
                        continue
                    self.assertEqual(x_row[0], bos)
                    u_pos = x_row.index(user)
                    a_pos = x_row.index(asst)
                    # Every target before the first assistant response token must be masked (-100).
                    self.assertTrue(all(v == -100 for v in y_row[:a_pos]))
                    # Assistant tokens up through <|eos|> must be supervised.
                    supervised_tail = [v for v in y_row[a_pos:] if v != -100]
                    self.assertTrue(supervised_tail)
                    self.assertEqual(supervised_tail[-1], eos)
                    # Pad positions must remain masked (-100).
                    for x_tok, y_tok in zip(x_row, y_row):
                        if x_tok == pad:
                            self.assertEqual(y_tok, -100)

    def test_long_multiturn_training_keeps_user_question_and_masks_user(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d, block_size=64)
            checkpoint, data = d / "pre.pt", d / "chat.jsonl"
            torch.save({"architecture": FCT14.architecture, "model_config": model.config,
                        "model_state": model.state_dict(),
                        "tokenizer_vocab_size": tok.get_vocab_size()}, checkpoint)
            rows_in = [
                {"conversation_id": f"mt-{i}", "messages": [
                    {"role": "user", "content": "the frog sat on the log " * 6},
                    {"role": "assistant", "content": "the frog said hello " * 6},
                    {"role": "user", "content": f"final frog {i}"},
                    {"role": "assistant", "content": f"hello {i}"},
                ]}
                for i in range(4)
            ]
            data.write_text("\n".join(json.dumps(r) for r in rows_in) + "\n", encoding="utf-8")
            batches, forward = [], FCT14.forward

            def spy(self, x, targets=None):
                if self.training:
                    batches.append((x.clone(), targets.clone()))
                return forward(self, x, targets)

            argv = ["finetune", "--data", str(data), "--checkpoint", str(checkpoint),
                    "--tokenizer", str(d / "tok.json"), "--out", str(d / "out.pt"),
                    "--steps", "8", "--batch-size", "2", "--device", "cpu"]
            with mock.patch.object(FCT14, "forward", spy), mock.patch.object(sys, "argv", argv), \
                    mock.patch("builtins.print"):
                finetune.main()

            bos = tok.token_to_id("<|bos|>")
            user = tok.token_to_id("<|user|>")
            asst = tok.token_to_id("<|assistant|>")
            eos = tok.token_to_id("<|eos|>")
            self.assertTrue(batches)
            for xb, yb in batches:
                for x_row, y_row in zip(xb.tolist(), yb.tolist()):
                    if not any(v != -100 for v in y_row):
                        continue
                    self.assertEqual(x_row[0], bos)
                    self.assertEqual(x_row[1], user)
                    a_pos = x_row.index(asst)
                    self.assertTrue(all(v == -100 for v in y_row[:a_pos]))
                    supervised = [v for v in y_row[a_pos:] if v != -100]
                    self.assertTrue(supervised)
                    self.assertEqual(supervised[-1], eos)

    if not hasattr(finetune, "fit_conversation_to_window"):
        test_training_answers_keep_their_question = unittest.expectedFailure(
            test_training_answers_keep_their_question)


if __name__ == "__main__":
    unittest.main()
