"""FCT 1.4: decoder-only Transformer with cached RoPE, GQA, RMSNorm and SwiGLU.

Fresh architecture. Checkpoints are tokenizer-versioned and are not compatible
with FCT 1.0, 1.3 or 2.0 weights.
"""
from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = 1e-6):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.eps = eps

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return x * torch.rsqrt(x.float().pow(2).mean(-1, keepdim=True) + self.eps).to(x.dtype) * self.weight


def rotate_half(x: torch.Tensor) -> torch.Tensor:
    a, b = x.chunk(2, dim=-1)
    return torch.cat((-b, a), dim=-1)


def apply_rope(q: torch.Tensor, k: torch.Tensor, positions: torch.Tensor):
    """Apply rotary position embeddings to [batch, heads, sequence, head_dim]."""
    dim = q.size(-1)
    inv_freq = 1.0 / (10000 ** (torch.arange(0, dim, 2, device=q.device).float() / dim))
    angles = torch.outer(positions.float(), inv_freq)
    angles = torch.cat((angles, angles), dim=-1)
    cos = angles.cos()[None, None, :, :].to(q.dtype)
    sin = angles.sin()[None, None, :, :].to(q.dtype)
    return q * cos + rotate_half(q) * sin, k * cos + rotate_half(k) * sin


class GroupedQueryAttention(nn.Module):
    def __init__(
        self, dim: int, num_heads: int, num_kv_heads: int, dropout: float,
        max_seq_len: int = 1024,
    ):
        super().__init__()
        if dim % num_heads or num_heads % num_kv_heads:
            raise ValueError("dim must divide num_heads, and num_heads must divide evenly by num_kv_heads")
        if (dim // num_heads) % 2:
            raise ValueError("RoPE requires an even attention head dimension")
        if max_seq_len < 1:
            raise ValueError("max_seq_len must be positive")
        self.num_heads = num_heads
        self.num_kv_heads = num_kv_heads
        self.head_dim = dim // num_heads
        self.dropout = dropout
        self.max_seq_len = max_seq_len
        self.q_proj = nn.Linear(dim, num_heads * self.head_dim, bias=False)
        self.k_proj = nn.Linear(dim, num_kv_heads * self.head_dim, bias=False)
        self.v_proj = nn.Linear(dim, num_kv_heads * self.head_dim, bias=False)
        self.out_proj = nn.Linear(dim, dim, bias=False)

        # RoPE values are deterministic derived data, not learned parameters.
        # Non-persistent buffers keep old checkpoint state_dicts compatible.
        inv_freq = 1.0 / (
            10000 ** (torch.arange(0, self.head_dim, 2, dtype=torch.float32) / self.head_dim)
        )
        positions = torch.arange(max_seq_len, dtype=torch.float32)
        angles = torch.outer(positions, inv_freq)
        angles = torch.cat((angles, angles), dim=-1)
        self.register_buffer("rope_cos", angles.cos()[None, None, :, :], persistent=False)
        self.register_buffer("rope_sin", angles.sin()[None, None, :, :], persistent=False)

    def forward(
        self,
        x: torch.Tensor,
        past_key_value: tuple[torch.Tensor, torch.Tensor] | None = None,
        use_cache: bool = False,
    ):
        b, t, _ = x.shape
        past_len = 0
        past_k = past_v = None
        if past_key_value is not None:
            if not use_cache:
                raise ValueError("past_key_value requires use_cache=True")
            if t != 1:
                raise ValueError("Cached decoding accepts exactly one new token per layer")
            if not isinstance(past_key_value, (tuple, list)) or len(past_key_value) != 2:
                raise ValueError("past_key_value must contain key and value tensors")
            past_k, past_v = past_key_value
            expected_prefix = (b, self.num_kv_heads)
            if (
                past_k.ndim != 4
                or past_v.shape != past_k.shape
                or tuple(past_k.shape[:2]) != expected_prefix
                or past_k.size(-1) != self.head_dim
            ):
                raise ValueError("past_key_value has an incompatible shape")
            past_len = past_k.size(-2)

        if past_len + t > self.max_seq_len:
            raise ValueError("Cached sequence exceeds configured RoPE cache length")

        q = self.q_proj(x).view(b, t, self.num_heads, self.head_dim).transpose(1, 2)
        k = self.k_proj(x).view(b, t, self.num_kv_heads, self.head_dim).transpose(1, 2)
        v = self.v_proj(x).view(b, t, self.num_kv_heads, self.head_dim).transpose(1, 2)

        # Offset RoPE positions by the number of tokens already in the cache.
        cos = self.rope_cos[:, :, past_len:past_len + t, :].to(dtype=q.dtype)
        sin = self.rope_sin[:, :, past_len:past_len + t, :].to(dtype=q.dtype)
        q = q * cos + rotate_half(q) * sin
        k = k * cos + rotate_half(k) * sin

        if past_k is not None:
            k = torch.cat((past_k, k), dim=-2)
            v = torch.cat((past_v, v), dim=-2)

        present = (k, v) if use_cache else None

        # Cache compact KV heads. Expand only for the attention operation.
        repeats = self.num_heads // self.num_kv_heads
        k_attn = k.repeat_interleave(repeats, dim=1)
        v_attn = v.repeat_interleave(repeats, dim=1)

        # A cached query is exactly the newest token, so every key in its cache
        # is in the causal past (or is the current token). PyTorch's is_causal
        # mask is upper-left aligned for non-square matrices, so use it only
        # during the initial full-sequence prefill.
        y = F.scaled_dot_product_attention(
            q,
            k_attn,
            v_attn,
            dropout_p=self.dropout if self.training else 0.0,
            is_causal=(past_len == 0),
        )
        output = self.out_proj(y.transpose(1, 2).contiguous().view(b, t, -1))
        return (output, present) if use_cache else output


class SwiGLU(nn.Module):
    def __init__(self, dim: int, hidden_dim: int):
        super().__init__()
        self.gate = nn.Linear(dim, hidden_dim, bias=False)
        self.up = nn.Linear(dim, hidden_dim, bias=False)
        self.down = nn.Linear(hidden_dim, dim, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.down(F.silu(self.gate(x)) * self.up(x))


class TransformerBlock(nn.Module):
    def __init__(
        self, dim: int, heads: int, kv_heads: int, hidden_dim: int,
        dropout: float, max_seq_len: int,
    ):
        super().__init__()
        self.attn_norm = RMSNorm(dim)
        self.attn = GroupedQueryAttention(
            dim, heads, kv_heads, dropout, max_seq_len=max_seq_len
        )
        self.ffn_norm = RMSNorm(dim)
        self.ffn = SwiGLU(dim, hidden_dim)
        self.dropout = nn.Dropout(dropout)

    def forward(
        self,
        x: torch.Tensor,
        past_key_value: tuple[torch.Tensor, torch.Tensor] | None = None,
        use_cache: bool = False,
    ):
        if use_cache:
            attn_out, present = self.attn(
                self.attn_norm(x), past_key_value=past_key_value, use_cache=True
            )
            x = x + self.dropout(attn_out)
            x = x + self.dropout(self.ffn(self.ffn_norm(x)))
            return x, present

        x = x + self.dropout(self.attn(self.attn_norm(x)))
        return x + self.dropout(self.ffn(self.ffn_norm(x)))


class FCT14(nn.Module):
    """FCT 1.4 language model. Input IDs come from its paired BPE tokenizer."""

    architecture = "fct-1.4-gqa-rope-swiglu"

    def __init__(
        self, vocab_size: int, block_size: int = 1024, dim: int = 256,
        num_layers: int = 6, num_heads: int = 8, num_kv_heads: int = 2,
        hidden_dim: int = 768, dropout: float = 0.0,
    ):
        super().__init__()
        if vocab_size < 16 or block_size < 1 or dim < 1 or num_layers < 1:
            raise ValueError("Invalid model dimensions")
        if dim % num_heads or num_heads % num_kv_heads:
            raise ValueError("Invalid grouped-query attention dimensions")
        if (dim // num_heads) % 2:
            raise ValueError("RoPE requires an even attention head dimension")
        if hidden_dim < 1:
            raise ValueError("hidden_dim must be positive")
        if not 0 <= dropout < 1:
            raise ValueError("dropout must be in [0, 1)")
        self.config = dict(
            vocab_size=vocab_size, block_size=block_size, dim=dim,
            num_layers=num_layers, num_heads=num_heads, num_kv_heads=num_kv_heads,
            hidden_dim=hidden_dim, dropout=dropout,
        )
        self.token_embedding = nn.Embedding(vocab_size, dim)
        self.embedding_dropout = nn.Dropout(dropout)
        self.layers = nn.ModuleList([
            TransformerBlock(
                dim, num_heads, num_kv_heads, hidden_dim, dropout,
                max_seq_len=block_size,
            )
            for _ in range(num_layers)
        ])
        self.norm = RMSNorm(dim)
        self.lm_head = nn.Linear(dim, vocab_size, bias=False)
        self.lm_head.weight = self.token_embedding.weight
        self.apply(self._init_weights)

    @staticmethod
    def _init_weights(module):
        if isinstance(module, nn.Linear):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)
        elif isinstance(module, nn.Embedding):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)

    def forward(
        self,
        input_ids: torch.Tensor,
        targets: torch.Tensor | None = None,
        past_key_values: tuple[tuple[torch.Tensor, torch.Tensor], ...] | None = None,
        use_cache: bool = False,
    ):
        if input_ids.ndim != 2 or input_ids.size(1) < 1:
            raise ValueError("input_ids must have shape [batch, non-empty sequence]")
        if targets is not None and targets.shape != input_ids.shape:
            raise ValueError("targets must match input_ids shape")
        if past_key_values is not None and not use_cache:
            raise ValueError("past_key_values requires use_cache=True")

        past_len = 0
        if past_key_values is not None:
            if not isinstance(past_key_values, (tuple, list)) or len(past_key_values) != len(self.layers):
                raise ValueError("past_key_values must contain one key/value pair per layer")
            if input_ids.size(1) != 1:
                raise ValueError("Cached decoding accepts exactly one new token")
            if not past_key_values:
                raise ValueError("past_key_values cannot be empty")
            first_key = past_key_values[0][0]
            if first_key.ndim != 4:
                raise ValueError("Cached key tensor has an incompatible shape")
            past_len = first_key.size(-2)
            for pair in past_key_values:
                if not isinstance(pair, (tuple, list)) or len(pair) != 2:
                    raise ValueError("Each cache entry must contain key and value tensors")
                key, value = pair
                if key.ndim != 4 or value.shape != key.shape or key.size(-2) != past_len:
                    raise ValueError("Cache entries must have compatible shapes and lengths")

        if past_len + input_ids.size(1) > self.config["block_size"]:
            raise ValueError("Sequence exceeds configured block_size")

        x = self.embedding_dropout(self.token_embedding(input_ids))
        presents = [] if use_cache else None
        for index, layer in enumerate(self.layers):
            if use_cache:
                past = None if past_key_values is None else past_key_values[index]
                x, present = layer(x, past_key_value=past, use_cache=True)
                presents.append(present)
            else:
                x = layer(x)

        logits = self.lm_head(self.norm(x))
        loss = None
        if targets is not None:
            loss = F.cross_entropy(logits.reshape(-1, logits.size(-1)), targets.reshape(-1), ignore_index=-100)

        if use_cache:
            return logits, loss, tuple(presents)
        return logits, loss

    @torch.no_grad()
    def generate(
        self, input_ids: torch.Tensor, max_new_tokens: int = 128,
        temperature: float = 0.8, top_k: int = 50,
        eos_token_id: int | None = None,
    ):
        if input_ids.ndim != 2 or input_ids.size(1) < 1:
            raise ValueError("input_ids must be a non-empty batch")
        if input_ids.dtype not in (torch.int32, torch.int64):
            raise ValueError("input_ids must contain integer token IDs")
        if temperature <= 0 or max_new_tokens < 0 or top_k < 0:
            raise ValueError("Invalid generation settings")
        if input_ids.min().item() < 0 or input_ids.max().item() >= self.config["vocab_size"]:
            raise ValueError("input_ids contain token IDs outside the vocabulary")
        if eos_token_id is not None and not 0 <= eos_token_id < self.config["vocab_size"]:
            raise ValueError("eos_token_id is outside the vocabulary")
        if max_new_tokens == 0:
            return input_ids

        was_training = self.training
        self.eval()
        try:
            context = input_ids[:, -self.config["block_size"]:]
            logits, _, past_key_values = self(context, use_cache=True)
            finished = torch.zeros(input_ids.size(0), dtype=torch.bool, device=input_ids.device)

            for step in range(max_new_tokens):
                scores = logits[:, -1, :] / temperature
                if top_k:
                    k = min(top_k, scores.size(-1))
                    threshold = torch.topk(scores, k).values[:, -1, None]
                    scores = scores.masked_fill(scores < threshold, float("-inf"))
                next_id = torch.multinomial(F.softmax(scores, dim=-1), 1)

                if eos_token_id is not None:
                    eos = torch.full_like(next_id, eos_token_id)
                    next_id = torch.where(finished[:, None], eos, next_id)
                    finished = finished | next_id.squeeze(1).eq(eos_token_id)

                input_ids = torch.cat((input_ids, next_id), dim=1)
                if eos_token_id is not None and bool(finished.all()):
                    break

                if step + 1 < max_new_tokens:
                    cached_len = past_key_values[0][0].size(-2)
                    if cached_len < self.config["block_size"]:
                        # Only the newly generated token needs another forward pass.
                        logits, _, past_key_values = self(
                            next_id, past_key_values=past_key_values, use_cache=True
                        )
                    else:
                        # Preserve the original sliding-window behaviour at the
                        # context boundary by rebuilding the cache for the newest window.
                        context = input_ids[:, -self.config["block_size"]:]
                        logits, _, past_key_values = self(context, use_cache=True)
        finally:
            # Preserve the caller's training/evaluation mode, even on failure.
            self.train(was_training)
        return input_ids
