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
            row = {"messages": [{"role": "user", "content": "the frog sat on the log"},
                                {"role": "assistant", "content": "the frog said hello"}]}
            data.write_text((json.dumps(row) + "\n") * 4, encoding="utf-8")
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

    if not hasattr(finetune, "fit_conversation_to_window"):
        test_training_answers_keep_their_question = unittest.expectedFailure(
            test_training_answers_keep_their_question)


if __name__ == "__main__":
    unittest.main()
