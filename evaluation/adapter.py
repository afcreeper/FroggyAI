"""Run an FCT 1.4 checkpoint as a chat model, without modifying model code.

Calls the model directly: no knowledge retrieval, canned fallback or response
guard, so scores reflect the checkpoint alone.
"""
from __future__ import annotations

import sys
from pathlib import Path

import torch

DEFAULT_MODEL_DIR = Path(__file__).resolve().parents[1] / "model" / "versions" / "fct-1.4"


class FCT14Chat:
    def __init__(self, model, tokenizer, device: str = "cpu"):
        self.model = model.to(device).eval()
        self.tokenizer = tokenizer
        self.device = device
        names = ("<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>")
        self.ids = {name: tokenizer.token_to_id(name) for name in names}
        if any(value is None for value in self.ids.values()):
            raise ValueError("Tokenizer is missing FCT 1.4 chat special tokens")

    @classmethod
    def load(cls, checkpoint: str, tokenizer: str, model_dir: Path = DEFAULT_MODEL_DIR, device: str = "cpu"):
        sys.path.insert(0, str(model_dir))
        from model import FCT14
        from tokenizer import load_tokenizer, verify_tokenizer_matches_checkpoint

        data = torch.load(checkpoint, map_location="cpu", weights_only=True)
        if data.get("architecture") != FCT14.architecture:
            raise ValueError("Not an FCT 1.4 checkpoint")
        tok = load_tokenizer(tokenizer)
        verify_tokenizer_matches_checkpoint(
            tok,
            tokenizer,
            data,
            warn_fn=lambda message: print(message, file=sys.stderr),
        )
        model = FCT14(**data["model_config"])
        model.load_state_dict(data["model_state"])
        return cls(model, tok, device)

    def encode(self, messages: list[dict]) -> list[int]:
        """Same token layout as finetune.py, ending with the assistant marker."""
        tokens = [self.ids["<|bos|>"]]
        for message in messages:
            role = message["role"]
            tokens.append(self.ids[f"<|{role}|>"])
            tokens += self.tokenizer.encode(message["content"], add_special_tokens=False).ids
            if role == "assistant":
                tokens.append(self.ids["<|eos|>"])
        tokens.append(self.ids["<|assistant|>"])
        return tokens

    @torch.no_grad()
    def reply(self, messages: list[dict], max_new_tokens: int = 64) -> dict:
        """Greedy (deterministic) decoding that stops at end-of-turn."""
        limit = self.model.config["block_size"] - max_new_tokens + 1
        if limit < 4:
            raise ValueError("max_new_tokens leaves no room for the prompt")
        kept = list(messages)
        while len(self.encode(kept)) > limit and len(kept) > 1:
            kept.pop(0)
            while len(kept) > 1 and kept[0]["role"] != "user":
                kept.pop(0)
        tokens = self.encode(kept)
        truncated = len(kept) != len(messages) or len(tokens) > limit
        if len(tokens) > limit:
            # One huge message: keep its markers and the end of its text.
            tokens = [self.ids["<|bos|>"], self.ids["<|user|>"]] + tokens[-(limit - 2):]
        generated, stopped = [], False
        for _ in range(max_new_tokens):
            x = torch.tensor([tokens + generated], device=self.device)
            logits, _ = self.model(x)
            next_id = int(logits[0, -1].argmax())
            if next_id in (self.ids["<|eos|>"], self.ids["<|user|>"]):
                stopped = True
                break
            generated.append(next_id)
        text = self.tokenizer.decode(generated, skip_special_tokens=True).strip()
        return {"text": text, "stopped": stopped, "truncated": truncated}
