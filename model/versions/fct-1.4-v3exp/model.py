"""Experimental FCT 1.4-V3Exp: pure-PyTorch trainable Transformer adapting
selected MIT-licensed components from DeepSeek-V3 (inference/model.py):

1. YaRN rotary position scaling (precompute_freqs_cis / apply_rotary_emb).
2. Multi-Head Latent Attention (MLA) with decoupled RoPE and absorbed latent KV cache.
3. Auxiliary-loss-free MoE routing (sigmoid/softmax gate, grouped top-k, bias-based
   load balancing) with shared + routed SwiGLU experts.

See THIRD_PARTY_LICENSE_DEEPSEEK.txt (MIT License, Copyright (c) 2023 DeepSeek).
No DeepSeek pretrained weights, Triton FP8 kernels, or distributed tensor-parallel
dependencies are included. Keeps existing model/versions/fct-1.4/ intact.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Literal, Optional

import torch
import torch.nn as nn
import torch.nn.functional as F


@dataclass
class FCTV3ExpConfig:
    """Compact, single-device trainable defaults for FCT 1.4-V3Exp."""

    vocab_size: int = 16000
    dim: int = 256
    inter_dim: int = 768
    moe_inter_dim: int = 256
    n_layers: int = 6
    n_dense_layers: int = 1
    n_heads: int = 8
    # MLA low-rank compression dimensions
    q_lora_rank: int = 128
    kv_lora_rank: int = 64
    qk_nope_head_dim: int = 24
    qk_rope_head_dim: int = 8
    v_head_dim: int = 32
    # DeepSeekMoE routing parameters
    n_routed_experts: int = 8
    n_shared_experts: int = 1
    n_activated_experts: int = 2
    n_expert_groups: int = 2
    n_limited_groups: int = 1
    score_func: Literal["sigmoid", "softmax"] = "sigmoid"
    route_scale: float = 1.0
    use_bias_balancing: bool = True
    # Context & YaRN RoPE scaling
    max_seq_len: int = 1024
    original_seq_len: int = 1024
    rope_theta: float = 10000.0
    rope_factor: float = 4.0
    beta_fast: int = 32
    beta_slow: int = 1
    mscale: float = 1.0
    # Regularization / norm
    rms_norm_eps: float = 1e-6
    dropout: float = 0.0

    def __post_init__(self) -> None:
        if self.vocab_size < 16 or self.dim < 1 or self.n_layers < 1 or self.n_heads < 1:
            raise ValueError("vocab_size, dim, n_layers, and n_heads must be positive (vocab_size >= 16).")
        if self.qk_rope_head_dim < 2 or self.qk_rope_head_dim % 2 != 0:
            raise ValueError("qk_rope_head_dim must be a positive even integer.")
        if self.qk_nope_head_dim < 1 or self.v_head_dim < 1 or self.kv_lora_rank < 1:
            raise ValueError("qk_nope_head_dim, v_head_dim, and kv_lora_rank must be positive.")
        if self.q_lora_rank < 0:
            raise ValueError("q_lora_rank must be non-negative (0 disables query compression).")
        if not 0 <= self.n_dense_layers <= self.n_layers:
            raise ValueError("n_dense_layers must be in [0, n_layers].")
        if self.n_routed_experts < 1 or not 1 <= self.n_activated_experts <= self.n_routed_experts:
            raise ValueError("n_activated_experts must be in [1, n_routed_experts].")
        if self.n_expert_groups < 1 or self.n_routed_experts % self.n_expert_groups != 0:
            raise ValueError("n_routed_experts must divide evenly by n_expert_groups.")
        if not 1 <= self.n_limited_groups <= self.n_expert_groups:
            raise ValueError("n_limited_groups must be in [1, n_expert_groups].")
        if self.score_func not in ("sigmoid", "softmax"):
            raise ValueError("score_func must be 'sigmoid' or 'softmax'.")
        if not 0.0 <= self.dropout < 1.0:
            raise ValueError("dropout must be in [0, 1).")

    def to_dict(self) -> dict:
        return asdict(self)


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = 1e-6):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.eps = eps

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = x.float() * torch.rsqrt(x.float().pow(2).mean(-1, keepdim=True) + self.eps)
        return (out * self.weight.float()).to(x.dtype)


def precompute_freqs_cis(
    dim: int,
    max_seq_len: int,
    original_seq_len: int,
    base: float = 10000.0,
    factor: float = 4.0,
    beta_fast: int = 32,
    beta_slow: int = 1,
) -> torch.Tensor:
    """Precompute complex rotary embeddings with optional YaRN frequency scaling.

    Adapted from DeepSeek-V3 inference/model.py (MIT License).
    Returns tensor of shape [max_seq_len, dim // 2] with complex64 dtype.
    """
    def find_correction_dim(num_rotations: float) -> float:
        return dim * math.log(original_seq_len / (num_rotations * 2 * math.pi)) / (2 * math.log(base))

    def find_correction_range() -> tuple[int, int]:
        low = math.floor(find_correction_dim(beta_fast))
        high = math.ceil(find_correction_dim(beta_slow))
        return max(low, 0), min(high, dim - 1)

    def linear_ramp_factor(lo: float, hi: float, size: int) -> torch.Tensor:
        if lo == hi:
            hi += 0.001
        return torch.clamp((torch.arange(size, dtype=torch.float32) - lo) / (hi - lo), 0.0, 1.0)

    freqs = 1.0 / (base ** (torch.arange(0, dim, 2, dtype=torch.float32) / dim))
    if max_seq_len > original_seq_len:
        low, high = find_correction_range()
        smooth = 1.0 - linear_ramp_factor(low, high, dim // 2)
        freqs = (freqs / factor) * (1.0 - smooth) + freqs * smooth

    positions = torch.arange(max_seq_len, dtype=torch.float32)
    angles = torch.outer(positions, freqs)
    return torch.polar(torch.ones_like(angles), angles)


def apply_rotary_emb(x: torch.Tensor, freqs_cis: torch.Tensor) -> torch.Tensor:
    """Apply complex rotary embeddings to x of shape [batch, seq, heads, head_dim]."""
    orig_dtype = x.dtype
    x_complex = torch.view_as_complex(x.float().reshape(*x.shape[:-1], -1, 2))
    freqs = freqs_cis.view(1, x.size(1), 1, x_complex.size(-1)).to(x_complex.device)
    out = torch.view_as_real(x_complex * freqs).flatten(3)
    return out.to(orig_dtype)


class MultiHeadLatentAttention(nn.Module):
    """Multi-Head Latent Attention (MLA) adapted from DeepSeek-V3 (MIT License).

    Supports:
    - Full-sequence trainable attention (cache=None), using explicit causal masking.
    - Absorbed latent KV-cache incremental decoding (cache dict holding compact
      `kv` [batch, seq, kv_lora_rank] and `pe` [batch, seq, qk_rope_head_dim]).
    """

    def __init__(self, config: FCTV3ExpConfig):
        super().__init__()
        self.dim = config.dim
        self.n_heads = config.n_heads
        self.q_lora_rank = config.q_lora_rank
        self.kv_lora_rank = config.kv_lora_rank
        self.qk_nope_head_dim = config.qk_nope_head_dim
        self.qk_rope_head_dim = config.qk_rope_head_dim
        self.qk_head_dim = config.qk_nope_head_dim + config.qk_rope_head_dim
        self.v_head_dim = config.v_head_dim
        self.dropout = config.dropout

        if self.q_lora_rank == 0:
            self.wq = nn.Linear(self.dim, self.n_heads * self.qk_head_dim, bias=False)
        else:
            self.wq_a = nn.Linear(self.dim, self.q_lora_rank, bias=False)
            self.q_norm = RMSNorm(self.q_lora_rank, config.rms_norm_eps)
            self.wq_b = nn.Linear(self.q_lora_rank, self.n_heads * self.qk_head_dim, bias=False)

        self.wkv_a = nn.Linear(self.dim, self.kv_lora_rank + self.qk_rope_head_dim, bias=False)
        self.kv_norm = RMSNorm(self.kv_lora_rank, config.rms_norm_eps)
        self.wkv_b = nn.Linear(
            self.kv_lora_rank, self.n_heads * (self.qk_nope_head_dim + self.v_head_dim), bias=False
        )
        self.wo = nn.Linear(self.n_heads * self.v_head_dim, self.dim, bias=False)

        self.softmax_scale = self.qk_head_dim ** -0.5
        if config.max_seq_len > config.original_seq_len:
            mscale = 0.1 * config.mscale * math.log(config.rope_factor) + 1.0
            self.softmax_scale *= mscale * mscale

    def forward(
        self,
        x: torch.Tensor,
        freqs_cis: torch.Tensor,
        mask: Optional[torch.Tensor] = None,
        cache: Optional[dict[str, torch.Tensor]] = None,
    ) -> tuple[torch.Tensor, Optional[dict[str, torch.Tensor]]]:
        bsz, seqlen, _ = x.shape

        if self.q_lora_rank == 0:
            q = self.wq(x)
        else:
            q = self.wq_b(self.q_norm(self.wq_a(x)))
        q = q.view(bsz, seqlen, self.n_heads, self.qk_head_dim)
        q_nope, q_pe = torch.split(q, [self.qk_nope_head_dim, self.qk_rope_head_dim], dim=-1)
        q_pe = apply_rotary_emb(q_pe, freqs_cis)

        kv_raw = self.wkv_a(x)
        kv_latent, k_pe = torch.split(kv_raw, [self.kv_lora_rank, self.qk_rope_head_dim], dim=-1)
        kv_latent = self.kv_norm(kv_latent)
        k_pe = apply_rotary_emb(k_pe.unsqueeze(2), freqs_cis).squeeze(2)

        if cache is not None:
            # Matrix-absorbed latent KV cache (compact memory during autoregressive decoding).
            if "kv" in cache and "pe" in cache:
                kv_all = torch.cat([cache["kv"], kv_latent], dim=1)
                pe_all = torch.cat([cache["pe"], k_pe], dim=1)
            else:
                kv_all = kv_latent
                pe_all = k_pe
            new_cache = {"kv": kv_all, "pe": pe_all}

            wkv_b = self.wkv_b.weight.view(self.n_heads, self.qk_nope_head_dim + self.v_head_dim, self.kv_lora_rank)
            w_k = wkv_b[:, :self.qk_nope_head_dim, :]
            w_v = wkv_b[:, self.qk_nope_head_dim:, :]

            q_absorbed = torch.einsum("bshd,hdc->bshc", q_nope, w_k)
            scores = (
                torch.einsum("bshc,btc->bsht", q_absorbed, kv_all)
                + torch.einsum("bshr,btr->bsht", q_pe, pe_all)
            ) * self.softmax_scale
            if mask is not None:
                scores = scores + mask
            attn = scores.softmax(dim=-1, dtype=torch.float32).to(x.dtype)
            if self.training and self.dropout > 0.0:
                attn = F.dropout(attn, p=self.dropout, training=True)
            out_latent = torch.einsum("bsht,btc->bshc", attn, kv_all)
            out = torch.einsum("bshc,hdc->bshd", out_latent, w_v)
            return self.wo(out.reshape(bsz, seqlen, -1)), new_cache

        # Standard expanded path (fast for parallel full-sequence training).
        q_full = torch.cat([q_nope, q_pe], dim=-1)
        kv_exp = self.wkv_b(kv_latent).view(bsz, seqlen, self.n_heads, self.qk_nope_head_dim + self.v_head_dim)
        k_nope, v = torch.split(kv_exp, [self.qk_nope_head_dim, self.v_head_dim], dim=-1)
        k_full = torch.cat([k_nope, k_pe.unsqueeze(2).expand(-1, -1, self.n_heads, -1)], dim=-1)

        scores = torch.einsum("bshd,bthd->bsht", q_full, k_full) * self.softmax_scale
        if mask is not None:
            scores = scores + mask
        attn = scores.softmax(dim=-1, dtype=torch.float32).to(x.dtype)
        if self.training and self.dropout > 0.0:
            attn = F.dropout(attn, p=self.dropout, training=True)
        out = torch.einsum("bsht,bthd->bshd", attn, v)
        return self.wo(out.reshape(bsz, seqlen, -1)), None


class SwiGLU(nn.Module):
    def __init__(self, dim: int, hidden_dim: int):
        super().__init__()
        self.w1 = nn.Linear(dim, hidden_dim, bias=False)
        self.w2 = nn.Linear(hidden_dim, dim, bias=False)
        self.w3 = nn.Linear(dim, hidden_dim, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.w2(F.silu(self.w1(x)) * self.w3(x))


class DeepSeekMoEGate(nn.Module):
    """Top-k grouped routing gate with auxiliary-loss-free bias balancing.

    Adapted from DeepSeek-V3 inference/model.py (MIT License).
    """

    def __init__(self, config: FCTV3ExpConfig):
        super().__init__()
        self.dim = config.dim
        self.n_experts = config.n_routed_experts
        self.topk = config.n_activated_experts
        self.n_groups = config.n_expert_groups
        self.topk_groups = config.n_limited_groups
        self.score_func = config.score_func
        self.route_scale = config.route_scale
        self.weight = nn.Parameter(torch.empty(config.n_routed_experts, config.dim))
        nn.init.kaiming_uniform_(self.weight, a=math.sqrt(5))
        if config.use_bias_balancing:
            self.register_buffer("bias", torch.zeros(config.n_routed_experts, dtype=torch.float32))
        else:
            self.register_buffer("bias", None)

    def forward(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        logits = F.linear(x, self.weight)
        if self.score_func == "softmax":
            scores = logits.softmax(dim=-1, dtype=torch.float32)
        else:
            scores = logits.float().sigmoid()
        original_scores = scores

        routing_scores = scores + self.bias if self.bias is not None else scores
        if self.n_groups > 1:
            grouped = routing_scores.view(x.size(0), self.n_groups, -1)
            if self.bias is None:
                group_scores = grouped.amax(dim=-1)
            else:
                k_grp = min(2, grouped.size(-1))
                group_scores = grouped.topk(k_grp, dim=-1).values.sum(dim=-1)
            top_group_idx = group_scores.topk(self.topk_groups, dim=-1).indices
            mask = torch.ones(x.size(0), self.n_groups, dtype=torch.bool, device=x.device)
            mask.scatter_(1, top_group_idx, False)
            routing_scores = grouped.masked_fill(mask.unsqueeze(-1), float("-inf")).flatten(1)

        indices = torch.topk(routing_scores, self.topk, dim=-1).indices
        weights = original_scores.gather(1, indices)
        if self.score_func == "sigmoid":
            weights = weights / weights.sum(dim=-1, keepdim=True).clamp(min=1e-9)
        weights = weights * self.route_scale
        return weights.to(x.dtype), indices

    @torch.no_grad()
    def update_load_balance_bias(self, expert_counts: torch.Tensor, step_size: float = 1e-3) -> None:
        """Apply DeepSeek-V3 auxiliary-loss-free bias update rule.

        Overloaded experts have their routing bias decreased by `step_size`;
        underloaded experts have their bias increased by `step_size`.
        """
        if self.bias is None:
            return
        counts = expert_counts.to(device=self.bias.device, dtype=torch.float32)
        mean_count = counts.mean()
        # Positive error (mean - count > 0) means underloaded -> increase bias.
        delta = torch.sign(mean_count - counts) * step_size
        self.bias.add_(delta)


class DeepSeekMoE(nn.Module):
    """DeepSeek-style MoE with routed experts and always-active shared experts."""

    def __init__(self, config: FCTV3ExpConfig):
        super().__init__()
        self.dim = config.dim
        self.n_routed_experts = config.n_routed_experts
        self.gate = DeepSeekMoEGate(config)
        self.experts = nn.ModuleList([
            SwiGLU(config.dim, config.moe_inter_dim)
            for _ in range(config.n_routed_experts)
        ])
        self.shared_experts = (
            SwiGLU(config.dim, config.n_shared_experts * config.moe_inter_dim)
            if config.n_shared_experts > 0
            else None
        )
        self.register_buffer("last_expert_counts", torch.zeros(config.n_routed_experts, dtype=torch.long), persistent=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        orig_shape = x.shape
        flat_x = x.reshape(-1, self.dim)
        weights, indices = self.gate(flat_x)
        counts = torch.bincount(indices.flatten(), minlength=self.n_routed_experts)
        self.last_expert_counts.copy_(counts.detach())

        routed_out = torch.zeros_like(flat_x)
        counts_list = counts.tolist()
        for expert_idx, count in enumerate(counts_list):
            if count == 0:
                continue
            tok_idx, slot_idx = torch.where(indices == expert_idx)
            expert_y = self.experts[expert_idx](flat_x[tok_idx])
            routed_out.index_add_(0, tok_idx, expert_y * weights[tok_idx, slot_idx, None])

        if self.shared_experts is not None:
            routed_out = routed_out + self.shared_experts(flat_x)
        return routed_out.view(orig_shape)


class V3ExpBlock(nn.Module):
    def __init__(self, layer_id: int, config: FCTV3ExpConfig):
        super().__init__()
        self.attn_norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.attn = MultiHeadLatentAttention(config)
        self.ffn_norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.ffn = SwiGLU(config.dim, config.inter_dim) if layer_id < config.n_dense_layers else DeepSeekMoE(config)
        self.dropout = nn.Dropout(config.dropout)

    def forward(
        self,
        x: torch.Tensor,
        freqs_cis: torch.Tensor,
        mask: Optional[torch.Tensor] = None,
        cache: Optional[dict[str, torch.Tensor]] = None,
    ) -> tuple[torch.Tensor, Optional[dict[str, torch.Tensor]]]:
        attn_out, new_cache = self.attn(self.attn_norm(x), freqs_cis, mask=mask, cache=cache)
        x = x + self.dropout(attn_out)
        x = x + self.dropout(self.ffn(self.ffn_norm(x)))
        return x, new_cache


class FCTV3Exp(nn.Module):
    """Experimental single-device FCT model adapting DeepSeek-V3 MLA + YaRN + MoE."""

    architecture = "fct-1.4-v3exp-mla-yarn-moe"

    def __init__(self, config: FCTV3ExpConfig):
        super().__init__()
        self.config = config
        self.token_embedding = nn.Embedding(config.vocab_size, config.dim)
        self.embedding_dropout = nn.Dropout(config.dropout)
        self.layers = nn.ModuleList([V3ExpBlock(i, config) for i in range(config.n_layers)])
        self.norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.lm_head = nn.Linear(config.dim, config.vocab_size, bias=False)
        self.lm_head.weight = self.token_embedding.weight

        freqs = precompute_freqs_cis(
            dim=config.qk_rope_head_dim,
            max_seq_len=config.max_seq_len,
            original_seq_len=config.original_seq_len,
            base=config.rope_theta,
            factor=config.rope_factor,
            beta_fast=config.beta_fast,
            beta_slow=config.beta_slow,
        )
        self.register_buffer("freqs_cis", freqs, persistent=False)
        self.apply(self._init_weights)

    @staticmethod
    def _init_weights(module: nn.Module) -> None:
        if isinstance(module, (nn.Linear, nn.Embedding)):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)

    @torch.no_grad()
    def update_moe_biases(self, step_size: float = 1e-3) -> None:
        """Update auxiliary-loss-free load-balancing biases across all MoE layers."""
        for layer in self.layers:
            if isinstance(layer.ffn, DeepSeekMoE):
                layer.ffn.gate.update_load_balance_bias(layer.ffn.last_expert_counts, step_size=step_size)

    def forward(
        self,
        input_ids: torch.Tensor,
        targets: Optional[torch.Tensor] = None,
        *,
        start_pos: int = 0,
        past_caches: Optional[list[dict[str, torch.Tensor]]] = None,
        use_cache: bool = False,
    ):
        if input_ids.ndim != 2 or input_ids.size(1) < 1:
            raise ValueError("input_ids must have shape [batch, non-empty sequence].")
        seqlen = input_ids.size(1)
        if start_pos < 0 or start_pos + seqlen > self.config.max_seq_len:
            raise ValueError(
                f"Sequence range [{start_pos}, {start_pos + seqlen}) exceeds max_seq_len={self.config.max_seq_len}."
            )
        if targets is not None and targets.shape != input_ids.shape:
            raise ValueError("targets must match input_ids shape.")

        freqs = self.freqs_cis[start_pos:start_pos + seqlen]
        total_len = start_pos + seqlen
        mask: Optional[torch.Tensor] = None
        if seqlen > 1:
            # Causal mask shape [1, seqlen, 1, total_len] matches score shape [b, s, h, t].
            causal = torch.triu(
                torch.full((seqlen, total_len), float("-inf"), device=input_ids.device),
                diagonal=start_pos + 1,
            )
            mask = causal.view(1, seqlen, 1, total_len)

        x = self.embedding_dropout(self.token_embedding(input_ids))
        next_caches: list[dict[str, torch.Tensor]] | None = [] if (use_cache or past_caches is not None) else None
        for idx, layer in enumerate(self.layers):
            layer_cache = None
            if past_caches is not None:
                layer_cache = past_caches[idx]
            elif use_cache:
                layer_cache = {}
            x, updated = layer(x, freqs, mask=mask, cache=layer_cache)
            if next_caches is not None and updated is not None:
                next_caches.append(updated)

        logits = self.lm_head(self.norm(x))
        loss = None
        if targets is not None:
            loss = F.cross_entropy(logits.reshape(-1, logits.size(-1)), targets.reshape(-1), ignore_index=-100)
        if next_caches is not None:
            return logits, loss, next_caches
        return logits, loss

    @torch.no_grad()
    def generate(
        self,
        input_ids: torch.Tensor,
        max_new_tokens: int = 64,
        temperature: float = 0.0,
        top_k: int = 0,
        eos_token_id: Optional[int] = None,
        use_cache: bool = True,
    ) -> torch.Tensor:
        if input_ids.ndim != 2 or input_ids.size(1) < 1:
            raise ValueError("input_ids must be a non-empty batch.")
        if max_new_tokens < 0 or temperature < 0 or top_k < 0:
            raise ValueError("Invalid generation arguments.")
        was_training = self.training
        self.eval()
        out = input_ids
        try:
            caches: Optional[list[dict[str, torch.Tensor]]] = None
            pos = 0
            for step in range(max_new_tokens):
                if use_cache:
                    if step == 0:
                        ctx = out[:, -self.config.max_seq_len:]
                        logits, _, caches = self(ctx, start_pos=0, use_cache=True)
                        pos = ctx.size(1)
                    else:
                        if pos >= self.config.max_seq_len:
                            # Context window full: reset cache cleanly over trailing window.
                            ctx = out[:, -self.config.max_seq_len:]
                            logits, _, caches = self(ctx, start_pos=0, use_cache=True)
                            pos = ctx.size(1)
                        else:
                            logits, _, caches = self(out[:, -1:], start_pos=pos, past_caches=caches)
                            pos += 1
                else:
                    ctx = out[:, -self.config.max_seq_len:]
                    logits, _ = self(ctx)

                scores = logits[:, -1, :]
                if temperature == 0.0:
                    next_id = scores.argmax(dim=-1, keepdim=True)
                else:
                    scores = scores / temperature
                    if top_k:
                        k = min(top_k, scores.size(-1))
                        threshold = torch.topk(scores, k).values[:, -1, None]
                        scores = scores.masked_fill(scores < threshold, float("-inf"))
                    next_id = torch.multinomial(F.softmax(scores, dim=-1), 1)

                out = torch.cat([out, next_id], dim=1)
                if eos_token_id is not None and (next_id == eos_token_id).all().item():
                    break
        finally:
            self.train(was_training)
        return out
