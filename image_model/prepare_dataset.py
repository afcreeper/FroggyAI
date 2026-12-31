"""Prepare, deduplicate, license-check, and deterministically split a FroggyImage dataset.

Supports two inputs:
  1. A folder of images with optional .txt caption sidecars (`--source-dir`).
  2. A JSON or JSONL manifest (`--manifest`) with objects containing:
       {
         "image": "rel/or/abs/path.png",
         "caption": "...",
         "license": "CC0-1.0",
         "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
         "source": "https://..."
       }

Produces (fully compatible with `validate_data.py --require-provenance` and `train.py --require-provenance`):
  - `images/` containing cleaned RGB PNGs + UTF-8 `.txt` captions
  - `dataset-manifest.json` with exact `{ "images": [{ "path", "source", "license", "license_url" }] }` schema
  - `splits.json` with deterministic, SHA-256-deduplicated, disjoint train/val file lists
  - `dataset-summary.json` summarizing counts, licenses, caption stats, and skipped items
"""
import argparse
import hashlib
import json
import random
from pathlib import Path

from PIL import Image, UnidentifiedImageError

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_manifest_entries(manifest_path):
    path = Path(manifest_path)
    base_dir = path.parent
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        raise ValueError(f"Manifest file is empty: {path}")
    if path.suffix.lower() == ".jsonl":
        items = [json.loads(line) for line in raw.splitlines() if line.strip()]
    else:
        parsed = json.loads(raw)
        if not isinstance(parsed, list):
            raise ValueError("JSON manifest must be a list of objects.")
        items = parsed
    entries = []
    for item in items:
        if not isinstance(item, dict) or not item.get("image"):
            raise ValueError(f"Invalid manifest entry: {item!r}")
        img_path = Path(item["image"])
        if not img_path.is_absolute():
            img_path = base_dir / img_path
        entries.append({
            "image": img_path,
            "caption": str(item.get("caption", "")).strip(),
            "license": str(item.get("license", "")).strip(),
            "license_url": str(item.get("license_url", "")).strip(),
            "source": str(item.get("source", "")).strip(),
        })
    return entries


def scan_directory_entries(source_dir, default_license="", default_license_url=""):
    root = Path(source_dir)
    if not root.is_dir():
        raise FileNotFoundError(f"Source directory does not exist: {root}")
    entries = []
    for path in sorted(
        p for p in root.rglob("*")
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
    ):
        caption_path = path.with_suffix(".txt")
        caption = ""
        if caption_path.exists():
            caption = caption_path.read_text(encoding="utf-8").strip()
        entries.append({
            "image": path,
            "caption": caption,
            "license": default_license,
            "license_url": default_license_url,
            "source": str(path),
        })
    return entries


def center_crop_resize(image, size):
    image = image.convert("RGB")
    width, height = image.size
    if width == height:
        return image.resize((size, size), Image.Resampling.BICUBIC)
    side = min(width, height)
    left = (width - side) // 2
    top = (height - side) // 2
    return image.crop((left, top, left + side, top + side)).resize((size, size), Image.Resampling.BICUBIC)


def prepare_dataset(entries, output_dir, output_size=64, validation_split=0.1,
                    seed=42, require_license=False, require_caption=True):
    if not 0.0 <= validation_split < 1.0:
        raise ValueError("validation_split must be in [0, 1)")
    out_root = Path(output_dir).resolve()
    images_dir = out_root / "images"
    images_dir.mkdir(parents=True, exist_ok=True)

    seen_hashes = set()
    kept = []
    provenance_records = []
    skipped = []
    license_counts = {}

    for entry in entries:
        src = Path(entry["image"])
        caption = entry["caption"].strip()
        license_name = entry["license"].strip()
        license_url = entry.get("license_url", "").strip()
        source = entry["source"].strip()

        if require_license and (not license_name or not license_url or not source):
            skipped.append({"image": str(src), "reason": "missing_provenance"})
            continue
        if require_caption and not caption:
            skipped.append({"image": str(src), "reason": "missing_caption"})
            continue
        if not src.is_file():
            skipped.append({"image": str(src), "reason": "file_not_found"})
            continue

        try:
            with Image.open(src) as img:
                img.verify()
            with Image.open(src) as img:
                img.load()
                if img.width < 8 or img.height < 8:
                    skipped.append({"image": str(src), "reason": "too_small"})
                    continue
                digest = sha256_file(src)
                if digest in seen_hashes:
                    skipped.append({"image": str(src), "reason": "duplicate_sha256"})
                    continue
                seen_hashes.add(digest)

                sample_name = f"{len(kept):06d}_{digest[:10]}.png"
                dest_image = images_dir / sample_name
                dest_caption = dest_image.with_suffix(".txt")
                processed = center_crop_resize(img, output_size) if output_size else img.convert("RGB")
                processed.save(dest_image, format="PNG")
                final_caption = caption or src.stem.replace("_", " ")
                dest_caption.write_text(final_caption, encoding="utf-8")

                lic_key = license_name or "unspecified"
                license_counts[lic_key] = license_counts.get(lic_key, 0) + 1
                rel_path = dest_image.relative_to(out_root).as_posix()
                provenance_records.append({
                    "path": rel_path,
                    "source": source or str(src),
                    "license": lic_key,
                    "license_url": license_url or "unspecified",
                })
                kept.append({
                    "image": str(dest_image.resolve()),
                    "caption_bytes": len(final_caption.encode("utf-8")),
                    "truncated_caption": len(final_caption.encode("utf-8")) > 128,
                    "sha256": digest,
                    "license": lic_key,
                    "source": source or str(src),
                })
        except (UnidentifiedImageError, OSError, SyntaxError, ValueError, UnicodeDecodeError) as error:
            skipped.append({"image": str(src), "reason": f"invalid_sample: {error}"})

    if not kept:
        raise RuntimeError("No valid images remained after dataset cleaning.")

    rng = random.Random(seed)
    paths = [item["image"] for item in kept]
    rng.shuffle(paths)
    if validation_split == 0 or len(paths) < 2:
        val_paths = []
        train_paths = sorted(paths)
    else:
        val_count = max(1, min(len(paths) - 1, round(len(paths) * validation_split)))
        val_paths = sorted(paths[:val_count])
        train_paths = sorted(paths[val_count:])

    splits = {
        "seed": seed,
        "validation_split": validation_split,
        "train_count": len(train_paths),
        "val_count": len(val_paths),
        "train": train_paths,
        "val": val_paths,
    }
    splits_path = out_root / "splits.json"
    splits_path.write_text(json.dumps(splits, indent=2) + "\n", encoding="utf-8")

    # Exact schema expected by validate_data.py --require-provenance and train.py --require-provenance.
    manifest_out = out_root / "dataset-manifest.json"
    manifest_out.write_text(
        json.dumps({"images": provenance_records}, indent=2) + "\n",
        encoding="utf-8",
    )

    summary = {
        "total_input": len(entries),
        "kept": len(kept),
        "skipped": len(skipped),
        "output_size": output_size,
        "train_count": len(train_paths),
        "val_count": len(val_paths),
        "truncated_captions": sum(1 for item in kept if item["truncated_caption"]),
        "licenses": license_counts,
        "skipped_details": skipped[:200],
        "splits_file": str(splits_path.resolve()),
        "provenance_manifest": str(manifest_out.resolve()),
    }
    summary_path = out_root / "dataset-summary.json"
    summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return splits_path, manifest_out, summary


def main():
    parser = argparse.ArgumentParser(
        description="Clean, deduplicate, license-check, and split a FroggyImage dataset."
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--manifest", help="Path to JSON or JSONL manifest with image/caption/license/license_url/source.")
    source.add_argument("--source-dir", help="Directory containing images and optional .txt sidecars.")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--output-size", type=int, default=64)
    parser.add_argument("--validation-split", type=float, default=0.1)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--default-license", default="",
                        help="License label applied when scanning --source-dir.")
    parser.add_argument("--default-license-url", default="",
                        help="License URL applied when scanning --source-dir.")
    parser.add_argument("--require-license", action="store_true",
                        help="Skip any entry without explicit source, license, and license_url metadata.")
    parser.add_argument("--allow-missing-caption", action="store_true",
                        help="Allow images without captions (filename stem used).")
    args = parser.parse_args()

    entries = (
        load_manifest_entries(args.manifest)
        if args.manifest
        else scan_directory_entries(
            args.source_dir,
            default_license=args.default_license,
            default_license_url=args.default_license_url,
        )
    )
    splits_path, manifest_out, summary = prepare_dataset(
        entries,
        args.output_dir,
        output_size=args.output_size,
        validation_split=args.validation_split,
        seed=args.seed,
        require_license=args.require_license,
        require_caption=not args.allow_missing_caption,
    )
    print(f"Prepared {summary['kept']} images ({summary['train_count']} train, {summary['val_count']} val, {summary['skipped']} skipped).")
    print(f"Splits: {splits_path}")
    print(f"Provenance manifest: {manifest_out}")


if __name__ == "__main__":
    main()
