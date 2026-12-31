"""Generate a tiny CC0 synthetic geometric dataset for pipeline verification ONLY.

This is NOT a general-purpose image dataset and cannot train FroggyImage to
produce photorealistic or open-domain imagery. It exists solely to verify
dataset preparation, training, validation, EMA, resume, evaluation, ONNX export,
and browser inference end-to-end with zero external or unlicensed assets.
"""
import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw


BACKGROUNDS = [
    ("dark", (18, 24, 32)),
    ("white", (245, 245, 245)),
    ("cream", (240, 232, 210)),
    ("slate", (55, 68, 82)),
]

COLORS = [
    ("green", (46, 184, 92)),
    ("red", (214, 64, 64)),
    ("blue", (56, 128, 224)),
    ("yellow", (238, 196, 48)),
]

SHAPES = ["circle", "square", "triangle"]


def draw_shape(draw, shape, color, size, padding=12):
    if shape == "circle":
        draw.ellipse([padding, padding, size - padding, size - padding], fill=color)
    elif shape == "square":
        draw.rectangle([padding, padding, size - padding, size - padding], fill=color)
    elif shape == "triangle":
        draw.polygon(
            [(size // 2, padding), (size - padding, size - padding), (padding, size - padding)],
            fill=color,
        )


def generate_synthetic_dataset(output_dir, size=64, limit=24):
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    manifest = []
    count = 0
    for bg_name, bg_rgb in BACKGROUNDS:
        for color_name, color_rgb in COLORS:
            for shape in SHAPES:
                if limit is not None and count >= limit:
                    break
                padding = 10 + (count % 4) * 3
                image = Image.new("RGB", (size, size), bg_rgb)
                draw = ImageDraw.Draw(image)
                draw_shape(draw, shape, color_rgb, size, padding=padding)
                filename = f"{count:04d}_{color_name}_{shape}_{bg_name}.png"
                caption = f"a {color_name} {shape} on a {bg_name} background"
                image.save(root / filename, format="PNG")
                (root / filename).with_suffix(".txt").write_text(caption, encoding="utf-8")
                manifest.append({
                    "image": filename,
                    "caption": caption,
                    "license": "CC0-1.0",
                    "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
                    "source": "FroggyImage synthetic sanity-check generator",
                })
                count += 1
    manifest_path = root / "manifest.jsonl"
    manifest_path.write_text(
        "\n".join(json.dumps(item) for item in manifest) + "\n",
        encoding="utf-8",
    )
    return manifest_path, count


def main():
    parser = argparse.ArgumentParser(
        description="Generate a small CC0 geometric dataset for FroggyImage pipeline sanity checks."
    )
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--size", type=int, default=64)
    parser.add_argument("--limit", type=int, default=24)
    args = parser.parse_args()
    manifest_path, count = generate_synthetic_dataset(
        args.output_dir, size=args.size, limit=args.limit
    )
    print(f"Generated {count} CC0 synthetic sanity-check images under {args.output_dir}")
    print(f"Manifest: {manifest_path}")


if __name__ == "__main__":
    main()
