"""Export a trained FroggyImage checkpoint for browser inference.

Usage:
  python image_model/export_onnx.py
  python image_model/export_onnx.py --checkpoint image_model/checkpoints/froggy-image.pt --output image_model/web/froggy-image.onnx
"""
import argparse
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", default="image_model/checkpoints/froggy-image.pt")
    parser.add_argument("--output", default="image_model/web/froggy-image.onnx")
    parser.add_argument("--opset", type=int, default=17)
    args = parser.parse_args()

    checkpoint_path = Path(args.checkpoint)
    output_path = Path(args.output)
    if not checkpoint_path.is_file():
        raise SystemExit(f"Checkpoint not found: {checkpoint_path}")

    checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    model = FroggyImage(base=int(checkpoint.get("base", 64)))
    model.load_state_dict(checkpoint["model"])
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
        opset_version=args.opset,
        dynamo=False,
    )

    metadata = {
        "model": "FroggyImage",
        "format": "ONNX",
        "image_size": 64,
        "channels": 3,
        "max_prompt_bytes": 128,
        "timesteps": int(checkpoint["timesteps"]),
        "base_channels": int(checkpoint.get("base", 64)),
        "input_names": ["image", "timestep", "tokens"],
        "output_name": "predicted_noise",
    }
    metadata_path = output_path.with_suffix(".json")
    metadata_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    print(f"Exported model: {output_path}")
    print(f"Exported metadata: {metadata_path}")


if __name__ == "__main__":
    main()
