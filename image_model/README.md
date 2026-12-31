# FroggyImage 🐸

FroggyImage is an experimental text-conditioned image model built from a new,
random initialization. It does not load pretrained image-model weights or call
a hosted image-generation API.

## Current prototype

- Small conditional diffusion model (DDPM-style noise prediction).
- Original compact U-Net implementation in `froggy_image.py`.
- Byte-level UTF-8 prompt encoding with sinusoidal positional features, so token order contributes to text conditioning.
- 64x64 RGB training images with optional sidecar captions.
- PyTorch training and sampling scripts.
- Experimental browser inference path in `web/`: Python exports a trained
  checkpoint to ONNX; JavaScript runs it with ONNX Runtime Web and WebAssembly
  on the visitor's CPU.

This is a research/learning prototype, not a capable general-purpose image
generator yet. Image quality depends on training data, training duration,
evaluation, and further model improvements.

## Install

From the repository root:

    python -m venv .venv
    pip install -r image_model/requirements.txt

## Prepare a dataset

Add images and optional same-name caption files under `image_model/data/`.
See `data/README.md`. Use images you have permission to train on and avoid
including private images without permission.

## Validate the dataset before training

Run the dataset checker to catch unreadable images and review missing or
overlong captions before spending time training:

    python image_model/validate_data.py --data image_model/data

For a real training run, record source and license details for every image in
`image_model/data/dataset-manifest.json` and enforce the records:

    python image_model/validate_data.py --data image_model/data --require-provenance

The manifest format and important licensing caveats are documented in
[data/README.md](data/README.md). The manifest records claims supplied by the
dataset maintainer; it does not independently verify or grant image rights.

The checker decodes full image payloads (catching truncated or corrupt files),
checks sidecar captions for invalid UTF-8, reports source image dimensions,
warns on missing/empty/overlong (>128-byte) captions, flags extreme aspect ratios
(>3:1), and detects exact duplicate images by SHA-256 hash so they do not leak
between training and validation splits. Images are still resized to 64x64 by the
training loader.

## Train from scratch

    python image_model/train.py --data image_model/data --steps 5000

For CPU-only training:

    python image_model/train.py --data image_model/data --steps 5000 --device cpu

Training now reserves 10% of the dataset for held-out validation by default and reports validation noise-prediction MSE every 500 steps. Change the fraction with `--validation-split 0.2`, disable it with `--validation-split 0`, or disable periodic evaluation with `--eval-every 0`. Validation loss is a diagnostic metric, not a direct measure of image quality.

Training uses classifier-free condition dropout (10% by default): some captions are replaced with the empty condition so the model learns an unconditional prediction too. Sampling combines unconditional and prompt-conditioned predictions with classifier-free guidance. Adjust training dropout with `--condition-dropout 0.15` and preview strength with `--guidance-scale 2.0` (scale 1 is ordinary conditional prediction; scale 0 is unconditional). Guidance is only meaningful for checkpoints trained with condition dropout; older checkpoints should be retrained for this feature.

Training also saves a 2x2 sample preview grid every 1,000 steps under `image_model/samples/` by default. The previews use four simple prompts and a 50-step deterministic DDIM sampler. Change the interval with `--sample-every 250`, disable previews with `--sample-every 0`, or supply four prompts with `--sample-prompts "prompt one" "prompt two" "prompt three" "prompt four"`. Preview generation adds computation, so it can slow training.

Training saves recovery checkpoints every 500 steps by default. Checkpoints include model and optimizer state plus PyTorch, CUDA, and data-loader RNG state, so resuming restores the saved random streams when the runtime supports them. Resume an interrupted run from the same checkpoint with:

    python image_model/train.py --data image_model/data --steps 5000 --device cpu --resume

For a dataset with completed source/license records, add `--require-provenance` to the training command. Training also excludes exact byte-identical image files before splitting to reduce duplicate leakage. This does not detect visually similar or re-encoded near-duplicates.

`--steps` is the target total step, not the number of additional steps. Use `--save-every 0` to disable periodic recovery saves. Training and validation events are appended to `image_model/metrics/training.jsonl`; change the path with `--metrics-file` or disable it with `--metrics-file ""`. The JSONL file is a local run artifact and should not be committed.

Run the quick model and dataset-validator tests from the repository root with:

    python -m unittest discover -s image_model -p 'test_*.py' -v

GitHub Actions also runs these tests and Python syntax checks whenever files under `image_model/` change.

The model parameters start randomly. A checkpoint is written to
`image_model/checkpoints/froggy-image.pt`. CPU training may be very slow.

## Repeatable prompt-gallery evaluation

After training a checkpoint, generate a fixed prompt gallery and a JSON
diagnostic report. You can pass either positional `--prompts` or a structured
`--prompts-file` (such as `configs/eval_prompts.json`) and sweep CFG scales:

    python image_model/evaluate.py --checkpoint image_model/checkpoints/froggy-image.pt --seed 1234 --steps 50
    python image_model/evaluate.py --checkpoint image_model/checkpoints/froggy-image.pt --prompts-file image_model/configs/eval_prompts.json --guidance-scales 0.0 1.0 1.5 2.5 --steps 20 --clip-x0

The default outputs are written under `image_model/evaluations/`. Keep the seed,
prompts, sampler steps, and guidance scale fixed when comparing checkpoints.
The report records checkpoint metadata, mean generation time per prompt,
mean inter-prompt L2 distance, mean L2 distance from unconditional (`scale=0.0`),
clipped pixel fraction, and basic pixel-distribution diagnostics. These
statistics can flag collapsed or prompt-insensitive outputs, but they do NOT
measure semantic prompt alignment, composition, realism, or overall image
quality; inspect the gallery manually. No FID, CLIP score, or other pretrained
feature metric is claimed or silently downloaded.

## Generate with Python

After a checkpoint exists:

    python image_model/generate.py --prompt "A green frog beside a pond, storybook illustration" --sampler ddim --steps 40 --guidance-scale 1.5 --clip-x0

`generate.py`, `evaluate.py`, and `export_onnx.py` automatically load EMA weights
(`ema_model`) when present unless `--no-ema` is passed. Passing `--clip-x0`
clamps intermediate DDIM `predicted_clean` (`x0`) values to `[-1, 1]` to prevent
out-of-range amplification (it defaults to off to preserve exact compatibility
with existing reference-vector tests).

## Training upgrades, configs, & release packaging

- `train.py` supports configurable `--base` (verified on `--resume`), `--ema-decay` (default `0.999`), linear warmup + cosine LR decay (`--warmup-steps`, `--min-lr`), CUDA mixed precision (`--amp`), `--best-checkpoint` tracking, and `--split-file` (from `prepare_dataset.py`) while keeping `weights_only=True` safe RNG checkpoint recovery and `--require-provenance`.
- `fetch_cc0_dataset.py` (at `image_model/fetch_cc0_dataset.py`) fetches `isPublicDomain is True` CC0-1.0 records from The Met Open Access API v1.1 with whole-word `title`/`objectName` filtering, atomic writes, backoff, and `--resume`.
- `prepare_dataset.py` cleans images, enforces `--require-license`, deduplicates by SHA-256, center-crops to `64×64`, groups perceptual dHash near-duplicates (`--near-duplicate-hamming 4`) so visually similar items stay in the same split, and emits disjoint `splits.json` + `dataset-manifest.json`.
- `audit_dataset.py` audits corruption/truncation, dimensions, aspect ratios, caption UTF-8/byte lengths, exact SHA-256 duplicates, perceptual 64-bit dHash near-duplicates, provenance completeness, and cross-split leakage (exact + near-duplicate).
- `configs/` stores reproducible profiles (`cpu-real-starter.json`, `gpu-full-base64.json`) and the 10-prompt structured evaluation suite (`eval_prompts.json`).
- `make_synthetic_dataset.py` generates tiny CC0 geometric shape images strictly for end-to-end pipeline sanity checks (not general-purpose training).
- `package_release.py` exports a checksummed browser bundle (`froggy-image.onnx`, `froggy-image.json` with SHA-256 and training metadata, `RELEASE_CARD.md`, and `SHA256SUMS.txt`). Checkpoints under 1,000 steps are labeled `EXPERIMENTAL / UNDER-TRAINED`.

## Verified CPU starter run (real CC0-1.0 data)

A small reproducible starter run was executed on a 4-CPU Linux VM (no CUDA GPU)
using `image_model/prepared/met_cc0_v2` (165 Met Open Access CC0-1.0 artworks:
140 train / 25 val, 0 exact duplicates, 4 dHash near-duplicate pairs including
1 cross-split pair of similar cat figurines; artifacts are gitignored and not
committed):

- Training (`base=16`, `timesteps=200`, `batch_size=8`, `ema_decay=0.99`, `200` steps, `25.3s` training elapsed): train loss `1.1228 → 0.2050`; held-out EMA validation MSE `0.9785` (step 50) → `0.7408` (step 100) → `0.4896` (step 150) → `0.3456` (step 200). Resume check on a copy (`200 → 220` steps) reached validation MSE `0.3118`.
- Evaluation (`configs/eval_prompts.json`, 20 DDIM steps, seed `1234`): mean L2 distance from unconditional rose monotonically with CFG (`0.0` at scale `0.0`, `9.51` at `1.0`, `14.29` at `1.5`, `23.84` at `2.5`; inter-prompt L2 `0.0`, `5.13`, `7.70`, `12.83`).
- Dynamic-range finding: unclipped DDIM `predicted_clean` (`x0`) yielded `52.6%` clipped pixels (`[-7.35, 7.26]`, std `1.59`) on this under-trained `timesteps=200` checkpoint; clamping `x0` to `[-1, 1]` reduced clipping to `2.4%` (`[-1.00, 1.00]`, std `0.58`). Visually, **both** still look like colorful high-frequency noise — NOT recognizable objects.
- Export & parity: `package_release.py` produced a `1,975,183`-byte opset-17 ONNX bundle (`SHA256SUMS.txt` verified, labeled `EXPERIMENTAL / UNDER-TRAINED`), passed `onnx.checker.check_model`, and matched PyTorch (`batch=2`, `max_abs=1.55e-06`).

## Run in a browser without a GPU server

The browser prototype is documented in [web/README.md](web/README.md).

1. Train a checkpoint using the Python instructions above.
2. Export it with `python image_model/export_onnx.py` or bundle it with `python image_model/package_release.py`.
3. Serve the repository over HTTP and open `/image_model/web/`.
4. Select the generated ONNX model and JSON config, then enter a prompt.

The Python model remains the source model. ONNX is the interchange format, and
JavaScript plus ONNX Runtime Web executes inference using WebAssembly on the
visitor's CPU. No Python inference server, dedicated GPU server, Cloudflare
Worker, Workers AI, or hosted image-generation API is required for this
browser inference path.

The browser demo is experimental. It uses the existing 64x64 model and a
reduced-step deterministic DDIM-style sampler (distinct from Python's ancestral
DDPM sampler; their outputs are not claimed to be numerically equivalent). The
ONNX model is a generated training artifact and is not committed to the
repository. The ONNX Runtime Web package is currently loaded from jsDelivr, so
fully offline use would also require self-hosting those runtime assets.

## Current limitations and next milestones

1. **Blocked on GPU hardware and larger data:** Full `base=64` training (`configs/gpu-full-base64.json`, `timesteps=500`, `50,000` steps) requires CUDA GPU compute and thousands+ of diverse licensed images beyond this 165-image museum artwork sample.
2. **Schedule caveat at `timesteps=200`:** Linear beta `1e-4..0.02` leaves `alpha_bar[-1] = 0.1322` (36.4% remaining signal). Use `timesteps=500` (`alpha_bar[-1] ≈ 0.0067`) for full training.
3. **Near-duplicate grouping (completed):** `prepare_dataset.py` groups perceptual dHash near-duplicates (`--near-duplicate-hamming 4`) prior to train/val splitting (verified `0` cross-split leaks on `met_cc0_v2_grouped`: `161` groups, `4` multi-item).
4. **Browser/device benchmarking:** Measure genuinely trained `base=64` checkpoints across real desktop and mobile browsers before publishing a release.

The model still needs large-scale GPU training and visual evaluation. The CPU
starter run and CI sanity-check pipeline verify end-to-end infrastructure and
loss decrease, not general image quality.
