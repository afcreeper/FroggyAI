"""Tiny text-conditioned DDPM image model, initialized entirely at random."""
import math
import torch
from torch import nn
import torch.nn.functional as F

VOCAB_SIZE = 257


def apply_classifier_free_guidance(unconditional_noise, conditional_noise, scale):
    """Blend unconditional and conditional noise predictions using CFG."""
    if scale < 0:
        raise ValueError("guidance scale must be non-negative")
    return unconditional_noise + scale * (conditional_noise - unconditional_noise)

def encode_prompt(text, max_length=128):
    """Encode UTF-8 bytes; 256 is reserved for padding."""
    data = list(text.encode("utf-8")[:max_length])
    return torch.tensor(data + [256] * (max_length - len(data)), dtype=torch.long)


def sinusoidal_position_encoding(length, dim, device, dtype):
    """Create parameter-free positional features for byte-token sequences."""
    positions = torch.arange(length, device=device, dtype=torch.float32).unsqueeze(1)
    half = dim // 2
    frequencies = torch.exp(
        torch.arange(half, device=device, dtype=torch.float32)
        * (-math.log(10000.0) / max(half - 1, 1))
    )
    angles = positions * frequencies.unsqueeze(0)
    encoding = torch.cat([angles.sin(), angles.cos()], dim=1)
    if encoding.shape[1] < dim:
        encoding = F.pad(encoding, (0, dim - encoding.shape[1]))
    return encoding.to(dtype=dtype)

class SinusoidalTimeEmbedding(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.dim = dim
        self.net = nn.Sequential(nn.Linear(dim, dim * 4), nn.SiLU(), nn.Linear(dim * 4, dim))
    def forward(self, t):
        half = self.dim // 2
        scale = math.log(10000) / max(half - 1, 1)
        freq = torch.exp(torch.arange(half, device=t.device) * -scale)
        phase = t.float().unsqueeze(1) * freq.unsqueeze(0)
        emb = torch.cat([phase.sin(), phase.cos()], dim=1)
        if emb.shape[1] < self.dim:
            emb = F.pad(emb, (0, self.dim - emb.shape[1]))
        return self.net(emb)

class ConditionedBlock(nn.Module):
    def __init__(self, in_ch, out_ch, cond_dim):
        super().__init__()
        self.norm1 = nn.GroupNorm(8, in_ch)
        self.conv1 = nn.Conv2d(in_ch, out_ch, 3, padding=1)
        self.norm2 = nn.GroupNorm(8, out_ch)
        self.conv2 = nn.Conv2d(out_ch, out_ch, 3, padding=1)
        self.condition = nn.Linear(cond_dim, out_ch * 2)
        self.skip = nn.Conv2d(in_ch, out_ch, 1) if in_ch != out_ch else nn.Identity()
    def forward(self, x, cond):
        h = self.conv1(F.silu(self.norm1(x)))
        scale, shift = self.condition(cond).chunk(2, dim=1)
        h = self.norm2(h) * (1 + scale[:, :, None, None]) + shift[:, :, None, None]
        h = self.conv2(F.silu(h))
        return (h + self.skip(x)) / math.sqrt(2)

class FroggyImage(nn.Module):
    """Small 64x64 prompt-conditioned noise-prediction U-Net."""
    def __init__(self, base=64, text_dim=128, max_length=128):
        super().__init__()
        self.token_embedding = nn.Embedding(VOCAB_SIZE, text_dim, padding_idx=256)
        self.text_projection = nn.Sequential(nn.Linear(text_dim, text_dim), nn.SiLU())
        self.time_embedding = SinusoidalTimeEmbedding(text_dim)
        cond_dim = text_dim * 2
        self.input = nn.Conv2d(3, base, 3, padding=1)
        self.down1 = ConditionedBlock(base, base, cond_dim)
        self.downsample1 = nn.Conv2d(base, base * 2, 4, stride=2, padding=1)
        self.down2 = ConditionedBlock(base * 2, base * 2, cond_dim)
        self.downsample2 = nn.Conv2d(base * 2, base * 4, 4, stride=2, padding=1)
        self.middle = ConditionedBlock(base * 4, base * 4, cond_dim)
        self.upsample2 = nn.ConvTranspose2d(base * 4, base * 2, 4, stride=2, padding=1)
        self.up2 = ConditionedBlock(base * 4, base * 2, cond_dim)
        self.upsample1 = nn.ConvTranspose2d(base * 2, base, 4, stride=2, padding=1)
        self.up1 = ConditionedBlock(base * 2, base, cond_dim)
        self.output = nn.Sequential(nn.GroupNorm(8, base), nn.SiLU(), nn.Conv2d(base, 3, 3, padding=1))
    def forward(self, x, t, tokens):
        mask = (tokens != 256).float().unsqueeze(-1)
        embedded = self.token_embedding(tokens)
        positions = sinusoidal_position_encoding(
            tokens.shape[1], embedded.shape[2], tokens.device, embedded.dtype
        ).unsqueeze(0)
        embedded = embedded + positions
        pooled = (embedded * mask).sum(1) / mask.sum(1).clamp(min=1)
        cond = torch.cat([self.time_embedding(t), self.text_projection(pooled)], dim=1)
        x0 = self.input(x)
        x1 = self.down1(x0, cond)
        x2 = self.down2(self.downsample1(x1), cond)
        mid = self.middle(self.downsample2(x2), cond)
        y2 = self.up2(torch.cat([self.upsample2(mid), x2], dim=1), cond)
        y1 = self.up1(torch.cat([self.upsample1(y2), x1], dim=1), cond)
        return self.output(y1)
