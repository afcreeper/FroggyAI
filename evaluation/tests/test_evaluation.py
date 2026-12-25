import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import torch

from evaluation.adapter import DEFAULT_MODEL_DIR, FCT14Chat
from evaluation.run import DEFAULT_BENCHMARK, evaluate, load_cases, main, training_prompts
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
        self.assertEqual(report["consistent_groups"], {})
        self.assertEqual(report["incomplete_groups"], ["add-7-5"])

    def test_bad_inputs_are_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            chat = FCT14Chat(*tiny(d))
            with self.assertRaises(ValueError):
                chat.reply([{"role": "user", "content": "frog"}], max_new_tokens=0)
            with self.assertRaises(ValueError):
                chat.encode([{"role": "system", "content": "frog"}])

    def test_cli_report_and_tokenizer_hash(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            model, tok = tiny(d)
            data = {"architecture": FCT14.architecture, "model_config": model.config,
                    "model_state": model.state_dict(), "tokenizer_vocab_size": tok.get_vocab_size()}
            torch.save(data, d / "m.pt")
            train = d / "train.jsonl"
            train.write_text(json.dumps({"prompt": "User: What is 7 plus 5?\nFCT:", "response": "12"}), encoding="utf-8")
            argv = ["--checkpoint", str(d / "m.pt"), "--tokenizer", str(d / "tok.json"), "--max-new-tokens", "2"]
            for extra, skipped in (([], 0), (["--train-data", str(train)], 1)):
                report = d / "nested" / "report.json"
                with mock.patch("builtins.print"), self.assertWarns(UserWarning):
                    main(argv + extra + ["--report", str(report)])
                saved = json.loads(report.read_text(encoding="utf-8"))
                self.assertEqual(saved["leaked_and_skipped"], skipped)
                self.assertIn("tokenizer_sha256", saved)
            torch.save({**data, "tokenizer_sha256": "0" * 64}, d / "bad.pt")
            with self.assertRaises(ValueError):
                FCT14Chat.load(str(d / "bad.pt"), str(d / "tok.json"))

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
