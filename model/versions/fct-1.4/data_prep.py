"""Dataset preparation, quality checks, and credential screening for FCT 1.4.

Supports pretraining plain-text corpora and supervised JSONL conversation files
without introducing external dependencies. Secret scanning reports pattern names
and line numbers only; it never echoes matched values.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path
from typing import Iterable

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private_key_header", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("openai_style_key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_fine_grained_token", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    (
        "credential_assignment",
        re.compile(
            r"(?i)\b(?:api_key|secret_key|access_token|password|passwd)\s*[:=]\s*['\"]?[^\s'\"]{8,}"
        ),
    ),
)


def normalize_text(text: str) -> str:
    """Normalize line endings to LF while preserving indentation and code whitespace."""
    if not isinstance(text, str):
        raise TypeError("Expected a UTF-8 string.")
    return text.replace("\r\n", "\n").replace("\r", "\n")


def scan_for_secrets(text: str) -> list[dict[str, object]]:
    """Scan text for common credential patterns without returning secret values."""
    findings: list[dict[str, object]] = []
    for line_number, line in enumerate(text.splitlines(), 1):
        for name, pattern in SECRET_PATTERNS:
            if pattern.search(line):
                findings.append({"line": line_number, "pattern": name})
    return findings


def split_documents(text: str, separator: str = "\n\n") -> list[str]:
    """Split normalized text into non-empty documents using separator."""
    if not separator:
        raise ValueError("Document separator must be non-empty.")
    normalized = normalize_text(text)
    return [part.strip("\n") for part in normalized.split(separator) if part.strip()]


def deduplicate_documents(documents: Iterable[str]) -> tuple[list[str], int]:
    """Remove exact duplicate documents (by stripped SHA-256) preserving order."""
    seen: set[str] = set()
    unique: list[str] = []
    removed = 0
    for doc in documents:
        key = hashlib.sha256(doc.strip().encode("utf-8")).hexdigest()
        if key in seen:
            removed += 1
            continue
        seen.add(key)
        unique.append(doc)
    return unique, removed


def check_split_overlap(
    train_docs: Iterable[str],
    val_docs: Iterable[str],
    test_docs: Iterable[str],
) -> dict[str, int]:
    """Count exact normalized document duplicates across train/val/test partitions."""
    def digests(docs: Iterable[str]) -> set[str]:
        return {
            hashlib.sha256(doc.strip().encode("utf-8")).hexdigest()
            for doc in docs
            if doc.strip()
        }

    train_set = digests(train_docs)
    val_set = digests(val_docs)
    test_set = digests(test_docs)
    return {
        "train_val_overlap": len(train_set & val_set),
        "train_test_overlap": len(train_set & test_set),
        "val_test_overlap": len(val_set & test_set),
    }


def analyze_corpus(text: str, *, separator: str = "\n\n") -> dict[str, object]:
    """Compute basic quality metrics and credential scan counts for a corpus."""
    normalized = normalize_text(text)
    docs = split_documents(normalized, separator=separator)
    unique_docs, duplicate_count = deduplicate_documents(docs)
    lengths = [len(doc.encode("utf-8")) for doc in docs]
    secret_findings = scan_for_secrets(normalized)
    pattern_counts = Counter(str(item["pattern"]) for item in secret_findings)
    return {
        "bytes": len(normalized.encode("utf-8")),
        "characters": len(normalized),
        "lines": normalized.count("\n") + (1 if normalized else 0),
        "documents": len(docs),
        "unique_documents": len(unique_docs),
        "duplicate_documents": duplicate_count,
        "duplicate_rate": round(duplicate_count / len(docs), 4) if docs else 0.0,
        "min_doc_bytes": min(lengths) if lengths else 0,
        "max_doc_bytes": max(lengths) if lengths else 0,
        "mean_doc_bytes": round(sum(lengths) / len(lengths), 2) if lengths else 0.0,
        "secret_finding_count": len(secret_findings),
        "secret_patterns": dict(pattern_counts),
    }


def convert_legacy_prompt_response_row(row: dict) -> dict:
    """Convert a legacy {"prompt": ..., "response": ...} JSON object to FCT 1.4 messages."""
    prompt = row.get("prompt")
    response = row.get("response")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("Legacy row requires non-empty string field 'prompt'.")
    if not isinstance(response, str) or not response.strip():
        raise ValueError("Legacy row requires non-empty string field 'response'.")

    user_text = prompt.strip()
    # Strip trailing FCT label markers when converting legacy single-turn rows.
    if user_text.startswith("User:"):
        user_text = user_text[len("User:"):].strip()
    if user_text.endswith("\nFCT:"):
        user_text = user_text[:-len("\nFCT:")].strip()
    elif user_text.endswith("FCT:"):
        user_text = user_text[:-len("FCT:")].strip()
    if not user_text:
        raise ValueError("Converted user prompt is empty.")

    converted: dict[str, object] = {
        "messages": [
            {"role": "user", "content": user_text},
            {"role": "assistant", "content": response.strip()},
        ]
    }
    if isinstance(row.get("conversation_id"), str) and row["conversation_id"].strip():
        converted["conversation_id"] = row["conversation_id"].strip()
    return converted


def validate_and_deduplicate_jsonl(
    source_path: Path,
    *,
    output_path: Path | None = None,
    convert_legacy: bool = False,
) -> dict[str, object]:
    """Validate an instruction JSONL dataset, deduplicate exact chats, and scan secrets."""
    seen_hashes: set[str] = set()
    kept_rows: list[dict] = []
    duplicate_count = 0
    converted_count = 0
    empty_lines = 0
    secret_findings: list[dict[str, object]] = []
    role_warnings = 0

    with source_path.open(encoding="utf-8") as handle:
        for line_number, raw_line in enumerate(handle, 1):
            if not raw_line.strip():
                empty_lines += 1
                continue
            try:
                item = json.loads(raw_line)
                if not isinstance(item, dict):
                    raise ValueError("row must be a JSON object")
                if "messages" not in item:
                    if convert_legacy and "prompt" in item and "response" in item:
                        item = convert_legacy_prompt_response_row(item)
                        converted_count += 1
                    else:
                        raise ValueError("row is missing 'messages' array")
                messages = item["messages"]
                if not isinstance(messages, list) or not messages:
                    raise ValueError("messages must be a non-empty list")

                normalized_messages = []
                saw_user = False
                has_assistant = False
                for msg in messages:
                    if not isinstance(msg, dict):
                        raise ValueError("each message must be a JSON object")
                    role = msg.get("role")
                    content = msg.get("content")
                    if role not in ("user", "assistant"):
                        raise ValueError(f"unsupported role {role!r}; only user and assistant are supported")
                    if not isinstance(content, str) or not content.strip():
                        raise ValueError("message content must be non-empty text")
                    clean_content = normalize_text(content)
                    if role == "user":
                        saw_user = True
                    elif role == "assistant":
                        has_assistant = True
                        if not saw_user:
                            role_warnings += 1
                    findings = scan_for_secrets(clean_content)
                    for finding in findings:
                        secret_findings.append({"line": line_number, **finding})
                    normalized_messages.append({"role": role, "content": clean_content})
                if not has_assistant:
                    raise ValueError("conversation has no assistant message to supervise")
            except (TypeError, ValueError, json.JSONDecodeError) as exc:
                raise ValueError(f"Invalid JSONL row at line {line_number}: {exc}") from exc

            canonical = json.dumps(normalized_messages, ensure_ascii=False, sort_keys=True)
            digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            if digest in seen_hashes:
                duplicate_count += 1
                continue
            seen_hashes.add(digest)
            record: dict[str, object] = {"messages": normalized_messages}
            if isinstance(item.get("conversation_id"), str) and item["conversation_id"].strip():
                record["conversation_id"] = item["conversation_id"].strip()
            kept_rows.append(record)

    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        with output_path.open("w", encoding="utf-8") as out:
            for row in kept_rows:
                out.write(json.dumps(row, ensure_ascii=False) + "\n")

    return {
        "source": str(source_path),
        "kept_conversations": len(kept_rows),
        "duplicates_removed": duplicate_count,
        "legacy_rows_converted": converted_count,
        "empty_lines_skipped": empty_lines,
        "assistant_without_prior_user": role_warnings,
        "secret_finding_count": len(secret_findings),
        "secret_findings_sample": secret_findings[:10],
    }


def parse_args():
    parser = argparse.ArgumentParser(
        description="Inspect, clean, deduplicate, and screen FCT 1.4 datasets."
    )
    parser.add_argument("--mode", choices=["corpus", "jsonl"], required=True)
    parser.add_argument("--input", required=True, help="UTF-8 text corpus or JSONL file")
    parser.add_argument("--output", default=None, help="Optional cleaned output path")
    parser.add_argument("--separator", default="\n\n", help="Document separator for corpus mode")
    parser.add_argument("--deduplicate", action="store_true", help="Remove exact duplicate documents")
    parser.add_argument(
        "--convert-legacy",
        action="store_true",
        help="Convert legacy prompt/response rows to messages format in jsonl mode",
    )
    parser.add_argument("--report", default=None, help="Optional JSON report output path")
    return parser.parse_args()


def main():
    args = parse_args()
    source = Path(args.input)
    if not source.is_file():
        raise SystemExit(f"Input file not found: {source}")

    if args.mode == "corpus":
        text = normalize_text(source.read_bytes().decode("utf-8"))
        report = analyze_corpus(text, separator=args.separator)
        if args.output:
            docs = split_documents(text, separator=args.separator)
            if args.deduplicate:
                docs, _ = deduplicate_documents(docs)
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(args.separator.join(docs) + ("\n" if docs else ""), encoding="utf-8")
            report["output"] = str(out_path)
    else:
        report = validate_and_deduplicate_jsonl(
            source,
            output_path=Path(args.output) if args.output else None,
            convert_legacy=args.convert_legacy,
        )
        if args.output:
            report["output"] = args.output

    serialized = json.dumps(report, indent=2)
    if args.report:
        report_path = Path(args.report)
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(serialized + "\n", encoding="utf-8")
    print(serialized)


if __name__ == "__main__":
    main()
