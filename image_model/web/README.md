# FroggyImage browser prototype

This folder adds a browser-only **inference** path for the existing FroggyImage
PyTorch model. It does not replace the original training code.

## Stack

- Python + PyTorch: train the original model and export its checkpoint.
- ONNX: portable model format exchanged between Python and JavaScript.
- JavaScript: browser UI, prompt encoding, diffusion sampling loop.
- ONNX Runtime Web + WebAssembly: run the neural network on the visitor's CPU.

No GPU server, Python server, image API, or Cloudflare Worker is used for browser
inference. The ONNX Runtime Web JavaScript package is loaded from jsDelivr.

## 1. Train a checkpoint

From the repository root, install the existing requirements and train with your
captioned dataset:

```bash
python -m pip install -r image_model/requirements.txt
python image_model/train.py --data image_model/data --steps 5000 --device cpu
```

CPU training can be very slow. A checkpoint trained from random initialization
is required; the browser demo cannot generate meaningful images from random
weights.

## 2. Export to ONNX

Install the ONNX exporter package if it is not already installed:

```bash
python -m pip install onnx
python image_model/export_onnx.py
```

This creates:
- `image_model/web/froggy-image.onnx`
- `image_model/web/froggy-image.json`

The generated model file is intentionally not committed to Git: it is a
training artifact and may be large.

## 3. Run the browser demo

Serve the repository from a local HTTP server (ES modules and model loading
should not be tested from a `file://` URL):

```bash
python -m http.server 8000
```

Open `http://localhost:8000/image_model/web/`, select the ONNX file and its
matching JSON config, enter a prompt, and generate. The ONNX file is read into
browser memory and executed with the WASM CPU backend.

The demo can also be hosted as static files. Users need to select or otherwise
receive the model artifact; the repository does not include trained weights.

The browser sampler builds its cumulative alpha-bar schedule from the same linear beta endpoints (1e-4 to 0.02) as Python training; a Node test guards this schedule contract. The pure browser sampler helpers have dependency-free Node.js tests. Run them
from the repository root with:

```bash
node --test image_model/web/sampler.test.mjs
```

The GitHub Actions browser integration job also creates a small, randomly
initialized base-8 FroggyImage checkpoint, exports it through the production
`export_onnx.py` path, and exercises that ONNX artifact in Chromium, Firefox,
and WebKit. This checks the actual model graph and browser runtime wiring across
three browser engines; it does not test image quality or replace training on a
licensed captioned dataset.

The UI and inference worker share the same model-config validator, so malformed
metadata is rejected before ONNX Runtime attempts to load the model. The worker
also checks the loaded ONNX graph's actual input and output names before marking
it ready; mismatched interfaces are rejected with a specific error.

The browser worker caches the alpha-bar schedule at load time, reuses its paired
image/timestep/prompt tensor inputs plus its guidance and in-place DDIM buffers
across sequential denoising steps, disposes ONNX tensors after use, and supports
cooperative cancellation via the **Cancel** button. After loading, the UI
displays model metadata (`base_channels`, `timesteps`, `training_step`, EMA
status, `best_val_loss`, and `license`) and labels checkpoints under 1,000 steps
as experimental/under-trained. The UI reports measured ONNX inference time and
average time per step separately from sampling overhead. Each browser-engine
integration test runs against a CI-trained `base=8` sanity checkpoint (6 steps
on a CC0 synthetic geometric dataset, packaged via `package_release.py`),
performs three sequential generations, and writes a browser-specific
`froggyimage-browser-smoke-benchmark` artifact containing the timing JSON,
`metrics.jsonl`, `gallery.png`, `gallery.json`, `RELEASE_CARD.md`, and
`SHA256SUMS.txt`. Artifacts are retained for 14 days and verify pipeline
regressions rather than trained-model quality or real-device speed.

The browser UI exposes classifier-free guidance strength (0–20, default 1.5)
and an optional **Clamp predicted clean sample (`x0`) to `[-1, 1]`** toggle
(unchecked by default to preserve exact reference-vector behavior).
The worker evaluates unconditional and prompt-conditioned predictions together
in a two-item batch. This requires a checkpoint trained with condition dropout
(e.g. `--condition-dropout 0.1`); older checkpoints have no reliable learned
unconditional condition, so guidance may not improve their outputs.

## Important limitations

- The original network is 64×64 and randomly initialized until trained.
- Browser inference speed depends on the visitor's CPU and available memory.
- This demo uses a basic deterministic DDIM-style reduced-step sampler with
  classifier-free guidance; quality and numerical parity with the original
  PyTorch sampler must be tested.
- It is a prototype, not a claim of production image quality.
- The model is local after selection, but the ONNX Runtime JavaScript package
  is fetched from jsDelivr. Self-host the runtime assets if fully offline use
  is required.
- The Python exporter uses the existing checkpoint format. Training still
  happens in Python; this version does not train inside the browser.


The browser integration workflow runs the same exported-model smoke test in
Chromium, Firefox, and WebKit. This is a compatibility smoke test, not a
comprehensive device matrix: actual CPU speed and memory should still be
measured on representative desktop and mobile hardware before release.
