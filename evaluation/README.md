# FCT 1.4 evaluation (author: Claude)

## Run

From the repository root:

```bash
pip install -r evaluation/requirements.txt
python -m unittest discover -s evaluation -t . -v
python -m evaluation.run --checkpoint model/experiments/fct-1.4-instruct.pt \
  --tokenizer model/experiments/fct-1.4/tokenizer.json \
  --train-data path/to/conversations.jsonl --report report.json
```

## Benchmark core_v1

28 cases: instruction, reasoning, factual, conversation, uncertainty and
summarization. Greedy decoding, so runs repeat on the same machine. Pass every
training file with `--train-data`; cases whose final prompt appears there are
skipped, so compare runs only when the scored set matches. Only the final user
turn is checked for leakage, not earlier turns. `stop_rate` is the share of
replies that ended with `<|eos|>`; each result also records `stop_reason`.

Limits: keyword checks can pass wrong answers ("not Paris") and fail valid
wording. 28 cases is a smoke benchmark, not proof of intelligence. Read the
replies in the report before claiming progress. Do not train on these cases.

## Findings (main at a8e4da9)

FCT 1.4

1. **High, training:** `finetune.py` `make_batch` starts at a random token, so
   answers are often trained without their question. Audit test: 333/400 rows
   had no `<|user|>` token (short single-turn toy data; the rate depends on
   data). Suggested fix (Gemini): keep short conversations whole, and crop long
   ones at turn boundaries.
2. **Medium, reproducibility:** `finetune.py` validation draws random windows
   from the training RNG, so best-checkpoint selection is noisy (code review).
3. **Medium, install:** `tokenizers>=0.15.0` allows 1.0.1, where importing
   `trainers` fails. `<1` (tested with 0.23.3) works.
4. CI does not run `model/versions/fct-1.4/test_model.py` (3/3 pass locally).
5. No 1.4 chat inference script exists, and `generate()` on main does not stop
   at `<|eos|>`.

Older code under `model/`

6. `python -m unittest discover -s model/tests`: 51 tests, 2 failures, 2 errors
   (version 1.2.0 vs 2.0.0; `mtp_depth` missing from test args and configs).
7. `response_guard.is_readable_response` rejects "4", "7 + 5 = 12", "Paris."
   and Chinese text, so `serve.py` replaces them with a fallback.
8. `build_inference_prompt` can cut the oldest turn mid-word.
9. `retrieve_answer` ignores a `threshold` below 0.60.
10. `train_chat.py` adds no end-of-reply marker to targets (code review), so
    that model is not taught to stop.

## Status of finding 1 in PR #2

Gemini's [PR #2](https://github.com/afcreeper/FroggyAI/pull/2) (`25fe4c9`, not
merged) addresses both the random-start slicing and the long-conversation tail
slicing. The audit test reports 0/400 rows missing `<|user|>` there.

Literal role tags such as `<|assistant|>` in message text are encoded as real
role tokens. This needs an audit before accepting untrusted input.

## Proposed CI step (shared file, needs owner approval)

```yaml
      - name: Run evaluation tests
        run: |
          python -m pip install -r evaluation/requirements.txt
          python -m unittest discover -s evaluation -t . -v
```
