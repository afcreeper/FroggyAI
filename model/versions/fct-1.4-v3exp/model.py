"""Experimental FCT 1.4-V3Exp: pure-PyTorch trainable Transformer adapting
MIT-licensed architectural features from DeepSeek-V3 as a reference:

1. YaRN rotary position scaling (`precompute_freqs_cis`, `apply_rotary_emb`, `mscale`).
2. Multi-Head Latent Attention (MLA) with low-rank Q/KV compression, decoupled RoPE,
   and matrix-absorbed latent KV-cache incremental decoding.
3. Auxiliary-loss-free DeepSeekMoE (`sigmoid`/`softmax` gate, grouped top-k routing,
   dynamic bias-based load balancing, shared + routed SwiGLU experts, MoE stats).
4. Sequential Multi-Token Prediction (MTP) auxiliary heads sharing the tied `lm_head`
   for training supervision and draft-token prediction.
5. Batched variable-length generation with prompt masking, EOS stopping, top-k,
   top-p (nucleus), and DeepSeek-V3 style exponential-race sampling.

See THIRD_PARTY_LICENSE_DEEPSEEK.txt (MIT License, Copyright (c) 2023 DeepSeek).
No DeepSeek pretrained weights, Triton FP8 kernels, or distributed tensor-parallel
dependencies are included. Keeps existing model/versions/fct-1.4/ intact.
"""
from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass
from pathlib import Path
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
    # Sequential Multi-Token Prediction (DeepSeek-V3 §2.2)
    mtp_depth: int = 0
    mtp_loss_weight: float = 0.2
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
        if self.mtp_depth < 0 or self.mtp_loss_weight < 0.0:
            raise ValueError("mtp_depth and mtp_loss_weight must be non-negative.")
        if self.max_seq_len < 1 or self.original_seq_len < 1:
            raise ValueError("max_seq_len and original_seq_len must be positive.")
        if not 0.0 <= self.dropout < 1.0:
            raise ValueError("dropout must be in [0, 1).")

    def to_dict(self) -> dict:
        return asdict(self)

    def to_json(self, path: str | Path) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(self.to_dict(), indent=2) + "\n", encoding="utf-8")

    @classmethod
    def from_json(cls, path: str | Path) -> "FCTV3ExpConfig":
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls(**data)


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


def sample_next_token(
    logits: torch.Tensor,
    temperature: float = 1.0,
    top_k: int = 0,
    top_p: float = 1.0,
) -> torch.Tensor:
    """Sample token IDs from [batch, vocab] logits using DeepSeek-V3 exponential-race sampling.

    Supports greedy (temperature == 0), top-k, and top-p (nucleus) filtering.
    """
    if temperature <= 0.0:
        return logits.argmax(dim=-1)

    scaled = logits.float() / max(temperature, 1e-5)
    if top_k > 0:
        k = min(top_k, scaled.size(-1))
        threshold = torch.topk(scaled, k, dim=-1).values[:, -1, None]
        scaled = scaled.masked_fill(scaled < threshold, float("-inf"))

    if 0.0 < top_p < 1.0:
        sorted_logits, sorted_indices = torch.sort(scaled, descending=True, dim=-1)
        sorted_probs = torch.softmax(sorted_logits, dim=-1)
        cumulative = torch.cumsum(sorted_probs, dim=-1)
        remove_mask = cumulative > top_p
        # Always keep at least the single highest-probability token.
        remove_mask[..., 1:] = remove_mask[..., :-1].clone()
        remove_mask[..., 0] = False
        sorted_logits = sorted_logits.masked_fill(remove_mask, float("-inf"))
        scaled = torch.full_like(scaled, float("-inf")).scatter(-1, sorted_indices, sorted_logits)

    probs = torch.softmax(scaled, dim=-1)
    # DeepSeek-V3 Gumbel-max / exponential-race sampling trick.
    noise = torch.empty_like(probs).exponential_(1.0).clamp(min=1e-12)
    return (probs / noise).argmax(dim=-1)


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
            if "kv" in cache and "pe" in cache:
                kv_all = torch.cat([cache["kv"], kv_latent], dim=1)
                pe_all = torch.cat([cache["pe"], k_pe], dim=1)
            else:
                kv_all = kv_latent
                pe_all = k_pe
            new_cache = {"kv": kv_all, "pe": pe_all}

            wkv_b = self.wkv_b.weight.view(
                self.n_heads, self.qk_nope_head_dim + self.v_head_dim, self.kv_lora_rank
            )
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
    """Top-k grouped routing gate with auxiliary-loss-free bias balancing."""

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
        """Apply DeepSeek-V3 auxiliary-loss-free bias update rule."""
        if self.bias is None:
            return
        counts = expert_counts.to(device=self.bias.device, dtype=torch.float32)
        if counts.sum() == 0:
            return
        mean_count = counts.mean()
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
        self.register_buffer(
            "last_expert_counts",
            torch.zeros(config.n_routed_experts, dtype=torch.long),
            persistent=False,
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        orig_shape = x.shape
        flat_x = x.reshape(-1, self.dim)
        weights, indices = self.gate(flat_x)
        counts = torch.bincount(indices.flatten(), minlength=self.n_routed_experts)
        self.last_expert_counts.copy_(counts.detach())

        routed_out = torch.zeros_like(flat_x)
        for expert_idx, count in enumerate(counts.tolist()):
            if count == 0:
                continue
            tok_idx, slot_idx = torch.where(indices == expert_idx)
            expert_y = self.experts[expert_idx](flat_x[tok_idx])
            routed_out.index_add_(0, tok_idx, expert_y * weights[tok_idx, slot_idx, None])

        if self.shared_experts is not None:
            routed_out = routed_out + self.shared_experts(flat_x)
        return routed_out.view(orig_shape)

    @torch.no_grad()
    def stats(self) -> dict:
        counts = self.last_expert_counts.float()
        total = float(counts.sum().item())
        mean = total / max(1, self.n_routed_experts)
        info = {
            "active_experts": int((counts > 0).sum().item()),
            "total_experts": self.n_routed_experts,
            "max_to_mean_ratio": round(float(counts.max().item() / mean), 3) if mean > 0 else 0.0,
        }
        if self.gate.bias is not None:
            info["bias_min"] = round(float(self.gate.bias.min().item()), 5)
            info["bias_max"] = round(float(self.gate.bias.max().item()), 5)
        return info


class V3ExpBlock(nn.Module):
    def __init__(self, layer_id: int, config: FCTV3ExpConfig, *, force_dense: bool = False):
        super().__init__()
        self.attn_norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.attn = MultiHeadLatentAttention(config)
        self.ffn_norm = RMSNorm(config.dim, config.rms_norm_eps)
        use_dense = force_dense or layer_id < config.n_dense_layers
        self.ffn = SwiGLU(config.dim, config.inter_dim) if use_dense else DeepSeekMoE(config)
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


class MTPModule(nn.Module):
    """Sequential Multi-Token Prediction (MTP) module (DeepSeek-V3 paper §2.2).

    Combines normalized hidden state from depth k-1 with normalized embedding of
    the next token, projects to `dim`, passes through a Transformer block, and
    emits normalized hidden states projected through the shared main `lm_head`.
    """

    def __init__(self, config: FCTV3ExpConfig):
        super().__init__()
        self.h_norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.e_norm = RMSNorm(config.dim, config.rms_norm_eps)
        self.eh_proj = nn.Linear(config.dim * 2, config.dim, bias=False)
        self.block = V3ExpBlock(0, config, force_dense=True)
        self.out_norm = RMSNorm(config.dim, config.rms_norm_eps)

    def forward(
        self,
        prev_hidden: torch.Tensor,
        next_token_emb: torch.Tensor,
        freqs_cis: torch.Tensor,
        mask: Optional[torch.Tensor] = None,
    ) -> torch.Tensor:
        combined = torch.cat([self.h_norm(prev_hidden), self.e_norm(next_token_emb)], dim=-1)
        x = self.eh_proj(combined)
        h, _ = self.block(x, freqs_cis, mask=mask, cache=None)
        return self.out_norm(h)


class FCTV3Exp(nn.Module):
    """Experimental single-device FCT model adapting DeepSeek-V3 features."""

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
        self.mtp_modules = nn.ModuleList([MTPModule(config) for _ in range(config.mtp_depth)])
        self.last_loss_breakdown: dict[str, float] = {}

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

    @torch.no_grad()
    def moe_stats(self) -> list[dict]:
        """Return load-balance diagnostics for every MoE layer."""
        rows = []
        for idx, layer in enumerate(self.layers):
            if isinstance(layer.ffn, DeepSeekMoE):
                rows.append({"layer": idx, **layer.ffn.stats()})
        return rows

    @staticmethod
    def _causal_mask(seqlen: int, total_len: int, start_pos: int, device: torch.device) -> Optional[torch.Tensor]:
        if seqlen <= 1:
            return None
        causal = torch.triu(
            torch.full((seqlen, total_len), float("-inf"), device=device),
            diagonal=start_pos + 1,
        )
        return causal.view(1, seqlen, 1, total_len)

    def _run_backbone(
        self,
        input_ids: torch.Tensor,
        start_pos: int,
        past_caches: Optional[list[dict[str, torch.Tensor]]],
        use_cache: bool,
    ) -> tuple[torch.Tensor, Optional[list[dict[str, torch.Tensor]]]]:
        seqlen = input_ids.size(1)
        freqs = self.freqs_cis[start_pos:start_pos + seqlen]
        mask = self._causal_mask(seqlen, start_pos + seqlen, start_pos, input_ids.device)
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
        return self.norm(x), next_caches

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

        hidden, next_caches = self._run_backbone(input_ids, start_pos, past_caches, use_cache)
        logits = self.lm_head(hidden)
        loss = None

        if targets is not None:
            main_loss = F.cross_entropy(
                logits.reshape(-1, logits.size(-1)), targets.reshape(-1), ignore_index=-100
            )
            loss = main_loss
            mtp_loss_val = 0.0

            if self.mtp_modules and self.config.mtp_loss_weight > 0.0 and start_pos == 0:
                mtp_losses = []
                prev_h = hidden
                # Sequential MTP depth k (1-indexed) predicts targets[:, k:] using
                # prev_h[:, :-1] aligned with token_embedding(targets_or_inputs[:, k:]).
                for k, mtp in enumerate(self.mtp_modules, start=1):
                    if seqlen <= k:
                        break
                    span = seqlen - k
                    next_ids = input_ids[:, k:]
                    shifted_targets = targets[:, k:]
                    # Only include positions where the shifted target is supervised (!= -100).
                    if not (shifted_targets != -100).any():
                        break
                    next_emb = self.embedding_dropout(self.token_embedding(next_ids))
                    mtp_freqs = self.freqs_cis[:span]
                    mtp_mask = self._causal_mask(span, span, 0, input_ids.device)
                    mtp_h = mtp(prev_h[:, :-1, :], next_emb, mtp_freqs, mask=mtp_mask)
                    mtp_logits = self.lm_head(mtp_h)
                    mtp_losses.append(
                        F.cross_entropy(
                            mtp_logits.reshape(-1, mtp_logits.size(-1)),
                            shifted_targets.reshape(-1),
                            ignore_index=-100,
                        )
                    )
                    prev_h = mtp_h
                if mtp_losses:
                    mtp_mean = torch.stack(mtp_losses).mean()
                    mtp_loss_val = float(mtp_mean.detach().item())
                    loss = main_loss + self.config.mtp_loss_weight * mtp_mean

            self.last_loss_breakdown = {
                "main_loss": float(main_loss.detach().item()),
                "mtp_loss": mtp_loss_val,
                "total_loss": float(loss.detach().item()),
            }

        if next_caches is not None:
            return logits, loss, next_caches
        return logits, loss

    @torch.no_grad()
    def mtp_draft(
        self,
        input_ids: torch.Tensor,
        *,
        temperature: float = 0.0,
    ) -> list[torch.Tensor]:
        """Produce greedy/sampled sequential draft tokens from configured MTP heads.

        Returns a list of up to `mtp_depth` tensors, each shaped [batch], predicting
        future tokens beyond the last token of `input_ids`.
        """
        if not self.mtp_modules:
            return []
        was_training = self.training
        self.eval()
        try:
            ctx = input_ids[:, -self.config.max_seq_len:]
            hidden, _ = self._run_backbone(ctx, start_pos=0, past_caches=None, use_cache=False)
            last_h = hidden[:, -1:, :]
            last_tok = sample_next_token(self.lm_head(last_h)[:, -1, :], temperature=temperature)
            drafts: list[torch.Tensor] = [last_tok]
            prev_h = last_h
            prev_tok = last_tok
            base_pos = min(ctx.size(1) - 1, self.config.max_seq_len - 1)
            for k, mtp in enumerate(self.mtp_modules, start=1):
                pos = min(base_pos + k, self.config.max_seq_len - 1)
                emb = self.token_embedding(prev_tok.unsqueeze(1))
                freqs = self.freqs_cis[pos:pos + 1]
                next_h = mtp(prev_h, emb, freqs, mask=None)
                tok = sample_next_token(self.lm_head(next_h)[:, -1, :], temperature=temperature)
                drafts.append(tok)
                prev_h = next_h
                prev_tok = tok
            return drafts
        finally:
            self.train(was_training)

    @torch.no_grad()
    def generate(
        self,
        input_ids: torch.Tensor,
        max_new_tokens: int = 64,
        temperature: float = 0.0,
        top_k: int = 0,
        top_p: float = 1.0,
        eos_token_id: Optional[int] = None,
        use_cache: bool = True,
    ) -> torch.Tensor:
        if input_ids.ndim != 2 or input_ids.size(1) < 1:
            raise ValueError("input_ids must be a non-empty batch.")
        if max_new_tokens < 0 or temperature < 0 or top_k < 0 or not 0.0 < top_p <= 1.0:
            raise ValueError("Invalid generation arguments.")
        was_training = self.training
        self.eval()
        out = input_ids
        try:
            caches: Optional[list[dict[str, torch.Tensor]]] = None
            pos = 0
            for step in range(max_new_tokens):
                if use_cache:
                    if step == 0 or pos >= self.config.max_seq_len:
                        ctx = out[:, -self.config.max_seq_len:]
                        logits, _, caches = self(ctx, start_pos=0, use_cache=True)
                        pos = ctx.size(1)
                    else:
                        logits, _, caches = self(out[:, -1:], start_pos=pos, past_caches=caches)
                        pos += 1
                else:
                    ctx = out[:, -self.config.max_seq_len:]
                    logits, _ = self(ctx)

                next_id = sample_next_token(
                    logits[:, -1, :], temperature=temperature, top_k=top_k, top_p=top_p
                ).unsqueeze(1)
                out = torch.cat([out, next_id], dim=1)
                if eos_token_id is not None and (next_id == eos_token_id).all().item():
                    break
        finally:
            self.train(was_training)
        return out

    @torch.no_grad()
    def generate_batch(
        self,
        prompt_tokens: list[list[int]],
        max_new_tokens: int = 64,
        *,
        eos_token_id: Optional[int] = None,
        temperature: float = 0.0,
        top_k: int = 0,
        top_p: float = 1.0,
    ) -> list[list[int]]:
        """Generate completions for variable-length prompts using prompt masking (DeepSeek-V3 style)."""
        if not prompt_tokens:
            return []
        prompt_lens = [len(p) for p in prompt_tokens]
        if min(prompt_lens) < 1:
            raise ValueError("Each prompt must contain at least one token.")
        if max(prompt_lens) > self.config.max_seq_len:
            raise ValueError(
                f"Prompt length ({max(prompt_lens)}) exceeds max_seq_len ({self.config.max_seq_len})."
            )
        device = next(self.parameters()).device
        total_len = min(self.config.max_seq_len, max(prompt_lens) + max_new_tokens)
        tokens = torch.full((len(prompt_tokens), total_len), -1, dtype=torch.long, device=device)
        for i, seq in enumerate(prompt_tokens):
            tokens[i, :len(seq)] = torch.tensor(seq, dtype=torch.long, device=device)
        prompt_mask = tokens != -1
        # Replace sentinel -1 with 0 for embedding lookup; prompt_mask prevents keeping them.
        safe_tokens = tokens.clamp(min=0)
        finished = torch.zeros(len(prompt_tokens), dtype=torch.bool, device=device)

        was_training = self.training
        self.eval()
        try:
            prev_pos = 0
            caches: Optional[list[dict[str, torch.Tensor]]] = None
            for cur_pos in range(min(prompt_lens), total_len):
                step_in = safe_tokens[:, prev_pos:cur_pos]
                if caches is None:
                    logits, _, caches = self(step_in, start_pos=prev_pos, use_cache=True)
                else:
                    logits, _, caches = self(step_in, start_pos=prev_pos, past_caches=caches)
                pred = sample_next_token(
                    logits[:, -1, :], temperature=temperature, top_k=top_k, top_p=top_p
                )
                next_tok = torch.where(prompt_mask[:, cur_pos], safe_tokens[:, cur_pos], pred)
                safe_tokens[:, cur_pos] = next_tok
                if eos_token_id is not None:
                    finished |= (~prompt_mask[:, cur_pos]) & (next_tok == eos_token_id)
                prev_pos = cur_pos
                if eos_token_id is not None and finished.all().item():
                    break
        finally:
            self.train(was_training)

        completions: list[list[int]] = []
        for i, row in enumerate(safe_tokens.tolist()):
            start = prompt_lens[i]
            comp = row[start:min(total_len, start + max_new_tokens)]
            if eos_token_id is not None and eos_token_id in comp:
                comp = comp[:comp.index(eos_token_id)]
            completions.append(comp)
        return completions
