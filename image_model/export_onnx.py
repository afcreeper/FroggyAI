"""Export a trained FroggyImage checkpoint for browser inference.

Usage:
  python image_model/export_onnx.py
  python image_model/export_onnx.py --checkpoint image_model/checkpoints/froggy-image.pt --output image_model/web/froggy-image.onnx
"""
import argparse
import hashlib
import json
from pathlib import Path

import torch
from torch import nn

from froggy_image import FroggyImage


class BrowserModel(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, image, timestep, tokens):
        return self.model(image, timestep, tokens)


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def export_checkpoint(checkpoint_path, output_path, opset=17, use_ema=True,
                      license_info=None, dataset_summary=None):
    checkpoint_path = Path(checkpoint_path)
    output_path = Path(output_path)
    if not checkpoint_path.is_file():
        raise FileNotFoundError(f"Checkpoint not found: {checkpoint_path}")

    checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    base_channels = int(checkpoint.get("base", 64))
    timesteps = int(checkpoint["timesteps"])
    has_ema = "ema_model" in checkpoint
    loaded_ema = bool(use_ema and has_ema)

    model = FroggyImage(base=base_channels)
    model.load_state_dict(checkpoint["ema_model"] if loaded_ema else checkpoint["model"])
    model.eval()

    output_path.parent.mkdir(parents=True, exist_ok=True)
    sample_image = torch.zeros(1, 3, 64, 64, dtype=torch.float32)
    sample_timestep = torch.zeros(1, dtype=torch.int64)
    sample_tokens = torch.full((1, 128), 256, dtype=torch.int64)

    torch.onnx.export(
        BrowserModel(model),
        (sample_image, sample_timestep, sample_tokens),
        str(output_path),
        input_names=["image", "timestep", "tokens"],
        output_names=["predicted_noise"],
        dynamic_axes={
            "image": {0: "batch"},
            "timestep": {0: "batch"},
            "tokens": {0: "batch"},
            "predicted_noise": {0: "batch"},
        },
        opset_version=opset,
        dynamo=False,
    )

    metadata = {
        "model": "FroggyImage",
        "format": "ONNX",
        "opset": opset,
        "image_size": 64,
        "channels": 3,
        "max_prompt_bytes": 128,
        "timesteps": timesteps,
        "base_channels": base_channels,
        "training_step": int(checkpoint.get("step", 0)),
        "used_ema": loaded_ema,
        "best_val_loss": checkpoint.get("best_val_loss"),
        "sha256": sha256_file(output_path),
        "input_names": ["image", "timestep", "tokens"],
        "output_name": "predicted_noise",
    }
    if license_info:
        metadata["license"] = license_info
    if dataset_summary:
        metadata["dataset"] = dataset_summary

    metadata_path = output_path.with_suffix(".json")
    metadata_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    return output_path, metadata_path, metadata


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--output", default="image_model/web/froggy-image.onnx")
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--no-ema", action="store_true",
                        help="Export raw training weights even if EMA weights are present.")
    parser.add_argument("--license", default=None,
                        help="Optional dataset/model license label to record in metadata.")
    parser.add_argument("--dataset-summary", default=None,
                        help="Optional short dataset description to record in metadata.")
    args = parser.parse_args()

    output_path, metadata_path, _ = export_checkpoint(
        args.checkpoint,
        args.output,
        opset=args.opset,
        use_ema=not args.no_ema,
        license_info=args.license,
        dataset_summary=args.dataset_summary,
    )
    print(f"Exported model: {output_path}")
    print(f"Exported metadata: {metadata_path}")


if __name__ == "__main__":
    main()
