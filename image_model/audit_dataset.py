"""Comprehensive dataset audit tool for FroggyImage (pure Pillow + stdlib).

Checks:
  - Image readability/truncation, dimensions, aspect ratios
  - Caption presence, UTF-8 validity, empty/overlong (>128 UTF-8 bytes), length distribution
  - Exact duplicates (SHA-256) and perceptual near-duplicates (64-bit dHash, Hamming <= max_hamming)
  - Provenance manifest completeness (`dataset-manifest.json`)
  - Train/val split leakage (both exact SHA-256 and near-duplicate dHash cross-split checks)
  - Top caption word / category balance distribution
"""
import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

from PIL import Image, UnidentifiedImageError

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
STOPWORDS = {
    "a", "an", "and", "at", "by", "for", "from", "in", "of", "on", "or",
    "the", "to", "with", "no", "is", "it", "as", "into",
}


def compute_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def compute_dhash(image, hash_size=8):
    """64-bit difference hash for perceptual near-duplicate detection."""
    gray = image.convert("L").resize((hash_size + 1, hash_size), Image.Resampling.BILINEAR)
    pixels = list(gray.get_flattened_data() if hasattr(gray, "get_flattened_data") else gray.getdata())
    bits = 0
    for row in range(hash_size):
        offset = row * (hash_size + 1)
        for col in range(hash_size):
            bits = (bits << 1) | (1 if pixels[offset + col] > pixels[offset + col + 1] else 0)
    return bits


def hamming_distance(a, b):
    return (a ^ b).bit_count()


def audit_dataset(dataset_dir, split_file=None, max_hamming=4):
    root = Path(dataset_dir).resolve()
    if not root.is_dir():
        raise FileNotFoundError(f"Dataset directory does not exist: {root}")

    images = sorted(
        p for p in root.rglob("*")
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
    )
    if not images:
        raise RuntimeError(f"No supported images found under {root}")

    corrupted = []
    caption_lengths = []
    missing_captions = 0
    empty_captions = 0
    invalid_utf8 = []
    overlong_captions = 0
    extreme_aspect = []
    dimensions = Counter()
    word_counts = Counter()

    hashes = {}
    dhashes = {}
    exact_duplicates = []

    for path in images:
        rel = path.relative_to(root).as_posix()
        cap_path = path.with_suffix(".txt")
        if not cap_path.exists():
            missing_captions += 1
        else:
            try:
                caption = cap_path.read_text(encoding="utf-8").strip()
                if not caption:
                    empty_captions += 1
                else:
                    byte_len = len(caption.encode("utf-8"))
                    caption_lengths.append(byte_len)
                    if byte_len > 128:
                        overlong_captions += 1
                    for word in re.findall(r"[a-z]{3,}", caption.lower()):
                        if word not in STOPWORDS:
                            word_counts[word] += 1
            except (UnicodeDecodeError, OSError) as err:
                invalid_utf8.append({"path": rel, "error": str(err)})

        try:
            with Image.open(path) as img:
                img.verify()
            with Image.open(path) as img:
                img.load()
                dimensions[f"{img.width}x{img.height}"] += 1
                if max(img.width / img.height, img.height / img.width) > 3.0:
                    extreme_aspect.append(rel)
                dhash = compute_dhash(img)
            sha = compute_sha256(path)
            if sha in hashes:
                exact_duplicates.append([hashes[sha], rel])
            else:
                hashes[sha] = rel
            dhashes[rel] = dhash
        except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as err:
            corrupted.append({"path": rel, "error": str(err)})

    # Pairwise near-duplicate detection (bounded for safety on huge datasets).
    near_duplicates = []
    items = list(dhashes.items())
    if len(items) <= 2000:
        for i in range(len(items)):
            rel_a, ha = items[i]
            for j in range(i + 1, len(items)):
                rel_b, hb = items[j]
                dist = hamming_distance(ha, hb)
                if dist <= max_hamming:
                    near_duplicates.append({"pair": [rel_a, rel_b], "hamming": dist})

    # Provenance summary.
    manifest_path = root / "dataset-manifest.json"
    provenance_summary = {"present": manifest_path.is_file(), "licenses": {}, "recorded": 0}
    if manifest_path.is_file():
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        entries = payload.get("images", []) if isinstance(payload, dict) else []
        provenance_summary["recorded"] = len(entries)
        lic_counter = Counter(e.get("license", "unspecified") for e in entries if isinstance(e, dict))
        provenance_summary["licenses"] = dict(lic_counter)

    # Split leakage check (exact SHA-256 and near-duplicate dHash).
    leakage = {"checked": False, "exact_overlap": [], "near_duplicate_overlap": []}
    split_candidate = Path(split_file) if split_file else root / "splits.json"
    if split_candidate.is_file():
        leakage["checked"] = True
        splits = json.loads(split_candidate.read_text(encoding="utf-8"))
        train_rels = {
            Path(p).resolve().relative_to(root).as_posix()
            for p in splits.get("train", [])
            if Path(p).resolve().is_relative_to(root)
        }
        val_rels = {
            Path(p).resolve().relative_to(root).as_posix()
            for p in splits.get("val", [])
            if Path(p).resolve().is_relative_to(root)
        }
        leakage["exact_overlap"] = sorted(train_rels & val_rels)
        for tr in sorted(train_rels):
            if tr not in dhashes:
                continue
            for va in sorted(val_rels):
                if va not in dhashes:
                    continue
                dist = hamming_distance(dhashes[tr], dhashes[va])
                if dist <= max_hamming:
                    leakage["near_duplicate_overlap"].append({"train": tr, "val": va, "hamming": dist})

    sorted_lens = sorted(caption_lengths)
    caption_stats = {
        "count": len(sorted_lens),
        "missing": missing_captions,
        "empty": empty_captions,
        "invalid_utf8": len(invalid_utf8),
        "overlong_gt_128_bytes": overlong_captions,
        "min_bytes": sorted_lens[0] if sorted_lens else 0,
        "median_bytes": sorted_lens[len(sorted_lens) // 2] if sorted_lens else 0,
        "mean_bytes": round(sum(sorted_lens) / len(sorted_lens), 2) if sorted_lens else 0.0,
        "max_bytes": sorted_lens[-1] if sorted_lens else 0,
    }

    report = {
        "dataset": str(root),
        "total_images": len(images),
        "corrupted": corrupted,
        "extreme_aspect_ratio": extreme_aspect,
        "dimensions": dict(dimensions),
        "exact_duplicate_pairs": exact_duplicates,
        "near_duplicate_pairs": near_duplicates[:100],
        "near_duplicate_count": len(near_duplicates),
        "max_hamming": max_hamming,
        "caption_stats": caption_stats,
        "top_terms": dict(word_counts.most_common(25)),
        "provenance": provenance_summary,
        "split_leakage": leakage,
    }
    return report


def main():
    parser = argparse.ArgumentParser(description="Audit a prepared FroggyImage dataset.")
    parser.add_argument("--data", required=True)
    parser.add_argument("--split-file", default=None)
    parser.add_argument("--max-hamming", type=int, default=4)
    parser.add_argument("--output", default=None)
    args = parser.parse_args()

    report = audit_dataset(args.data, split_file=args.split_file, max_hamming=args.max_hamming)
    text = json.dumps(report, indent=2) + "\n"
    if args.output:
        out = Path(args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
        print(f"Saved audit report: {out}")
    else:
        print(text, end="")


if __name__ == "__main__":
    main()
