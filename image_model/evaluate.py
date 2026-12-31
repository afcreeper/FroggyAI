"""Create a repeatable prompt gallery and basic collapse diagnostics for a checkpoint."""
import argparse
import json
from pathlib import Path

import torch
from PIL import Image, ImageStat

from froggy_image import FroggyImage
from train import save_sample_grid


def summarize_image(image):
    """Return pixel-distribution diagnostics; these are not semantic quality scores."""
    rgb = image.convert("RGB")
    stats = ImageStat.Stat(rgb)
    colors = rgb.getcolors(maxcolors=rgb.width * rgb.height)
    return {
        "width": rgb.width,
        "height": rgb.height,
        "channel_mean": [round(value, 4) for value in stats.mean],
        "channel_stddev": [round(value, 4) for value in stats.stddev],
        "unique_colors": len(colors) if colors is not None else None,
    }


def main():
    parser = argparse.ArgumentParser(
        description="Generate a fixed prompt gallery and diagnostic JSON for a checkpoint."
    )
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--output", default="image_model/evaluations/latest-grid.png")
    parser.add_argument("--seed", type=int, default=1234)
    parser.add_argument("--steps", type=int, default=50)
    parser.add_argument("--guidance-scale", type=float, default=1.5)
    parser.add_argument("--no-ema", action="store_true",
                        help="Evaluate raw model weights even if EMA weights are saved.")
    parser.add_argument("--prompts", nargs=4, default=[
        "a green frog", "a red apple", "a small house", "a blue bird"
    ])
    args = parser.parse_args()
    if args.steps < 1:
        parser.error("--steps must be positive")
    if args.guidance_scale < 0:
        parser.error("--guidance-scale must be non-negative")

    checkpoint_path = Path(args.checkpoint)
    if not checkpoint_path.is_file():
        raise SystemExit(f"Checkpoint not found: {checkpoint_path}")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=True)
    used_ema = (not args.no_ema) and ("ema_model" in checkpoint)
    model = FroggyImage(base=int(checkpoint.get("base", 64))).to(device)
    model.load_state_dict(checkpoint["ema_model"] if used_ema else checkpoint["model"])
    model.eval()

    timesteps = int(checkpoint["timesteps"])
    betas = torch.linspace(1e-4, 0.02, timesteps, device=device)
    alpha_bars = torch.cumprod(1 - betas, dim=0)
    output_path = Path(args.output)
    save_sample_grid(
        model, alpha_bars, timesteps, device, output_path,
        args.prompts, args.seed, min(args.steps, timesteps), args.guidance_scale
    )
    with Image.open(output_path) as generated:
        pixel_diagnostics = summarize_image(generated)

    report = {
        "kind": "prompt-gallery-diagnostic",
        "checkpoint": str(checkpoint_path),
        "checkpoint_step": int(checkpoint.get("step", 0)),
        "used_ema": used_ema,
        "image_size": 64,
        "sampler": "deterministic-ddim-preview",
        "seed": args.seed,
        "sampling_steps": min(args.steps, timesteps),
        "guidance_scale": args.guidance_scale,
        "prompts": args.prompts,
        "generated_file": str(output_path),
        "pixel_diagnostics": pixel_diagnostics,
        "quality_note": (
            "Pixel statistics can flag collapsed or nearly constant outputs; "
            "they do not measure prompt alignment, composition, realism, or image quality. "
            "Review the gallery manually and compare fixed prompts across checkpoints."
        ),
    }
    report_path = output_path.with_suffix(".json")
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Saved prompt gallery: {output_path}")
    print(f"Saved evaluation report: {report_path}")


if __name__ == "__main__":
    main()
