"""Pure-PyTorch block-wise FP8 quantization & dequantization reference.

Adapted from DeepSeek-V3 inference/kernel.py (MIT License, Copyright (c) 2023 DeepSeek)
without requiring Triton or CUDA kernels. Supports optional `ue8m0` power-of-two
scale rounding (introduced in DeepSeek-V3.1 config).
"""
from __future__ import annotations

from typing import Optional

import torch

FP8_E4M3_MAX = 448.0


def _ensure_fp8_supported() -> torch.dtype:
    if not hasattr(torch, "float8_e4m3fn"):
        raise RuntimeError("This PyTorch build does not support torch.float8_e4m3fn.")
    return torch.float8_e4m3fn


def _compute_scale(amax: torch.Tensor, scale_fmt: Optional[str]) -> torch.Tensor:
    s = amax.clamp(min=1e-4) / FP8_E4M3_MAX
    if scale_fmt == "ue8m0":
        exp = torch.ceil(torch.log2(s))
        return torch.exp2(exp)
    if scale_fmt is not None:
        raise ValueError(f"Unsupported scale_fmt: {scale_fmt!r} (expected None or 'ue8m0').")
    return s


def act_quant_fp8(
    x: torch.Tensor,
    block_size: int = 128,
    scale_fmt: Optional[str] = None,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Quantize the last dimension of `x` in blocks of `block_size` to float8_e4m3fn."""
    if block_size < 1:
        raise ValueError("block_size must be positive.")
    if x.size(-1) % block_size != 0:
        raise ValueError(f"Last dimension ({x.size(-1)}) must be divisible by block_size ({block_size}).")
    fp8_dtype = _ensure_fp8_supported()
    orig_shape = x.shape
    blocks = x.detach().float().reshape(-1, x.size(-1) // block_size, block_size)
    amax = blocks.abs().amax(dim=-1)
    scales = _compute_scale(amax, scale_fmt)
    quantized = (blocks / scales.unsqueeze(-1)).clamp(-FP8_E4M3_MAX, FP8_E4M3_MAX).to(fp8_dtype)
    return quantized.reshape(orig_shape), scales.reshape(*orig_shape[:-1], orig_shape[-1] // block_size)


def act_dequant_fp8(
    q: torch.Tensor,
    scales: torch.Tensor,
    block_size: int = 128,
    dtype: torch.dtype = torch.float32,
) -> torch.Tensor:
    """Dequantize a block-wise float8 activation tensor using `scales`."""
    orig_shape = q.shape
    blocks = q.float().reshape(-1, orig_shape[-1] // block_size, block_size)
    s = scales.float().reshape(-1, orig_shape[-1] // block_size, 1)
    return (blocks * s).reshape(orig_shape).to(dtype)


def weight_quant_fp8(
    weight: torch.Tensor,
    block_size: int = 128,
    scale_fmt: Optional[str] = None,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Tile-quantize a 2D weight matrix into (block_size x block_size) FP8 tiles."""
    if weight.ndim != 2:
        raise ValueError("weight_quant_fp8 expects a 2D tensor.")
    if block_size < 1:
        raise ValueError("block_size must be positive.")
    fp8_dtype = _ensure_fp8_supported()
    m, n = weight.shape
    n_blocks_m = (m + block_size - 1) // block_size
    n_blocks_n = (n + block_size - 1) // block_size
    padded_m = n_blocks_m * block_size
    padded_n = n_blocks_n * block_size

    w = weight.detach().float()
    if padded_m != m or padded_n != n:
        padded = torch.zeros((padded_m, padded_n), dtype=torch.float32, device=w.device)
        padded[:m, :n] = w
        w = padded

    tiles = w.view(n_blocks_m, block_size, n_blocks_n, block_size).permute(0, 2, 1, 3)
    amax = tiles.abs().amax(dim=(-2, -1))
    scales = _compute_scale(amax, scale_fmt)
    q_tiles = (tiles / scales[..., None, None]).clamp(-FP8_E4M3_MAX, FP8_E4M3_MAX).to(fp8_dtype)
    q_full = q_tiles.permute(0, 2, 1, 3).reshape(padded_m, padded_n)[:m, :n].contiguous()
    return q_full, scales


def weight_dequant_fp8(
    q_weight: torch.Tensor,
    scales: torch.Tensor,
    block_size: int = 128,
    dtype: torch.dtype = torch.float32,
) -> torch.Tensor:
    """Dequantize a 2D tile-quantized FP8 weight matrix."""
    m, n = q_weight.shape
    n_blocks_m, n_blocks_n = scales.shape
    padded_m = n_blocks_m * block_size
    padded_n = n_blocks_n * block_size
    w = q_weight.float()
    if padded_m != m or padded_n != n:
        padded = torch.zeros((padded_m, padded_n), dtype=torch.float32, device=w.device)
        padded[:m, :n] = w
        w = padded
    tiles = w.view(n_blocks_m, block_size, n_blocks_n, block_size).permute(0, 2, 1, 3)
    deq = (tiles * scales.float()[..., None, None]).permute(0, 2, 1, 3).reshape(padded_m, padded_n)
    return deq[:m, :n].contiguous().to(dtype)


def quantization_error_report(
    tensor: torch.Tensor,
    block_size: int = 128,
    scale_fmt: Optional[str] = None,
) -> dict[str, float]:
    """Measure round-trip quantization error for diagnostics."""
    if tensor.ndim == 2:
        q, s = weight_quant_fp8(tensor, block_size=block_size, scale_fmt=scale_fmt)
        rebuilt = weight_dequant_fp8(q, s, block_size=block_size, dtype=torch.float32)
    else:
        q, s = act_quant_fp8(tensor, block_size=block_size, scale_fmt=scale_fmt)
        rebuilt = act_dequant_fp8(q, s, block_size=block_size, dtype=torch.float32)
    ref = tensor.detach().float()
    diff = (ref - rebuilt).abs()
    denom = ref.norm().item()
    rel_l2 = float((ref - rebuilt).norm().item() / denom) if denom > 0 else 0.0
    return {
        "max_abs_error": float(diff.max().item()),
        "mean_abs_error": float(diff.mean().item()),
        "relative_l2_error": rel_l2,
    }
