"""Create a tiny identity ONNX model for end-to-end browser runtime tests."""
import json
from pathlib import Path

import onnx
from onnx import TensorProto, helper

ROOT = Path(__file__).resolve().parent
MODEL = ROOT / "browser-test-model.onnx"
CONFIG = ROOT / "browser-test-model.json"

image = helper.make_tensor_value_info("image", TensorProto.FLOAT, ["batch", 3, 64, 64])
timestep = helper.make_tensor_value_info("timestep", TensorProto.INT64, ["batch"])
tokens = helper.make_tensor_value_info("tokens", TensorProto.INT64, ["batch", 128])
output = helper.make_tensor_value_info("predicted_noise", TensorProto.FLOAT, ["batch", 3, 64, 64])
node = helper.make_node("Identity", ["image"], ["predicted_noise"])
graph = helper.make_graph([node], "FroggyImageBrowserTest", [image, timestep, tokens], [output])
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
}, indent=2) + "\n", encoding="utf-8")
print(f"Created {MODEL} and {CONFIG}")
