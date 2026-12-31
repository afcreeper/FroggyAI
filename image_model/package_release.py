"""Package a trained FroggyImage checkpoint into a checksummed browser release bundle."""
import argparse
import hashlib
import json
from pathlib import Path

from export_onnx import export_checkpoint


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_release_card(metadata):
    step = int(metadata.get("training_step", 0))
    status = "EXPERIMENTAL / UNDER-TRAINED" if step < 1000 else "TRAINED CANDIDATE (manual visual review required)"
    lines = [
        "# FroggyImage Release Bundle",
        "",
        f"- **Status:** {status}",
        f"- **Model:** {metadata.get('model', 'FroggyImage')} ({metadata.get('image_size', 64)}x{metadata.get('image_size', 64)} RGB)",
        f"- **Base channels:** {metadata.get('base_channels')}",
        f"- **Timesteps:** {metadata.get('timesteps')}",
        f"- **Training step:** {step}",
        f"- **EMA weights exported:** {metadata.get('used_ema')}",
        f"- **Best validation loss:** {metadata.get('best_val_loss')}",
        f"- **ONNX opset:** {metadata.get('opset')}",
        f"- **ONNX SHA-256:** `{metadata.get('sha256')}`",
        f"- **License:** {metadata.get('license', 'UNSPECIFIED')}",
        f"- **Dataset:** {metadata.get('dataset', 'UNSPECIFIED')}",
        "",
        "Load `froggy-image.onnx` and `froggy-image.json` in `image_model/web/` over HTTP.",
        "This release does not load external weights or call hosted image APIs.",
        "",
    ]
    return "\n".join(lines)


def package_release(checkpoint_path, output_dir, opset=17, use_ema=True,
                    license_info=None, dataset_summary=None):
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    onnx_path = out_dir / "froggy-image.onnx"
    _, metadata_path, metadata = export_checkpoint(
        checkpoint_path,
        onnx_path,
        opset=opset,
        use_ema=use_ema,
        license_info=license_info,
        dataset_summary=dataset_summary,
    )
    card_path = out_dir / "RELEASE_CARD.md"
    card_path.write_text(build_release_card(metadata), encoding="utf-8")

    checksum_lines = []
    for artifact in (onnx_path, metadata_path, card_path):
        checksum_lines.append(f"{sha256_file(artifact)}  {artifact.name}")
    checksums_path = out_dir / "SHA256SUMS.txt"
    checksums_path.write_text("\n".join(checksum_lines) + "\n", encoding="utf-8")

    return {
        "onnx": onnx_path,
        "metadata": metadata_path,
        "card": card_path,
        "checksums": checksums_path,
        "metadata_json": metadata,
    }


def main():
    parser = argparse.ArgumentParser(description="Package a FroggyImage checkpoint for browser release.")
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--no-ema", action="store_true")
    parser.add_argument("--license", required=True, help="License label covering model/training data.")
    parser.add_argument("--dataset-summary", required=True, help="Short description of training dataset.")
    args = parser.parse_args()

    bundle = package_release(
        args.checkpoint,
        args.output_dir,
        opset=args.opset,
        use_ema=not args.no_ema,
        license_info=args.license,
        dataset_summary=args.dataset_summary,
    )
    step = int(bundle["metadata_json"].get("training_step", 0))
    if step < 1000:
        print(f"WARNING: checkpoint has only {step} step(s); bundle is marked EXPERIMENTAL / UNDER-TRAINED.")
    print(f"Packaged release bundle in {args.output_dir}")
    print(json.dumps({k: str(v) for k, v in bundle.items() if k != "metadata_json"}, indent=2))


if __name__ == "__main__":
    main()
