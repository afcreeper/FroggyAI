"""Create a repeatable prompt gallery and diagnostic report for a FroggyImage checkpoint.

Supports either four positional `--prompts` or a structured `--prompts-file`
(such as `image_model/configs/eval_prompts.json`) and can sweep multiple
`--guidance-scales` to measure prompt sensitivity (conditional-vs-unconditional
L2 delta), inter-prompt diversity, clipping, and generation timing.

Pixel and L2 statistics are diagnostic signals only; they do NOT measure
semantic alignment, composition, or visual quality. Inspect galleries manually.
"""
import argparse
import json
import time
from pathlib import Path

import torch
from PIL import Image, ImageStat

from froggy_image import FroggyImage
from generate import sample_image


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


def load_prompts(prompts_arg, prompts_file):
    if not prompts_file:
        return list(prompts_arg)
    payload = json.loads(Path(prompts_file).read_text(encoding="utf-8"))
    items = payload.get("prompts", []) if isinstance(payload, dict) else payload
    texts = []
    for item in items:
        if isinstance(item, str) and item.strip():
            texts.append(item.strip())
        elif isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip():
            texts.append(item["text"].strip())
    if not texts:
        raise ValueError(f"No valid prompts found in {prompts_file}")
    return texts


def render_grid(tensors, cols, cell=64):
    count = len(tensors)
    rows = (count + cols - 1) // cols
    grid = Image.new("RGB", (cols * cell, rows * cell), "white")
    for idx, tensor in enumerate(tensors):
        pixels = ((tensor.clamp(-1, 1) + 1) * 127.5).byte().permute(1, 2, 0).numpy()
        grid.paste(Image.fromarray(pixels, mode="RGB"), ((idx % cols) * cell, (idx // cols) * cell))
    return grid


@torch.no_grad()
def evaluate_checkpoint(checkpoint_path, output_path, prompts, guidance_scales,
                        steps=20, seed=1234, use_ema=True, device=None, clip_x0=False):
    device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=True)
    used_ema = bool(use_ema and "ema_model" in checkpoint)
    base = int(checkpoint.get("base", 64))
    timesteps = int(checkpoint["timesteps"])
    model = FroggyImage(base=base).to(device)
    model.load_state_dict(checkpoint["ema_model"] if used_ema else checkpoint["model"])
    model.eval()

    effective_steps = min(steps, timesteps)
    scale_tensors = []
    scale_reports = []
    all_tensors = []

    for scale in guidance_scales:
        row_tensors = []
        timings = []
        prompt_stats = []
        for prompt in prompts:
            started = time.perf_counter()
            sample = sample_image(
                model, prompt, timesteps, device,
                seed=seed, guidance_scale=scale, sampler="ddim",
                steps=effective_steps, clip_x0=clip_x0,
            ).cpu()
            elapsed = time.perf_counter() - started
            row_tensors.append(sample)
            all_tensors.append(sample)
            timings.append(elapsed)
            clipped = float(((sample.abs() >= 0.99).float().mean()).item())
            prompt_stats.append({
                "prompt": prompt,
                "generation_seconds": round(elapsed, 4),
                "mean": round(float(sample.mean().item()), 5),
                "std": round(float(sample.std().item()), 5),
                "clipped_fraction": round(clipped, 5),
            })

        pairwise = []
        for i in range(len(row_tensors)):
            for j in range(i + 1, len(row_tensors)):
                pairwise.append(float(torch.norm(row_tensors[i] - row_tensors[j]).item()))
        scale_tensors.append((scale, row_tensors))
        scale_reports.append({
            "guidance_scale": float(scale),
            "mean_generation_seconds": round(sum(timings) / len(timings), 4) if timings else 0.0,
            "mean_inter_prompt_l2": round(sum(pairwise) / len(pairwise), 5) if pairwise else 0.0,
            "prompts": prompt_stats,
        })

    uncond_row = next((tensors for scale, tensors in scale_tensors if float(scale) == 0.0), None)
    if uncond_row is not None:
        for (_, tensors), report in zip(scale_tensors, scale_reports):
            deltas = [float(torch.norm(t - u).item()) for t, u in zip(tensors, uncond_row)]
            report["mean_l2_from_unconditional"] = round(sum(deltas) / len(deltas), 5)

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    cols = len(prompts) if len(guidance_scales) > 1 else min(2 if len(prompts) <= 4 else 5, len(prompts))
    grid = render_grid(all_tensors, cols=cols)
    grid.save(output_path)

    report = {
        "kind": "prompt-gallery-diagnostic",
        "checkpoint": str(checkpoint_path),
        "checkpoint_step": int(checkpoint.get("step", 0)),
        "base_channels": base,
        "timesteps": timesteps,
        "used_ema": used_ema,
        "clip_x0": bool(clip_x0),
        "best_val_loss": checkpoint.get("best_val_loss"),
        "image_size": 64,
        "sampler": "deterministic-ddim",
        "seed": seed,
        "sampling_steps": effective_steps,
        "guidance_scale": guidance_scales[0] if len(guidance_scales) == 1 else guidance_scales,
        "prompts": prompts,
        "generated_file": str(output_path),
        "pixel_diagnostics": summarize_image(grid),
        "scales": scale_reports,
        "quality_note": (
            "Pixel and L2 statistics can flag collapsed or prompt-insensitive outputs; "
            "they do not measure prompt alignment, composition, realism, or image quality. "
            "Review the gallery manually and compare fixed prompts across checkpoints."
        ),
    }
    report_path = output_path.with_suffix(".json")
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return output_path, report_path, report


def main():
    parser = argparse.ArgumentParser(
        description="Generate a fixed prompt gallery and diagnostic JSON for a checkpoint."
    )
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--output", default="image_model/evaluations/latest-grid.png")
    parser.add_argument("--seed", type=int, default=1234)
    parser.add_argument("--steps", type=int, default=50)
    parser.add_argument("--clip-x0", action="store_true",
                        help="Clamp intermediate DDIM predicted clean samples (x0) to [-1, 1].")
    parser.add_argument("--guidance-scale", type=float, default=1.5)
    parser.add_argument("--guidance-scales", nargs="+", type=float, default=None,
                        help="Optional sweep of CFG scales (overrides --guidance-scale).")
    parser.add_argument("--no-ema", action="store_true",
                        help="Evaluate raw model weights even if EMA weights are saved.")
    parser.add_argument("--prompts-file", default=None,
                        help="Optional JSON prompt suite (e.g. image_model/configs/eval_prompts.json).")
    parser.add_argument("--prompts", nargs="+", default=[
        "a green frog", "a red apple", "a small house", "a blue bird"
    ])
    args = parser.parse_args()
    if args.steps < 1:
        parser.error("--steps must be positive")
    scales = args.guidance_scales if args.guidance_scales else [args.guidance_scale]
    if any(scale < 0 for scale in scales):
        parser.error("guidance scales must be non-negative")

    checkpoint_path = Path(args.checkpoint)
    if not checkpoint_path.is_file():
        raise SystemExit(f"Checkpoint not found: {checkpoint_path}")

    prompts = load_prompts(args.prompts, args.prompts_file)
    output_path, report_path, _ = evaluate_checkpoint(
        checkpoint_path, args.output, prompts, scales,
        steps=args.steps, seed=args.seed, use_ema=not args.no_ema, clip_x0=args.clip_x0,
    )
    print(f"Saved prompt gallery: {output_path}")
    print(f"Saved evaluation report: {report_path}")


if __name__ == "__main__":
    main()
