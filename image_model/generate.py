"""Generate a 64x64 image from a prompt using a trained FroggyImage checkpoint."""
import argparse
import torch
from PIL import Image
from froggy_image import FroggyImage, apply_classifier_free_guidance, encode_prompt


@torch.no_grad()
def sample_image(model, prompt, timesteps, device, seed=42, guidance_scale=1.5,
                 sampler="ddim", steps=40, clip_x0=False):
    """Generate a single 64x64 RGB tensor in [-1, 1] using DDIM or DDPM."""
    model.eval()
    generator = torch.Generator(device=device).manual_seed(seed)
    tokens = encode_prompt(prompt).unsqueeze(0).to(device)
    unconditional_tokens = torch.full_like(tokens, 256)
    betas = torch.linspace(1e-4, 0.02, timesteps, device=device)
    alphas = 1.0 - betas
    alpha_bars = torch.cumprod(alphas, dim=0)
    x = torch.randn((1, 3, 64, 64), device=device, generator=generator)

    if sampler == "ddpm":
        for i in reversed(range(timesteps)):
            t = torch.tensor([i], device=device, dtype=torch.long)
            unconditional_noise, conditional_noise = model(
                torch.cat([x, x], dim=0),
                torch.cat([t, t], dim=0),
                torch.cat([unconditional_tokens, tokens], dim=0),
            ).chunk(2, dim=0)
            predicted_noise = apply_classifier_free_guidance(
                unconditional_noise, conditional_noise, guidance_scale
            )
            x = (x - betas[i] / torch.sqrt(1 - alpha_bars[i]) * predicted_noise) / torch.sqrt(alphas[i])
            if i > 0:
                x += torch.sqrt(betas[i]) * torch.randn(
                    x.shape, device=device, dtype=x.dtype, generator=generator
                )
        return x[0]

    schedule = torch.linspace(
        timesteps - 1, 0, min(max(1, steps), timesteps), device=device
    ).long().unique_consecutive()
    for index, current in enumerate(schedule):
        t = torch.tensor([int(current.item())], device=device, dtype=torch.long)
        unconditional_noise, conditional_noise = model(
            torch.cat([x, x], dim=0),
            torch.cat([t, t], dim=0),
            torch.cat([unconditional_tokens, tokens], dim=0),
        ).chunk(2, dim=0)
        predicted_noise = apply_classifier_free_guidance(
            unconditional_noise, conditional_noise, guidance_scale
        )
        alpha_bar = alpha_bars[current]
        previous = schedule[index + 1] if index + 1 < len(schedule) else None
        previous_alpha = alpha_bars[previous] if previous is not None else torch.ones((), device=device)
        predicted_clean = (x - (1 - alpha_bar).sqrt() * predicted_noise) / alpha_bar.sqrt()
        if clip_x0:
            predicted_clean = predicted_clean.clamp(-1.0, 1.0)
        x = previous_alpha.sqrt() * predicted_clean + (1 - previous_alpha).sqrt() * predicted_noise
    return x[0]


@torch.no_grad()
def main():
    p = argparse.ArgumentParser()
    p.add_argument("--prompt", required=True)
    p.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    p.add_argument("--output", default="froggy-image.png")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--sampler", choices=["ddim", "ddpm"], default="ddim")
    p.add_argument("--steps", type=int, default=40,
                   help="Number of denoising steps for DDIM sampling.")
    p.add_argument("--clip-x0", action="store_true",
                   help="Clamp intermediate DDIM predicted clean samples (x0) to [-1, 1].")
    p.add_argument("--no-ema", action="store_true",
                   help="Use raw training weights even if EMA weights are saved.")
    p.add_argument("--guidance-scale", type=float, default=1.5,
                   help="Classifier-free guidance scale; requires training with condition dropout.")
    a = p.parse_args()
    if a.guidance_scale < 0:
        p.error("--guidance-scale must be non-negative")
    if a.steps < 1:
        p.error("--steps must be positive")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    checkpoint = torch.load(a.checkpoint, map_location=device, weights_only=True)
    model = FroggyImage(base=int(checkpoint.get("base", 64))).to(device)
    use_ema = (not a.no_ema) and ("ema_model" in checkpoint)
    model.load_state_dict(checkpoint["ema_model"] if use_ema else checkpoint["model"])
    sample = sample_image(
        model, a.prompt, int(checkpoint["timesteps"]), device,
        seed=a.seed, guidance_scale=a.guidance_scale,
        sampler=a.sampler, steps=a.steps, clip_x0=a.clip_x0,
    )
    pixels = ((sample.clamp(-1, 1) + 1) * 127.5).byte().permute(1, 2, 0).cpu().numpy()
    Image.fromarray(pixels).save(a.output)
    print(f"Saved {a.output} (sampler={a.sampler}, steps={a.steps}, ema={use_ema}, clip_x0={a.clip_x0})")


if __name__ == "__main__":
    main()
