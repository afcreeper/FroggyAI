"""Qwen-backed FCT inference adapter."""
from __future__ import annotations

import os
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer


class QwenFCT:
    """FCT adapter around the official Qwen tokenizer and causal language model."""

    def __init__(self, model_path: str | Path, device: torch.device):
        self.model_path = str(model_path)
        self.device = device
        local_only = os.getenv("FCT_QWEN_LOCAL_FILES_ONLY", "1").lower() not in {"0", "false", "no"}
        self.tokenizer = AutoTokenizer.from_pretrained(
            self.model_path, local_files_only=local_only, trust_remote_code=False
        )
        self.model = AutoModelForCausalLM.from_pretrained(
            self.model_path,
            local_files_only=local_only,
            trust_remote_code=False,
            torch_dtype=torch.float16 if device.type == "cuda" else torch.float32,
        ).to(device)
        self.model.eval()

    @classmethod
    def from_pretrained(cls, model_path: str | Path, device: torch.device) -> "QwenFCT":
        if not Path(model_path).is_dir():
            raise FileNotFoundError(
                f"Qwen model directory not found: {model_path}. "
                "Add the complete Qwen2.5-0.5B-Instruct model files first."
            )
        return cls(model_path, device)

    @torch.inference_mode()
    def generate_chat(
        self, messages: list[dict[str, str]], max_new_tokens: int = 96,
        temperature: float = 0.7, top_k: int = 40,
    ) -> str:
        prompt = self.tokenizer.apply_chat_template(
            messages, tokenize=True, add_generation_prompt=True,
            return_tensors="pt",
        ).to(self.device)
        options = {
            "max_new_tokens": max_new_tokens,
            "pad_token_id": (self.tokenizer.pad_token_id\n                if self.tokenizer.pad_token_id is not None\n                else self.tokenizer.eos_token_id),
            "eos_token_id": self.tokenizer.eos_token_id,
            "do_sample": temperature > 0,
        }
        if temperature > 0:
            options["temperature"] = temperature
            if top_k > 0:
                options["top_k"] = top_k
        output = self.model.generate(prompt, **options)
        return self.tokenizer.decode(
            output[0, prompt.shape[1]:], skip_special_tokens=True
        ).strip()
