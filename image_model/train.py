"""Train FroggyImage from random initialization on captioned image files."""
import argparse
import copy
import hashlib
import json
import math
import random
import time
from pathlib import Path

from PIL import Image
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset, Subset
from torchvision import transforms

from froggy_image import FroggyImage, apply_classifier_free_guidance, encode_prompt
from validate_data import inspect_dataset


def build_alpha_bars(timesteps, device="cpu"):
    """Build cumulative alpha-bar values from the shared linear beta schedule."""
    betas = torch.linspace(1e-4, 0.02, timesteps, device=device)
    alphas = 1.0 - betas
    return torch.cumprod(alphas, dim=0)


def compute_learning_rate(step, max_lr, min_lr, total_steps, warmup_steps):
    """Linear warmup followed by cosine decay down to min_lr."""
    if warmup_steps > 0 and step <= warmup_steps:
        return max_lr * (step / warmup_steps)
    if total_steps <= warmup_steps:
        return max_lr
    progress = min(1.0, max(0.0, (step - warmup_steps) / max(1, total_steps - warmup_steps)))
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return min_lr + (max_lr - min_lr) * cosine


def update_ema(ema_model, model, decay):
    """Update Exponential Moving Average weights in place."""
    if ema_model is None or decay <= 0.0:
        return
    with torch.no_grad():
        for ema_param, param in zip(ema_model.parameters(), model.parameters()):
            ema_param.mul_(decay).add_(param, alpha=1.0 - decay)
        for ema_buf, buf in zip(ema_model.buffers(), model.buffers()):
            ema_buf.copy_(buf)


def load_split_indices(dataset, split_file):
    """Map a prepared splits.json file to disjoint train/validation Subsets."""
    payload = json.loads(Path(split_file).read_text(encoding="utf-8"))
    train_paths = {Path(p).resolve() for p in payload.get("train", [])}
    val_paths = {Path(p).resolve() for p in payload.get("val", [])}
    if train_paths & val_paths:
        raise ValueError(f"Split file contains overlapping train/val paths: {split_file}")
    train_indices = []
    val_indices = []
    for index, file_path in enumerate(dataset.files):
        resolved = file_path.resolve()
        if resolved in train_paths:
            train_indices.append(index)
        elif resolved in val_paths:
            val_indices.append(index)
    if not train_paths or not train_indices:
        raise ValueError(f"Split file matched no training images in dataset: {split_file}")
    val_subset = Subset(dataset, val_indices) if val_indices else None
    return Subset(dataset, train_indices), val_subset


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
                    loader_generator=None, ema_model=None,
                    best_val_loss=None, best_step=None):
    """Write model, EMA, optimizer, and RNG recovery state atomically."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = path.with_suffix(path.suffix + ".tmp")
    payload = {
        "model": model.state_dict(),
        "optimizer": optimizer.state_dict(),
        "step": step,
        "timesteps": timesteps,
        "base": base,
        "seed": seed,
        "best_val_loss": best_val_loss,
        "best_step": best_step,
        "torch_rng_state": torch.get_rng_state(),
        "cuda_rng_states": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else [],
        "loader_generator_state": loader_generator.get_state() if loader_generator is not None else None,
    }
    if ema_model is not None:
        payload["ema_model"] = ema_model.state_dict()
    torch.save(payload, temporary_path)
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
    parser.add_argument("--split-file", default=None,
                        help="Optional splits.json generated by prepare_dataset.py.")
    parser.add_argument("--base", type=int, default=64,
                        help="Base channel width of the FroggyImage U-Net.")
    parser.add_argument("--steps", type=int, default=5000,
                        help="Target total training step, including any resumed steps.")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--lr", type=float, default=2e-4)
    parser.add_argument("--min-lr", type=float, default=1e-5,
                        help="Final learning rate after cosine decay.")
    parser.add_argument("--warmup-steps", type=int, default=0,
                        help="Linear learning-rate warmup steps.")
    parser.add_argument("--ema-decay", type=float, default=0.999,
                        help="Exponential moving average decay (0 disables EMA).")
    parser.add_argument("--amp", action="store_true",
                        help="Enable mixed precision on CUDA devices (no-op on CPU).")
    parser.add_argument("--timesteps", type=int, default=500)
    parser.add_argument("--device", default="auto")
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--best-checkpoint", default=None,
                        help="Path for best validation-loss checkpoint (default: <checkpoint>-best.pt).")
    parser.add_argument("--resume", action="store_true",
                        help="Resume model, EMA, optimizer, and RNG state from --checkpoint.")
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

    if args.base < 8 or args.base % 8 != 0:
        parser.error("--base must be a positive multiple of 8")
    if args.steps < 1 or args.batch_size < 1 or args.timesteps < 1:
        parser.error("--steps, --batch-size, and --timesteps must be positive")
    if args.save_every < 0 or args.log_every < 1 or args.eval_every < 0 or args.sample_every < 0:
        parser.error("save/evaluation/sample intervals must be non-negative; --log-every must be positive")
    if args.sample_steps < 1:
        parser.error("--sample-steps must be positive")
    if args.warmup_steps < 0:
        parser.error("--warmup-steps must be non-negative")
    if args.lr <= 0 or args.min_lr < 0 or args.min_lr > args.lr:
        parser.error("Require 0 <= --min-lr <= --lr and --lr > 0")
    if not 0.0 <= args.ema_decay < 1.0:
        parser.error("--ema-decay must be in [0, 1)")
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
    use_amp = bool(args.amp and device.startswith("cuda") and torch.cuda.is_available())
    scaler = torch.amp.GradScaler("cuda") if use_amp else None

    if args.require_provenance and inspect_dataset(args.data, require_provenance=True):
        raise SystemExit("Dataset provenance validation failed; training was not started.")

    dataset = CaptionedImages(args.data)
    print(f"Exact duplicate files excluded from training: {dataset.duplicates_removed}")
    if args.split_file:
        train_dataset, validation_dataset = load_split_indices(dataset, args.split_file)
    else:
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
          f"{len(validation_dataset) if validation_dataset is not None else 0} validation "
          f"(base={args.base})")

    model = FroggyImage(base=args.base).to(device)
    ema_model = copy.deepcopy(model).eval() if args.ema_decay > 0.0 else None
    if ema_model is not None:
        for param in ema_model.parameters():
            param.requires_grad_(False)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr)
    step = 0
    best_val_loss = None
    best_step = None

    checkpoint_path = Path(args.checkpoint)
    best_checkpoint_path = (
        Path(args.best_checkpoint)
        if args.best_checkpoint
        else checkpoint_path.with_name(f"{checkpoint_path.stem}-best{checkpoint_path.suffix}")
    )

    if args.resume:
        if not checkpoint_path.is_file():
            raise SystemExit(f"Cannot resume: checkpoint not found: {checkpoint_path}")
        checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=True)
        if int(checkpoint["timesteps"]) != args.timesteps:
            raise SystemExit(
                f"Checkpoint uses {checkpoint['timesteps']} timesteps, "
                f"but --timesteps is {args.timesteps}."
            )
        ckpt_base = int(checkpoint.get("base", 64))
        if ckpt_base != args.base:
            raise SystemExit(
                f"Checkpoint uses base={ckpt_base}, but --base is {args.base}."
            )
        model.load_state_dict(checkpoint["model"])
        if ema_model is not None and "ema_model" in checkpoint:
            ema_model.load_state_dict(checkpoint["ema_model"])
        elif ema_model is not None:
            ema_model.load_state_dict(checkpoint["model"])
        if "optimizer" in checkpoint:
            optimizer.load_state_dict(checkpoint["optimizer"])
        step = int(checkpoint.get("step", 0))
        best_val_loss = checkpoint.get("best_val_loss")
        best_step = checkpoint.get("best_step")
        restore_checkpoint_rng(checkpoint, generator)
        print(f"Resumed from {checkpoint_path} at step {step}")

    if step >= args.steps:
        print(f"Checkpoint is already at step {step}; target is {args.steps}. Nothing to do.")
        return

    alpha_bars = build_alpha_bars(args.timesteps, device=device)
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

            next_step = step + 1
            lr = compute_learning_rate(next_step, args.lr, args.min_lr, args.steps, args.warmup_steps)
            for group in optimizer.param_groups:
                group["lr"] = lr

            optimizer.zero_grad(set_to_none=True)
            if use_amp:
                with torch.amp.autocast("cuda"):
                    predicted_noise = model(noisy_images, timestep, tokens)
                    loss = F.mse_loss(predicted_noise, noise)
                if not torch.isfinite(loss):
                    raise RuntimeError(f"Non-finite training loss at step {next_step}: {loss.item()}")
                scaler.scale(loss).backward()
                scaler.unscale_(optimizer)
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
                scaler.step(optimizer)
                scaler.update()
            else:
                predicted_noise = model(noisy_images, timestep, tokens)
                loss = F.mse_loss(predicted_noise, noise)
                if not torch.isfinite(loss):
                    raise RuntimeError(f"Non-finite training loss at step {next_step}: {loss.item()}")
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
                optimizer.step()
            step = next_step
            update_ema(ema_model, model, args.ema_decay)

            if step % args.log_every == 0 or step == 1:
                elapsed = time.monotonic() - training_started
                print(f"step {step}/{args.steps} loss={loss.item():.4f} lr={lr:.2e} elapsed={elapsed:.1f}s")
                append_metrics(args.metrics_file, {
                    "event": "train", "step": step, "target_steps": args.steps,
                    "loss": float(loss.item()), "elapsed_seconds": round(elapsed, 3),
                    "learning_rate": float(lr),
                })

            if args.eval_every and validation_loader and step % args.eval_every == 0:
                eval_model = ema_model if ema_model is not None else model
                validation_loss = evaluate(
                    eval_model, validation_loader, alpha_bars, args.timesteps,
                    device, args.seed + step
                )
                print(f"step {step}/{args.steps} validation_loss={validation_loss:.4f}")
                append_metrics(args.metrics_file, {
                    "event": "validation", "step": step,
                    "noise_prediction_mse": float(validation_loss),
                })
                if best_val_loss is None or validation_loss < best_val_loss:
                    best_val_loss = validation_loss
                    best_step = step
                    save_checkpoint(
                        best_checkpoint_path, model, optimizer, step,
                        args.timesteps, args.base, args.seed, generator,
                        ema_model=ema_model, best_val_loss=best_val_loss,
                        best_step=best_step,
                    )
                    print(f"Saved best checkpoint ({validation_loss:.4f}): {best_checkpoint_path}")
                    append_metrics(args.metrics_file, {
                        "event": "best_checkpoint", "step": step,
                        "noise_prediction_mse": float(validation_loss),
                        "path": str(best_checkpoint_path),
                    })

            if args.sample_every and step % args.sample_every == 0:
                sample_model = ema_model if ema_model is not None else model
                sample_path = Path(args.sample_dir) / f"step-{step:08d}.png"
                save_sample_grid(
                    sample_model, alpha_bars, args.timesteps, device, sample_path,
                    args.sample_prompts, args.seed + step, args.sample_steps,
                    args.guidance_scale
                )
                print(f"Saved sample grid: {sample_path}")

            if args.save_every and step % args.save_every == 0:
                save_checkpoint(
                    args.checkpoint, model, optimizer, step,
                    args.timesteps, args.base, args.seed, generator,
                    ema_model=ema_model, best_val_loss=best_val_loss,
                    best_step=best_step,
                )
                print(f"Saved recovery checkpoint: {args.checkpoint}")

            if step >= args.steps:
                break

    save_checkpoint(
        args.checkpoint, model, optimizer, step,
        args.timesteps, args.base, args.seed, generator,
        ema_model=ema_model, best_val_loss=best_val_loss,
        best_step=best_step,
    )
    print(f"Saved checkpoint: {args.checkpoint}")


if __name__ == "__main__":
    main()
