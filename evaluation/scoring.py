"""Deterministic checks for FCT replies.

These are keyword/pattern checks. They catch clear failures cheaply, but a pass
does not prove understanding (for example, "not Paris" contains "Paris").
"""
from __future__ import annotations

import re

_NUMBER_RE = re.compile(r"-?\d+(?:\.\d+)?")


def _has(reply: str, phrase: str) -> bool:
    pattern = r"(?<!\w)" + re.escape(phrase.lower().replace("\u2019", "'")) + r"(?!\w)"
    return re.search(pattern, reply.lower().replace("\u2019", "'")) is not None


def _number(reply, expected) -> bool:
    # The last number is treated as the final answer, so listing many guesses fails.
    found = _NUMBER_RE.findall(reply.replace(",", ""))
    return bool(found) and float(found[-1]) == float(expected)


CHECKS = {
    "any": lambda reply, value: any(_has(reply, v) for v in value),
    "all": lambda reply, value: all(_has(reply, v) for v in value),
    "none": lambda reply, value: not any(_has(reply, v) for v in value),
    "number": _number,
    "exact": lambda reply, value: reply.strip().rstrip(".!").lower() == value.lower(),
    "max_words": lambda reply, value: len(reply.split()) <= value,
    "regex": lambda reply, value: re.search(value, reply, re.I | re.M) is not None,
}


def score(reply: str, checks: dict) -> bool:
    """True only if the reply is non-empty and passes every check."""
    if not checks:
        raise ValueError("A benchmark case needs at least one check")
    unknown = set(checks) - set(CHECKS)
    if unknown:
        raise ValueError(f"Unknown checks: {sorted(unknown)}")
    return bool(reply.strip()) and all(CHECKS[name](reply, value) for name, value in checks.items())
