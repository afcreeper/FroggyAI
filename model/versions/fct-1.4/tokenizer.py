"""Train, validate, fingerprint, and inspect the versioned BPE tokenizer for FCT 1.4.

Preserves the original SPECIAL_TOKENS order and ByteLevel BPE layout so newly
trained tokenizers remain format-compatible with FCT 1.4.1 checkpoints while
adding SHA-256 fingerprinting, special-token verification, and quality metrics.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Iterable

from tokenizers import Tokenizer, decoders, models, pre_tokenizers, processors

SPECIAL_TOKENS = ["<|pad|>", "<|unk|>", "<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>"]
TOKENIZER_FORMAT = "bpe-bytelevel-v1"


def special_token_ids(tokenizer: Tokenizer) -> dict[str, int]:
    """Return the ID mapping for every required FCT 1.4 special token."""
    mapping: dict[str, int] = {}
    missing: list[str] = []
    for token in SPECIAL_TOKENS:
        token_id = tokenizer.token_to_id(token)
        if token_id is None:
            missing.append(token)
        else:
            mapping[token] = int(token_id)
    if missing:
        raise ValueError(f"Tokenizer is missing required FCT 1.4 special tokens: {', '.join(missing)}")
    if len(set(mapping.values())) != len(mapping):
        raise ValueError("Tokenizer maps multiple FCT 1.4 special tokens to the same ID.")
    return mapping


def validate_tokenizer(tokenizer: Tokenizer) -> dict[str, int]:
    """Verify required special tokens and minimum byte-level vocabulary size."""
    mapping = special_token_ids(tokenizer)
    minimum_vocab = len(SPECIAL_TOKENS) + 256
    vocab_size = tokenizer.get_vocab_size()
    if vocab_size < minimum_vocab:
        raise ValueError(
            f"Tokenizer vocab_size ({vocab_size}) is smaller than required minimum ({minimum_vocab})."
        )
    for token, expected_id in mapping.items():
        encoded = tokenizer.encode(token, add_special_tokens=False).ids
        if encoded != [expected_id]:
            raise ValueError(
                f"Special token {token!r} did not encode to a single ID {expected_id}: got {encoded}"
            )
    return mapping


def tokenizer_fingerprint(path: str | Path) -> str:
    """Compute a stable SHA-256 hex digest of a saved tokenizer JSON file."""
    target = Path(path)
    if not target.is_file():
        raise FileNotFoundError(target)
    return hashlib.sha256(target.read_bytes()).hexdigest()


def verify_tokenizer_matches_checkpoint(
    tokenizer: Tokenizer,
    tokenizer_path: str | Path,
    checkpoint: dict,
    *,
    warn_fn=None,
) -> dict[str, int]:
    """Check tokenizer compatibility against checkpoint metadata.

    Enforces exact vocab size match always, and exact SHA-256 and special-token
    ID mapping match whenever those fields are present in the checkpoint.
    Older FCT 1.4.1 checkpoints lacking fingerprint metadata emit a warning.
    """
    mapping = validate_tokenizer(tokenizer)
    expected_vocab = checkpoint.get("tokenizer_vocab_size")
    if expected_vocab != tokenizer.get_vocab_size():
        raise ValueError(
            f"Tokenizer vocabulary size ({tokenizer.get_vocab_size()}) does not match "
            f"checkpoint ({expected_vocab})."
        )

    expected_sha = checkpoint.get("tokenizer_sha256")
    actual_sha = tokenizer_fingerprint(tokenizer_path)
    if expected_sha is not None:
        if expected_sha != actual_sha:
            raise ValueError(
                "Tokenizer SHA-256 does not match checkpoint: "
                f"expected {expected_sha[:12]}..., got {actual_sha[:12]}..."
            )
    elif warn_fn is not None:
        warn_fn(
            "WARNING: Checkpoint lacks tokenizer_sha256 metadata (legacy FCT 1.4.1 format); "
            "verified vocab_size and special tokens only."
        )

    expected_special = checkpoint.get("tokenizer_special_tokens")
    if expected_special is not None and expected_special != mapping:
        raise ValueError(
            "Tokenizer special-token ID mapping does not match checkpoint: "
            f"expected {expected_special}, got {mapping}"
        )

    return mapping


def train_tokenizer(
    corpus_path: str,
    output_path: str,
    vocab_size: int = 16000,
    *,
    min_frequency: int = 2,
) -> Tokenizer:
    """Train a ByteLevel BPE tokenizer on a UTF-8 corpus file."""
    source = Path(corpus_path)
    if not source.is_file():
        raise FileNotFoundError(source)
    raw = source.read_bytes()
    text = raw.decode("utf-8")
    if not text.strip():
        raise ValueError("Tokenizer training corpus must contain non-empty UTF-8 text.")

    minimum_vocab = len(SPECIAL_TOKENS) + 256
    if vocab_size < minimum_vocab:
        raise ValueError(
            f"vocab_size must be at least {minimum_vocab} for all byte values and special tokens"
        )
    if min_frequency < 1:
        raise ValueError("min_frequency must be at least 1")

    try:
        from tokenizers import trainers
    except ImportError as exc:
        raise RuntimeError(
            "The installed 'tokenizers' package does not expose 'trainers' "
            "(default tokenizers>=1.0 wheels omit training). Install "
            "'tokenizers>=0.15.0,<1.0' to train FCT 1.4 tokenizers."
        ) from exc

    tokenizer = Tokenizer(models.BPE(unk_token="<|unk|>"))
    tokenizer.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    tokenizer.decoder = decoders.ByteLevel()
    trainer = trainers.BpeTrainer(
        vocab_size=vocab_size,
        min_frequency=min_frequency,
        special_tokens=SPECIAL_TOKENS,
        initial_alphabet=pre_tokenizers.ByteLevel.alphabet(),
    )
    tokenizer.train([str(source)], trainer)
    tokenizer.post_processor = processors.TemplateProcessing(
        single="<|bos|> $A <|eos|>",
        pair="<|bos|> $A <|eos|> $B:1 <|eos|>",
        special_tokens=[
            ("<|bos|>", tokenizer.token_to_id("<|bos|>")),
            ("<|eos|>", tokenizer.token_to_id("<|eos|>")),
        ],
    )
    validate_tokenizer(tokenizer)
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    tokenizer.save(output_path)
    return tokenizer


def load_tokenizer(path: str, *, validate: bool = True) -> Tokenizer:
    """Load a saved tokenizer JSON file and optionally validate FCT 1.4 invariants."""
    target = Path(path)
    if not target.is_file():
        raise FileNotFoundError(target)
    tokenizer = Tokenizer.from_file(str(target))
    if validate:
        validate_tokenizer(tokenizer)
    return tokenizer


def inspect_tokenizer_quality(tokenizer: Tokenizer, samples: Iterable[str]) -> dict:
    """Measure tokenizer compression, unk rate, and round-trip fidelity on sample texts."""
    unk_id = tokenizer.token_to_id("<|unk|>")
    total_bytes = 0
    total_chars = 0
    total_tokens = 0
    unk_tokens = 0
    roundtrip_exact = 0
    sample_count = 0

    for text in samples:
        sample_count += 1
        encoded = tokenizer.encode(text, add_special_tokens=False)
        decoded = tokenizer.decode(encoded.ids, skip_special_tokens=False)
        total_bytes += len(text.encode("utf-8"))
        total_chars += len(text)
        total_tokens += len(encoded.ids)
        if unk_id is not None:
            unk_tokens += sum(1 for token_id in encoded.ids if token_id == unk_id)
        if decoded == text:
            roundtrip_exact += 1

    bytes_per_token = (total_bytes / total_tokens) if total_tokens else 0.0
    chars_per_token = (total_chars / total_tokens) if total_tokens else 0.0
    unk_rate = (unk_tokens / total_tokens) if total_tokens else 0.0
    roundtrip_rate = (roundtrip_exact / sample_count) if sample_count else 0.0

    return {
        "vocab_size": tokenizer.get_vocab_size(),
        "samples": sample_count,
        "total_bytes": total_bytes,
        "total_chars": total_chars,
        "total_tokens": total_tokens,
        "bytes_per_token": round(bytes_per_token, 4),
        "chars_per_token": round(chars_per_token, 4),
        "unk_tokens": unk_tokens,
        "unk_rate": round(unk_rate, 6),
        "roundtrip_exact": roundtrip_exact,
        "roundtrip_rate": round(roundtrip_rate, 4),
    }
