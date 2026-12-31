"""Train FroggyImage from random initialization on captioned image files."""
import argparse
import random
from pathlib import Path

from PIL import Image
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset
from torchvision import transforms

from froggy_image import FroggyImage, encode_prompt


class CaptionedImages(Dataset):
    def __init__(self, root, size=64):
        self.files = sorted(
            p for p in Path(root).rglob("*")
            if p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}
        )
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


def save_checkpoint(path, model, optimizer, step, timesteps, base, seed):
    """Write checkpoints atomically so an interrupted save doesn't corrupt the last one."""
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
    }, temporary_path)
    temporary_path.replace(path)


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
    args = parser.parse_args()

    if args.steps < 1 or args.batch_size < 1 or args.timesteps < 1:
        parser.error("--steps, --batch-size, and --timesteps must be positive")
    if args.save_every < 0 or args.log_every < 1:
        parser.error("--save-every must be non-negative and --log-every must be positive")

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(args.seed)

    if args.device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    else:
        device = args.device

    dataset = CaptionedImages(args.data)
    generator = torch.Generator()
    generator.manual_seed(args.seed)
    loader = DataLoader(
        dataset,
        batch_size=args.batch_size,
        shuffle=True,
        drop_last=len(dataset) >= args.batch_size,
        generator=generator,
    )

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
        print(f"Resumed from {checkpoint_path} at step {step}")

    if step >= args.steps:
        print(f"Checkpoint is already at step {step}; target is {args.steps}. Nothing to do.")
        return

    betas = torch.linspace(1e-4, 0.02, args.timesteps, device=device)
    alphas = 1 - betas
    alpha_bars = torch.cumprod(alphas, dim=0)
    model.train()

    while step < args.steps:
        for images, tokens in loader:
            images = images.to(device)
            tokens = tokens.to(device)
            timestep = torch.randint(0, args.timesteps, (images.size(0),), device=device)
            noise = torch.randn_like(images)
            alpha_bar = alpha_bars[timestep].view(-1, 1, 1, 1)
            noisy_images = alpha_bar.sqrt() * images + (1 - alpha_bar).sqrt() * noise

            predicted_noise = model(noisy_images, timestep, tokens)
            loss = F.mse_loss(predicted_noise, noise)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            step += 1

            if step % args.log_every == 0 or step == 1:
                print(f"step {step}/{args.steps} loss={loss.item():.4f}")

            if args.save_every and step % args.save_every == 0:
                save_checkpoint(
                    args.checkpoint, model, optimizer, step,
                    args.timesteps, 64, args.seed
                )
                print(f"Saved recovery checkpoint: {args.checkpoint}")

            if step >= args.steps:
                break

    save_checkpoint(args.checkpoint, model, optimizer, step, args.timesteps, 64, args.seed)
    print(f"Saved checkpoint: {args.checkpoint}")


if __name__ == "__main__":
    main()
