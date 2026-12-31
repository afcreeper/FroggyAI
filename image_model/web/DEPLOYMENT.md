# FroggyImage Web Deployment

This directory is deployed as a static browser application from the `main` branch.

## Hosting

- Render static site: `froggyimage-lab`
- Cloudflare Pages: `froggyimage-lab`
- Both deployments publish this directory without a build step.

## Model files

The ONNX model and matching JSON configuration are generated training artifacts and are intentionally not committed to Git. To use image generation, export a trained checkpoint with the FroggyImage ONNX exporter, then provide the matching `.onnx` and `.json` files in the browser UI.

The hosted page is therefore an experimental UI deployment until a trained model artifact is made available. Do not treat deployment success as evidence of image-generation quality.
