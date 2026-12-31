"""Validate a FroggyImage image/caption dataset before training."""
import argparse
import hashlib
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


def inspect_dataset(root):
    root = Path(root)
    if not root.is_dir():
        raise SystemExit(f"Dataset directory does not exist: {root}")

    images = sorted(
        path for path in root.rglob("*")
        if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS
    )
    if not images:
        raise SystemExit(f"No supported images found under {root}")

    problems = []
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
    args = parser.parse_args()
    raise SystemExit(inspect_dataset(args.data))


if __name__ == "__main__":
    main()
