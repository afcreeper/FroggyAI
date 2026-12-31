"""Train FroggyImage from random initialization on captioned image files."""
import argparse
import hashlib
import json
import random
import time
from pathlib import Path

from PIL import Image
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset
from torchvision import transforms

from froggy_image import FroggyImage, apply_classifier_free_guidance, encode_prompt
from validate_data import inspect_dataset


def split_dataset(dataset, validation_split, seed):
    """Return deterministic train/validation subsets without overlapping samples."""
    if not 0.0 <= validation_split < 1.0:
        raise ValueError("validation_split must be in [0, 1)")
    count = len(dataset)
    if validation_split == 0 or count < 2:
        return dataset, None
    validation_count = max(1, round(count * validation_split))
    validation_count = min(validation_count, count - 1)
    train_count = count - validation_count
    generator = torch.Generator().manual_seed(seed)
    return torch.utils.data.random_split(
        dataset, [train_count, validation_count], generator=generator
    )


def evaluate(model, loader, alpha_bars, timesteps, device, seed, max_batches=8):
    """Estimate held-out noise-prediction MSE over a bounded number of batches."""
    if loader is None:
        return None
    was_training = model.training
    model.eval()
    generator = torch.Generator(device=device).manual_seed(seed)
    losses = []
    try:
        with torch.no_grad():
            for batch_index, (images, tokens) in enumerate(loader):
                if batch_index >= max_batches:
                    break
                images = images.to(device)
                tokens = tokens.to(device)
                timestep = torch.randint(
                    0, timesteps, (images.size(0),), device=device, generator=generator
                )
                noise = torch.randn(images.shape, device=device, dtype=images.dtype,
                                    generator=generator)
                alpha_bar = alpha_bars[timestep].view(-1, 1, 1, 1)
                noisy_images = alpha_bar.sqrt() * images + (1 - alpha_bar).sqrt() * noise
                losses.append(F.mse_loss(model(noisy_images, timestep, tokens), noise).item())
    finally:
        model.train(was_training)
    return sum(losses) / len(losses) if losses else None


class CaptionedImages(Dataset):
    def __init__(self, root, size=64):
        candidates = sorted(
            p for p in Path(root).rglob("*")
            if p.is_file() and p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}
        )
        seen = set()
        self.files = []
        for path in candidates:
            digest = hashlib.sha256(path.read_bytes()).digest()
            if digest not in seen:
                seen.add(digest)
                self.files.append(path)
        self.duplicates_removed = len(candidates) - len(self.files)
        if not self.files:
            raise SystemExit(f"No images found under {root}")
        self.transform = transforms.Compose([
            transforms.Resize((size, size)),
            transforms.ToTensor(),
            transforms.Normalize([0.5] * 3, [0.5] * 3),
        ])

    def __len__(self):
        return len(self.files)

    def __getitem__(self, index):
        path = self.files[index]
        caption_file = path.with_suffix(".txt")
        caption = (
            caption_file.read_text(encoding="utf-8").strip()
            if caption_file.exists()
            else path.stem.replace("_", " ")
        )
        with Image.open(path) as image:
            image = image.convert("RGB")
            return self.transform(image), encode_prompt(caption)



@torch.no_grad()
def save_sample_grid(model, alpha_bars, timesteps, device, output_path,
                     prompts, seed, sample_steps=50, guidance_scale=1.5):
    """Save a small deterministic DDIM preview grid for fixed text prompts."""
    was_training = model.training
    model.eval()
    count = len(prompts)
    generator = torch.Generator(device=device).manual_seed(seed)
    x = torch.randn((count, 3, 64, 64), device=device, generator=generator)
    tokens = torch.stack([encode_prompt(prompt) for prompt in prompts]).to(device)
    schedule = torch.linspace(
        timesteps - 1, 0, min(sample_steps, timesteps), device=device
    ).long().unique_consecutive()

    for index, current in enumerate(schedule):
        t = torch.full((count,), int(current.item()), device=device, dtype=torch.long)
        unconditional_tokens = torch.full_like(tokens, 256)
        paired_noise = model(
            torch.cat([x, x], dim=0),
            torch.cat([t, t], dim=0),
            torch.cat([unconditional_tokens, tokens], dim=0),
        )
        unconditional_noise, conditional_noise = paired_noise.chunk(2, dim=0)
        predicted_noise = apply_classifier_free_guidance(
            unconditional_noise, conditional_noise, guidance_scale
        )
        alpha_bar = alpha_bars[current]
        previous = schedule[index + 1] if index + 1 < len(schedule) else None
        previous_alpha = alpha_bars[previous] if previous is not None else torch.ones(
            (), device=device
        )
        predicted_clean = (
            x - (1 - alpha_bar).sqrt() * predicted_noise
        ) / alpha_bar.sqrt()
        x = previous_alpha.sqrt() * predicted_clean + (
            1 - previous_alpha
        ).sqrt() * predicted_noise

    pixels = ((x.clamp(-1, 1) + 1) * 127.5).byte().cpu()
    images = [
        Image.fromarray(pixels[i].permute(1, 2, 0).numpy(), mode="RGB")
        for i in range(count)
    ]
    columns = min(2, count)
    rows = (count + columns - 1) // columns
    grid = Image.new("RGB", (columns * 64, rows * 64), "white")
    for index, image in enumerate(images):
        grid.paste(image, ((index % columns) * 64, (index // columns) * 64))
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    grid.save(output_path)
    if was_training:
        model.train()
    return output_path


def save_checkpoint(path, model, optimizer, step, timesteps, base, seed,
                    loader_generator=None):
    """Write model, optimizer, and RNG recovery state atomically."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = path.with_suffix(path.suffix + ".tmp")
    torch.save({
        "model": model.state_dict(),
        "optimizer": optimizer.state_dict(),
        "step": step,
        "timesteps": timesteps,
        "base": base,
        "seed": seed,
        "torch_rng_state": torch.get_rng_state(),
        "cuda_rng_states": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else [],
        "loader_generator_state": loader_generator.get_state() if loader_generator is not None else None,
    }, temporary_path)
    temporary_path.replace(path)


def restore_checkpoint_rng(checkpoint, loader_generator=None):
    """Restore saved random streams when resuming newer checkpoints."""
    if checkpoint.get("torch_rng_state") is not None:
        torch.set_rng_state(checkpoint["torch_rng_state"].cpu())
    cuda_states = checkpoint.get("cuda_rng_states")
    if cuda_states and torch.cuda.is_available():
        if len(cuda_states) == torch.cuda.device_count():
            torch.cuda.set_rng_state_all(cuda_states)
    loader_state = checkpoint.get("loader_generator_state")
    if loader_generator is not None and loader_state is not None:
        loader_generator.set_state(loader_state.cpu())


def append_metrics(path, record):
    """Append one machine-readable JSONL training/evaluation event."""
    if not path:
        return
    metrics_path = Path(path)
    metrics_path.parent.mkdir(parents=True, exist_ok=True)
    with metrics_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True, allow_nan=False) + "\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default="image_model/data")
    parser.add_argument("--steps", type=int, default=5000,
                        help="Target total training step, including any resumed steps.")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--lr", type=float, default=2e-4)
    parser.add_argument("--timesteps", type=int, default=500)
    parser.add_argument("--device", default="auto")
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--resume", action="store_true",
                        help="Resume model and optimizer state from --checkpoint.")
    parser.add_argument("--save-every", type=int, default=500,
                        help="Save a recovery checkpoint every N steps; 0 disables periodic saves.")
    parser.add_argument("--log-every", type=int, default=100)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--metrics-file", default="image_model/metrics/training.jsonl",
                        help="Append JSONL loss/evaluation events; pass an empty string to disable.")
    parser.add_argument("--require-provenance", action="store_true",
                        help="Require source/license records for every image before training.")
    parser.add_argument("--validation-split", type=float, default=0.1,
                        help="Fraction held out for evaluation; set to 0 to disable.")
    parser.add_argument("--eval-every", type=int, default=500,
                        help="Evaluate held-out data every N steps; 0 disables evaluation.")
    parser.add_argument("--sample-every", type=int, default=1000,
                        help="Save a 2x2 preview grid every N steps; 0 disables previews.")
    parser.add_argument("--sample-dir", default="image_model/samples")
    parser.add_argument("--sample-steps", type=int, default=50,
                        help="Number of DDIM steps used for preview grids.")
    parser.add_argument("--condition-dropout", type=float, default=0.1,
                        help="Probability of replacing each training caption with an empty condition.")
    parser.add_argument("--guidance-scale", type=float, default=1.5,
                        help="Classifier-free guidance scale for preview grids.")
    parser.add_argument("--sample-prompts", nargs=4, default=[
        "a green frog", "a red apple", "a small house", "a blue bird"
    ], metavar=("PROMPT1", "PROMPT2", "PROMPT3", "PROMPT4"))
    args = parser.parse_args()

    if args.steps < 1 or args.batch_size < 1 or args.timesteps < 1:
        parser.error("--steps, --batch-size, and --timesteps must be positive")
    if args.save_every < 0 or args.log_every < 1 or args.eval_every < 0 or args.sample_every < 0:
        parser.error("save/evaluation/sample intervals must be non-negative; --log-every must be positive")
    if args.sample_steps < 1:
        parser.error("--sample-steps must be positive")
    if not 0.0 <= args.validation_split < 1.0:
        parser.error("--validation-split must be in [0, 1)")
    if not 0.0 <= args.condition_dropout < 1.0:
        parser.error("--condition-dropout must be in [0, 1)")
    if args.guidance_scale < 0:
        parser.error("--guidance-scale must be non-negative")

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(args.seed)

    if args.device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    else:
        device = args.device

    if args.require_provenance and inspect_dataset(args.data, require_provenance=True):
        raise SystemExit("Dataset provenance validation failed; training was not started.")

    dataset = CaptionedImages(args.data)
    print(f"Exact duplicate files excluded from training: {dataset.duplicates_removed}")
    train_dataset, validation_dataset = split_dataset(
        dataset, args.validation_split, args.seed
    )
    generator = torch.Generator()
    generator.manual_seed(args.seed)
    loader = DataLoader(
        train_dataset,
        batch_size=args.batch_size,
        shuffle=True,
        drop_last=len(train_dataset) >= args.batch_size,
        generator=generator,
    )
    validation_loader = (
        DataLoader(validation_dataset, batch_size=args.batch_size, shuffle=False)
        if validation_dataset is not None else None
    )
    print(f"Dataset split: {len(train_dataset)} training, "
          f"{len(validation_dataset) if validation_dataset is not None else 0} validation")

    model = FroggyImage().to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr)
    step = 0

    if args.resume:
        checkpoint_path = Path(args.checkpoint)
        if not checkpoint_path.is_file():
            raise SystemExit(f"Cannot resume: checkpoint not found: {checkpoint_path}")
        checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=True)
        if int(checkpoint["timesteps"]) != args.timesteps:
            raise SystemExit(
                f"Checkpoint uses {checkpoint['timesteps']} timesteps, "
                f"but --timesteps is {args.timesteps}."
            )
        model.load_state_dict(checkpoint["model"])
        if "optimizer" in checkpoint:
            optimizer.load_state_dict(checkpoint["optimizer"])
        step = int(checkpoint.get("step", 0))
        restore_checkpoint_rng(checkpoint, generator)
        print(f"Resumed from {checkpoint_path} at step {step}")

    if step >= args.steps:
        print(f"Checkpoint is already at step {step}; target is {args.steps}. Nothing to do.")
        return

    betas = torch.linspace(1e-4, 0.02, args.timesteps, device=device)
    alphas = 1 - betas
    alpha_bars = torch.cumprod(alphas, dim=0)
    model.train()
    training_started = time.monotonic()

    while step < args.steps:
        for images, tokens in loader:
            images = images.to(device)
            tokens = tokens.to(device)
            timestep = torch.randint(0, args.timesteps, (images.size(0),), device=device)
            noise = torch.randn_like(images)
            alpha_bar = alpha_bars[timestep].view(-1, 1, 1, 1)
            noisy_images = alpha_bar.sqrt() * images + (1 - alpha_bar).sqrt() * noise

            if args.condition_dropout:
                dropped = torch.rand(images.size(0), device=device) < args.condition_dropout
                tokens = tokens.clone()
                tokens[dropped] = 256
            predicted_noise = model(noisy_images, timestep, tokens)
            loss = F.mse_loss(predicted_noise, noise)
            if not torch.isfinite(loss):
                raise RuntimeError(f"Non-finite training loss at step {step + 1}: {loss.item()}")
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
            step += 1

            if step % args.log_every == 0 or step == 1:
                elapsed = time.monotonic() - training_started
                print(f"step {step}/{args.steps} loss={loss.item():.4f} elapsed={elapsed:.1f}s")
                append_metrics(args.metrics_file, {
                    "event": "train", "step": step, "target_steps": args.steps,
                    "loss": float(loss.item()), "elapsed_seconds": round(elapsed, 3),
                    "learning_rate": float(optimizer.param_groups[0]["lr"]),
                })

            if args.eval_every and validation_loader and step % args.eval_every == 0:
                validation_loss = evaluate(
                    model, validation_loader, alpha_bars, args.timesteps,
                    device, args.seed + step
                )
                print(f"step {step}/{args.steps} validation_loss={validation_loss:.4f}")
                append_metrics(args.metrics_file, {
                    "event": "validation", "step": step,
                    "noise_prediction_mse": float(validation_loss),
                })

            if args.sample_every and step % args.sample_every == 0:
                sample_path = Path(args.sample_dir) / f"step-{step:08d}.png"
                save_sample_grid(
                    model, alpha_bars, args.timesteps, device, sample_path,
                    args.sample_prompts, args.seed + step, args.sample_steps,
                    args.guidance_scale
                )
                print(f"Saved sample grid: {sample_path}")

            if args.save_every and step % args.save_every == 0:
                save_checkpoint(
                    args.checkpoint, model, optimizer, step,
                    args.timesteps, 64, args.seed, generator
                )
                print(f"Saved recovery checkpoint: {args.checkpoint}")

            if step >= args.steps:
                break

    save_checkpoint(args.checkpoint, model, optimizer, step, args.timesteps, 64, args.seed, generator)
    print(f"Saved checkpoint: {args.checkpoint}")


if __name__ == "__main__":
    main()
