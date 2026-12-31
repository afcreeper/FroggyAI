"""Validate a FroggyImage image/caption dataset before training."""
import argparse
import hashlib
import json
from pathlib import Path

from PIL import Image, UnidentifiedImageError

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
MAX_ASPECT_RATIO = 3.0


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def inspect_provenance(root, images, manifest_path="dataset-manifest.json", required=False):
    """Check that every image has an explicit source and license record."""
    root = Path(root).resolve()
    manifest = root / manifest_path
    if not manifest.is_file():
        if required:
            return [f"Required provenance manifest is missing: {manifest}"]
        return []
    try:
        payload = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        return [f"{manifest}: cannot read valid UTF-8 JSON ({error})"]
    entries = payload.get("images") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        return [f"{manifest}: expected an 'images' array"]
    problems = []
    recorded = {}
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict):
            problems.append(f"{manifest}: images[{index}] must be an object")
            continue
        relative = entry.get("path")
        if not isinstance(relative, str) or not relative.strip():
            problems.append(f"{manifest}: images[{index}] has no path")
            continue
        candidate = (root / relative).resolve()
        if not candidate.is_relative_to(root) or candidate == root:
            problems.append(f"{manifest}: unsafe image path {relative!r}")
            continue
        if relative in recorded:
            problems.append(f"{manifest}: duplicate provenance entry for {relative}")
            continue
        recorded[relative] = entry
        for field in ("source", "license", "license_url"):
            if not isinstance(entry.get(field), str) or not entry[field].strip():
                problems.append(f"{manifest}: {relative} is missing '{field}'")
        if not candidate.is_file():
            problems.append(f"{manifest}: recorded image does not exist: {relative}")
    image_paths = {path.relative_to(root).as_posix() for path in images}
    for relative in sorted(image_paths - set(recorded)):
        problems.append(f"{manifest}: missing provenance record for {relative}")
    for relative in sorted(set(recorded) - image_paths):
        problems.append(f"{manifest}: provenance references an unknown image: {relative}")
    return problems


def inspect_dataset(root, require_provenance=False):
    root = Path(root).resolve()
    if not root.is_dir():
        raise SystemExit(f"Dataset directory does not exist: {root}")

    images = sorted(
        path for path in root.rglob("*")
        if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS
    )
    if not images:
        raise SystemExit(f"No supported images found under {root}")

    problems = inspect_provenance(root, images, required=require_provenance)
    warnings = []
    dimensions = {}
    seen_hashes = {}
    duplicates = 0
    captioned = 0
    empty_captions = 0

    for path in images:
        caption_path = path.with_suffix(".txt")
        if caption_path.exists():
            try:
                caption = caption_path.read_text(encoding="utf-8").strip()
            except (UnicodeDecodeError, OSError) as error:
                problems.append(f"{caption_path}: cannot read UTF-8 caption ({error})")
                caption = None
            if caption is not None:
                if caption:
                    captioned += 1
                    if len(caption.encode("utf-8")) > 128:
                        warnings.append(
                            f"{caption_path}: caption exceeds 128 UTF-8 bytes "
                            "and will be truncated by the model tokenizer"
                        )
                else:
                    empty_captions += 1
                    warnings.append(f"{caption_path}: caption is empty")
        else:
            warnings.append(
                f"{path}: no sidecar caption; filename will be used as caption"
            )

        try:
            with Image.open(path) as image:
                image.verify()
            with Image.open(path) as image:
                image.load()
                width, height = image.size
                dimensions[(width, height)] = dimensions.get((width, height), 0) + 1
                if width < 8 or height < 8:
                    warnings.append(f"{path}: unusually small image ({width}x{height})")
                elif max(width / height, height / width) > MAX_ASPECT_RATIO:
                    warnings.append(
                        f"{path}: extreme aspect ratio ({width}x{height}) will be distorted by 64x64 resize"
                    )
            digest = file_sha256(path)
            if digest in seen_hashes:
                duplicates += 1
                warnings.append(
                    f"{path}: duplicate image content of {seen_hashes[digest]} "
                    "(may leak between training and validation splits)"
                )
            else:
                seen_hashes[digest] = path
        except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
            problems.append(f"{path}: cannot read image ({error})")

    print(f"Dataset: {root}")
    print(f"Images found: {len(images)}")
    print(f"Images with non-empty sidecar captions: {captioned}")
    print(f"Empty sidecar captions: {empty_captions}")
    print(f"Duplicate images (SHA-256): {duplicates}")
    print("Source dimensions:")
    for (width, height), count in sorted(dimensions.items()):
        print(f"  {width}x{height}: {count}")

    if warnings:
        print(f"\nWarnings ({len(warnings)}):")
        for warning in warnings:
            print(f"  - {warning}")
    if problems:
        print(f"\nErrors ({len(problems)}):")
        for problem in problems:
            print(f"  - {problem}")
        return 1

    print("\nDataset image files passed basic validation.")
    if warnings:
        print("Review the warnings; they may affect caption quality or split integrity.")
    return 0


def main():
    parser = argparse.ArgumentParser(
        description="Check FroggyImage training images and caption sidecars."
    )
    parser.add_argument("--data", default="image_model/data")
    parser.add_argument("--require-provenance", action="store_true",
                        help="Fail unless every image has source and license metadata.")
    args = parser.parse_args()
    raise SystemExit(inspect_dataset(args.data, require_provenance=args.require_provenance))


if __name__ == "__main__":
    main()
