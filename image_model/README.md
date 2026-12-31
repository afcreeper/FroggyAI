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

After training a checkpoint, generate a fixed four-prompt gallery and a JSON
diagnostic report:

    python image_model/evaluate.py --checkpoint image_model/checkpoints/froggy-image.pt --seed 1234 --steps 50

The default outputs are written under `image_model/evaluations/`. Keep the seed,
prompts, sampler steps, and guidance scale fixed when comparing checkpoints.
The report includes checkpoint step and basic pixel-distribution diagnostics
that can flag nearly constant or collapsed outputs. These statistics do not
measure semantic prompt alignment, composition, realism, or overall image
quality; inspect the gallery manually. No FID, CLIP score, or other pretrained
feature metric is claimed or silently downloaded.

## Generate with Python

After a checkpoint exists:

    python image_model/generate.py --prompt "A green frog beside a pond, storybook illustration" --sampler ddim --steps 40 --guidance-scale 1.5

`generate.py`, `evaluate.py`, and `export_onnx.py` automatically load EMA weights
(`ema_model`) when present unless `--no-ema` is passed.

## Training upgrades & release packaging

- `train.py` now supports configurable `--base` (verified on `--resume`), `--ema-decay` (default `0.999`), linear warmup + cosine LR decay (`--warmup-steps`, `--min-lr`), CUDA mixed precision (`--amp`), `--best-checkpoint` tracking, and `--split-file` (from `prepare_dataset.py`) while keeping `weights_only=True` safe RNG checkpoint recovery and `--require-provenance`.
- `prepare_dataset.py` cleans images, enforces `--require-license`, deduplicates by SHA-256, center-crops to `64×64`, and emits disjoint `splits.json` + `dataset_manifest.json`.
- `make_synthetic_dataset.py` generates tiny CC0 geometric shape images strictly for end-to-end pipeline sanity checks (not general-purpose training).
- `package_release.py` exports a checksummed browser bundle (`froggy-image.onnx`, `froggy-image.json` with SHA-256 and training metadata, `RELEASE_CARD.md`, and `SHA256SUMS.txt`). Checkpoints under 1,000 steps are labeled `EXPERIMENTAL / UNDER-TRAINED`.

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
reduced-step deterministic sampler; output quality and numerical parity need
testing. The ONNX model is a generated training artifact and is not committed
to the repository. The ONNX Runtime Web package is currently loaded from
jsDelivr, so fully offline use would also require self-hosting those runtime
assets.

## Current limitations and next milestones

1. Obtain a sufficiently large, properly licensed real-world captioned dataset and run full GPU training.
2. Monitor `training.jsonl`, validation MSE, and fixed prompt galleries across checkpoints to tune CFG and sampling steps.
3. Evaluate positional text conditioning and model capacity before considering larger resolutions.
4. Benchmark genuinely trained checkpoints across desktop and mobile browsers before publishing a release.

The model still needs real-world training and visual evaluation. The browser path
and CI sanity-check pipeline verify infrastructure, not general image quality.
