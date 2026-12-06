"""Drop-in Hugging Face download shim backed by FrostByte's local verified library."""

import os
from .shim import (
    resolve_local_file,
    list_local_models,
    zero_copy_materialize,
    enable,
    disable,
    is_enabled,
)

__all__ = [
    "resolve_local_file",
    "list_local_models",
    "zero_copy_materialize",
    "enable",
    "disable",
    "is_enabled",
]

if os.environ.get("HF_HUB_ENABLE_FROSTBYTE", "").strip().lower() in ("1", "true", "yes", "on"):
    try:
        enable()
    except Exception:
        pass
