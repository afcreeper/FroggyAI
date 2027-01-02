#!/usr/bin/env python3
"""Download and verify the complete official Qwen model snapshot for FCT."""

from __future__ import annotations

import argparse
from pathlib import Path

from huggingface_hub import snapshot_download


DEFAULT_REPO = "Qwen/Qwen2.5-0.5B-Instruct"
DEFAULT_DIR = Path(__file__).resolve().parents[1] / "model" / "qwen-0.5b"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Download the complete Qwen2.5-0.5B-Instruct repository for FCT."
    )
    parser.add_argument("--repo-id", default=DEFAULT_REPO)
    parser.add_argument("--local-dir", type=Path, default=DEFAULT_DIR)
    parser.add_argument(
        "--revision",
        default="main",
        help="Hugging Face revision to download (default: main).",
    )
    args = parser.parse_args()

    destination = args.local_dir.expanduser().resolve()
    destination.mkdir(parents=True, exist_ok=True)

    print(f"Downloading the complete {args.repo_id} snapshot to {destination}")
    print("This includes model weights, tokenizer files, and configuration.")

    snapshot_download(
        repo_id=args.repo_id,
        revision=args.revision,
        local_dir=str(destination),
    )

    required = ("config.json", "tokenizer_config.json")
    missing = [name for name in required if not (destination / name).is_file()]
    weight_files = sorted(destination.glob("*.safetensors"))

    if missing or not weight_files:
        details = []
        if missing:
            details.append("missing required files: " + ", ".join(missing))
        if not weight_files:
            details.append("no .safetensors weight files were found")
        raise SystemExit(
            "Download finished, but verification failed (" + "; ".join(details) + "). "
            "Check the repository and retry."
        )

    total_bytes = sum(
        path.stat().st_size
        for path in destination.rglob("*")
        if path.is_file()
    )
    print("Download and basic verification complete.")
    print(f"Weight files: {len(weight_files)}")
    print(f"Total local files size: {total_bytes / (1024 ** 3):.2f} GiB")
    print("FCT model path: " + str(destination))
    print("Set FCT_BACKEND=qwen and FCT_QWEN_MODEL_PATH to this directory.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
