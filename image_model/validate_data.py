"""Validate a FroggyImage image/caption dataset before training."""
import argparse
from pathlib import Path

from PIL import Image, UnidentifiedImageError

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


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
    captioned = 0
    empty_captions = 0

    for path in images:
        caption_path = path.with_suffix(".txt")
        if caption_path.exists():
            caption = caption_path.read_text(encoding="utf-8").strip()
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
                width, height = image.size
                dimensions[(width, height)] = dimensions.get((width, height), 0) + 1
                if width < 8 or height < 8:
                    warnings.append(f"{path}: unusually small image ({width}x{height})")
        except (UnidentifiedImageError, OSError) as error:
            problems.append(f"{path}: cannot read image ({error})")

    print(f"Dataset: {root}")
    print(f"Images found: {len(images)}")
    print(f"Images with non-empty sidecar captions: {captioned}")
    print(f"Empty sidecar captions: {empty_captions}")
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
        print("Review the warnings; they may affect caption quality.")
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
