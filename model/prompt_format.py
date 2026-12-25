"""Shared conversation prompt formatting for FCT training and inference."""
from __future__ import annotations


def format_history_prompt(history: list[tuple[str, str]]) -> str:
    """Format prior turns exactly as the supervised trainer expects."""
    parts = []
    for role, content in history:
        label = "User" if role == "user" else "FCT"
        parts.append(f"{label}: {content}\n")
    return "".join(parts) + "FCT:"


def build_inference_prompt(messages, block_size: int, system_budget: int = 96) -> bytes:
    """Build a bounded byte prompt while retaining recent user/assistant turns."""
    if block_size < 8:
        raise ValueError("block_size must be at least 8")
    context_budget = block_size - 1
    system_text = "\n".join(
        message.content.strip()
        for message in messages
        if message.role == "system" and message.content.strip()
    )
    history = [
        (message.role, message.content.strip())
        for message in messages
        if message.role in ("user", "assistant") and message.content.strip()
    ]
    formatted_history = format_history_prompt(history).encode("utf-8")
    suffix = b"FCT:"
    # format_history_prompt already appends the assistant-generation marker.
    # Separate it before truncation, then add it exactly once.
    history_bytes = (
        formatted_history[:-len(suffix)]
        if formatted_history.endswith(suffix)
        else formatted_history
    )
    # The conversation gets space first; system text gets what is left.
    room = context_budget - len(history_bytes) - len(suffix) - len(b"System: \n")
    keep = max(0, min(system_budget, room))
    system_bytes = system_text.encode("utf-8")[-keep:] if keep else b""
    prefix = (b"System: " + system_bytes + b"\n") if system_bytes else b""
    available = max(0, context_budget - len(prefix) - len(suffix))
    if len(history_bytes) > available:
        history_bytes = history_bytes[-available:] if available else b""
    prompt = prefix + history_bytes + suffix
    if len(prompt) > context_budget:
        prompt = prompt[-context_budget:]
    return prompt
