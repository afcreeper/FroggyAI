"""Score an FCT 1.4 checkpoint on a benchmark file.

    python -m evaluation.run --checkpoint X.pt --tokenizer tokenizer.json \
        --train-data conversations.jsonl --report report.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from evaluation.scoring import score

DEFAULT_BENCHMARK = Path(__file__).parent / "benchmarks" / "core_v1.jsonl"


def normalize(text: str) -> str:
    return " ".join("".join(c if c.isalnum() else " " for c in text.lower()).split())


def load_cases(path: Path) -> list[dict]:
    cases = [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]
    ids = [case["id"] for case in cases]
    if not cases or len(ids) != len(set(ids)):
        raise ValueError("Benchmark needs cases with unique ids")
    return cases


def training_prompts(path: Path) -> set[str]:
    """User turns found in a chat training file (both FCT JSONL layouts)."""
    found = set()
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        item = json.loads(line)
        if "messages" in item:
            found |= {normalize(m["content"]) for m in item["messages"] if m["role"] == "user"}
        else:
            text = item["prompt"].strip()
            if text.startswith("User:"):
                text = text[5:].removesuffix("FCT:")
            found.add(normalize(text))
    return found


def evaluate(chat, cases: list[dict], seen: set[str] | None = None, max_new_tokens: int = 64) -> dict:
    results = []
    for case in cases:
        final_prompt = normalize(case["messages"][-1]["content"])
        if seen and final_prompt in seen:
            results.append({"id": case["id"], "category": case["category"], "leaked": True})
            continue
        out = chat.reply(case["messages"], max_new_tokens)
        results.append({
            "id": case["id"], "category": case["category"], "group": case.get("group"),
            "leaked": False, "passed": score(out["text"], case["checks"]), **out,
        })
    scored = [r for r in results if not r["leaked"]]
    categories, groups = defaultdict(list), defaultdict(list)
    for r in scored:
        categories[r["category"]].append(r["passed"])
        if r["group"]:
            groups[r["group"]].append(r["passed"])
    sizes = defaultdict(int)
    for case in cases:
        if case.get("group"):
            sizes[case["group"]] += 1
    return {
        "total": len(scored),
        "passed": sum(r["passed"] for r in scored),
        "leaked_and_skipped": len(results) - len(scored),
        "stop_rate": sum(r["stopped"] for r in scored) / len(scored) if scored else None,
        "categories": {k: f"{sum(v)}/{len(v)}" for k, v in sorted(categories.items())},
        "truncated_count": sum(r["truncated"] for r in scored),
        "consistent_groups": {k: all(v) for k, v in sorted(groups.items()) if len(v) == sizes[k] > 1},
        "incomplete_groups": sorted(k for k, n in sizes.items() if len(groups.get(k, [])) != n or n < 2),
        "results": results,
    }


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--checkpoint", required=True)
    p.add_argument("--tokenizer", required=True)
    p.add_argument("--benchmark", type=Path, default=DEFAULT_BENCHMARK)
    p.add_argument("--train-data", type=Path, action="append", default=[])
    p.add_argument("--max-new-tokens", type=int, default=64)
    p.add_argument("--report", type=Path, default=None)
    a = p.parse_args(argv)

    from evaluation.adapter import FCT14Chat

    seen = set().union(*(training_prompts(path) for path in a.train_data))
    report = evaluate(FCT14Chat.load(a.checkpoint, a.tokenizer), load_cases(a.benchmark), seen, a.max_new_tokens)
    for key, path in (("checkpoint_sha256", a.checkpoint), ("tokenizer_sha256", a.tokenizer),
                      ("benchmark_sha256", a.benchmark)):
        report[key] = hashlib.sha256(Path(path).read_bytes()).hexdigest()
    report["leakage_checked"] = bool(a.train_data)
    if a.report:
        a.report.parent.mkdir(parents=True, exist_ok=True)
        a.report.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "results"}, indent=2))


if __name__ == "__main__":
    main()
