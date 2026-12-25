"""Run an FCT 1.4 checkpoint as a chat model, without modifying model code.

Calls the model directly: no knowledge retrieval, canned fallback or response
guard, so scores reflect the checkpoint alone.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

import torch

DEFAULT_MODEL_DIR = Path(__file__).resolve().parents[1] / "model" / "versions" / "fct-1.4"
_SPECIAL_TEXT = ("<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>")
_SPECIAL_RE = re.compile("(" + "|".join(re.escape(token) for token in _SPECIAL_TEXT) + ")")


class FCT14Chat:
    def __init__(self, model, tokenizer, device: str = "cpu"):
        self.model = model.to(device).eval()
        self.tokenizer = tokenizer
        self.device = device
        names = _SPECIAL_TEXT
        self.ids = {name: tokenizer.token_to_id(name) for name in names}
        if any(value is None for value in self.ids.values()):
            raise ValueError("Tokenizer is missing FCT 1.4 chat special tokens")

    @classmethod
    def load(cls, checkpoint: str, tokenizer: str, model_dir: Path = DEFAULT_MODEL_DIR, device: str = "cpu"):
        model_dir = str(Path(model_dir).resolve())
        if model_dir not in sys.path:
            sys.path.insert(0, model_dir)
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
        model.load_state_dict(data["model_state"], strict=True)
        return cls(model, tok, device)

    def _encode_content(self, content: str) -> list[int]:
        """Encode reserved marker spellings as ordinary text, never control IDs."""
        output: list[int] = []
        for part in _SPECIAL_RE.split(content):
            if not part:
                continue
            if part in _SPECIAL_TEXT:
                # Separate character-level calls prevent the tokenizer from
                # recognizing a literal marker embedded in user content.
                for character in part:
                    output.extend(self.tokenizer.encode(character, add_special_tokens=False).ids)
            else:
                output.extend(self.tokenizer.encode(part, add_special_tokens=False).ids)
        return output

    def encode(self, messages: list[dict]) -> list[int]:
        """Encode chat turns and end with the assistant generation marker."""
        tokens = [self.ids["<|bos|>"]]
        for message in messages:
            role = message.get("role")
            if role not in ("user", "assistant"):
                raise ValueError("role must be 'user' or 'assistant'")
            content = message.get("content")
            if not isinstance(content, str):
                raise ValueError("message content must be a string")
            tokens.append(self.ids[f"<|{role}|>"])
            tokens.extend(self._encode_content(content))
            if role == "assistant":
                tokens.append(self.ids["<|eos|>"])
        tokens.append(self.ids["<|assistant|>"])
        return tokens

    @torch.no_grad()
    def reply(self, messages: list[dict], max_new_tokens: int = 64) -> dict:
        """Greedy cached decoding; stop at EOS, a user marker, or token limit."""
        if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool) or max_new_tokens < 1:
            raise ValueError("max_new_tokens must be an integer greater than or equal to 1")

        block_size = self.model.config["block_size"]
        prompt_limit = block_size - max_new_tokens + 1
        if prompt_limit < 4:
            raise ValueError("max_new_tokens leaves no room for the prompt")

        kept = list(messages)
        while len(self.encode(kept)) > prompt_limit and len(kept) > 1:
            kept.pop(0)
            while len(kept) > 1 and kept[0].get("role") != "user":
                kept.pop(0)
        tokens = self.encode(kept)
        truncated = len(kept) != len(messages) or len(tokens) > prompt_limit
        if len(tokens) > prompt_limit:
            # Preserve the opening structure and final assistant marker while
            # retaining the newest tail of an individually oversized message.
            tokens = [self.ids["<|bos|>"], self.ids["<|user|>"]] + tokens[-(prompt_limit - 2):]

        input_ids = torch.tensor([tokens], dtype=torch.long, device=self.device)
        try:
            logits, _, past_key_values = self.model(input_ids, use_cache=True)
        except TypeError as exc:
            raise RuntimeError(
                "This FCT 1.4 model does not expose the KV-cache API required by the evaluation adapter"
            ) from exc

        generated: list[int] = []
        stop_reason = "max_tokens"
        for step in range(max_new_tokens):
            next_id = int(logits[0, -1].argmax().item())
            if next_id == self.ids["<|eos|>"]:
                stop_reason = "eos"
                break
            if next_id == self.ids["<|user|>"]:
                stop_reason = "user_marker"
                break

            generated.append(next_id)
            if step + 1 < max_new_tokens:
                cached_len = past_key_values[0][0].size(-2)
                next_tensor = torch.tensor([[next_id]], dtype=torch.long, device=self.device)
                if cached_len < block_size:
                    logits, _, past_key_values = self.model(
                        next_tensor, past_key_values=past_key_values, use_cache=True
                    )
                else:
                    # Match full-recompute sliding-window semantics at the
                    # context boundary; positions restart at zero on prefill.
                    context = (tokens + generated)[-block_size:]
                    context_tensor = torch.tensor([context], dtype=torch.long, device=self.device)
                    logits, _, past_key_values = self.model(context_tensor, use_cache=True)

        text = self.tokenizer.decode(generated, skip_special_tokens=True).strip()
        return {
            "text": text,
            "stopped": stop_reason in ("eos", "user_marker"),
            "truncated": truncated,
            "stop_reason": stop_reason,
        }
