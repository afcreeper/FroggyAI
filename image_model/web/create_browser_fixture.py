"""Create an identity fixture or an exported FroggyImage model for browser tests."""
import argparse
import json
import subprocess
import sys
from pathlib import Path

import onnx
from onnx import TensorProto, helper

ROOT = Path(__file__).resolve().parent
MODEL_ROOT = ROOT.parent
MODEL = ROOT / "browser-test-model.onnx"
CONFIG = ROOT / "browser-test-model.json"


def create_identity_fixture():
    image = helper.make_tensor_value_info("image", TensorProto.FLOAT, ["batch", 3, 64, 64])
    timestep = helper.make_tensor_value_info("timestep", TensorProto.INT64, ["batch"])
    tokens = helper.make_tensor_value_info("tokens", TensorProto.INT64, ["batch", 128])
    output = helper.make_tensor_value_info(
        "predicted_noise", TensorProto.FLOAT, ["batch", 3, 64, 64]
    )
    node = helper.make_node("Identity", ["image"], ["predicted_noise"])
    graph = helper.make_graph(
        [node], "FroggyImageBrowserTest", [image, timestep, tokens], [output]
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 9
    onnx.checker.check_model(model)
    onnx.save(model, MODEL)
    CONFIG.write_text(json.dumps({
        "model": "FroggyImage browser integration fixture",
        "format": "ONNX",
        "image_size": 64,
        "channels": 3,
        "max_prompt_bytes": 128,
        "timesteps": 10,
        "base_channels": 8,
        "input_names": ["image", "timestep", "tokens"],
        "output_name": "predicted_noise"
    }, indent=2) + "\\n", encoding="utf-8")
    print(f"Created {MODEL} and {CONFIG}")


def create_exported_model():
    sys.path.insert(0, str(MODEL_ROOT))
    import torch
    from froggy_image import FroggyImage

    checkpoint = ROOT / "browser-test-checkpoint.pt"
    model = FroggyImage(base=8)
    torch.save({
        "model": model.state_dict(),
        "base": 8,
        "timesteps": 100,
    }, checkpoint)
    try:
        subprocess.run([
            sys.executable, str(MODEL_ROOT / "export_onnx.py"),
            "--checkpoint", str(checkpoint),
            "--output", str(MODEL),
        ], check=True, cwd=MODEL_ROOT)
    finally:
        checkpoint.unlink(missing_ok=True)
    print("Created an ONNX model through the production FroggyImage exporter.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--export-model",
        action="store_true",
        help="Export a randomly initialized base-8 FroggyImage checkpoint."
    )
    args = parser.parse_args()
    if args.export_model:
        create_exported_model()
    else:
        create_identity_fixture()
