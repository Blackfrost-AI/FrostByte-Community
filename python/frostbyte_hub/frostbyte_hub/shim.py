"""Core lookup, zero-copy linking, and huggingface_hub monkeypatch shim."""

from __future__ import annotations

import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Optional

_ORIGINAL_DOWNLOAD: Optional[Callable[..., str]] = None
_ENABLED = False


def frostbyte_state_path(app_dir: Optional[str | os.PathLike[str]] = None) -> Path:
    """Resolve FrostByte's local state.json path using the same convention as src/main/store.js."""
    if app_dir:
        return Path(app_dir) / "state.json"
    env_home = os.environ.get("FROSTBYTE_HOME", "").strip()
    if env_home:
        return Path(env_home) / "state.json"
    system = platform.system().lower()
    if system == "darwin":
        base = Path.home() / "Library" / "Application Support"
    elif system == "windows":
        base = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    return base / "frostbyte" / "state.json"


def _load_state(app_dir: Optional[str | os.PathLike[str]] = None) -> dict[str, Any]:
    state_file = frostbyte_state_path(app_dir)
    if not state_file.is_file():
        return {}
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _same_repo(left: str, right: str) -> bool:
    return bool(left and right) and left.strip().lower() == right.strip().lower()


def _safe_child(root: Path, rel_path: str) -> Optional[Path]:
    parts = [p for p in str(rel_path).replace("\\", "/").split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        return None
    candidate = (root / Path(*parts)).resolve()
    root_resolved = root.resolve()
    try:
        candidate.relative_to(root_resolved)
    except ValueError:
        return None
    return candidate


def list_local_models(app_dir: Optional[str | os.PathLike[str]] = None) -> list[dict[str, Any]]:
    """Return completed local HF and shared models recorded in FrostByte."""
    state = _load_state(app_dir)
    out: list[dict[str, Any]] = []
    for item in state.get("downloadedItems") or []:
        if not isinstance(item, dict):
            continue
        if item.get("device", "local") != "local":
            continue
        out.append({
            "id": item.get("id", ""),
            "repo_id": item.get("repoId", ""),
            "revision": item.get("revision", ""),
            "name": item.get("name", ""),
            "path": item.get("path", ""),
            "files": item.get("files") or item.get("fileNames") or [],
        })
    return out


def resolve_local_file(
    repo_id: str,
    filename: str,
    *,
    revision: Optional[str] = None,
    subfolder: Optional[str] = None,
    app_dir: Optional[str | os.PathLike[str]] = None,
) -> Optional[Path]:
    """Find a verified completed local copy of `(repo_id, filename)` inside FrostByte."""
    if not repo_id or not filename:
        return None
    rel_target = f"{subfolder.strip('/')}/{filename.lstrip('/')}" if subfolder else filename.lstrip("/")
    rel_norm = rel_target.replace("\\", "/")
    want_rev = (revision or "").strip().lower()
    is_pinned_sha = len(want_rev) == 40 and all(c in "0123456789abcdef" for c in want_rev)

    state = _load_state(app_dir)

    # 1. Exact completed HF transfer records (carry exact dest + pinned commit SHA)
    for row in state.get("hfDownloads") or []:
        if not isinstance(row, dict) or row.get("status") != "done" or row.get("removed"):
            continue
        if not _same_repo(str(row.get("repoId", "")), repo_id):
            continue
        if str(row.get("filePath", "")).replace("\\", "/") != rel_norm:
            continue
        if is_pinned_sha and str(row.get("revision", "")).lower() != want_rev:
            continue
        dest = Path(str(row.get("dest", "")))
        if dest.is_file() and not dest.is_symlink():
            expected_size = row.get("total")
            if isinstance(expected_size, int) and expected_size > 0 and dest.stat().st_size != expected_size:
                continue
            return dest

    # 2. Downloaded inventory collections
    for item in state.get("downloadedItems") or []:
        if not isinstance(item, dict) or item.get("device", "local") != "local":
            continue
        if not _same_repo(str(item.get("repoId", "")), repo_id):
            continue
        if is_pinned_sha and str(item.get("revision", "")).lower() != want_rev:
            continue
        root = Path(str(item.get("path", "")))
        if root.is_file() and not root.is_symlink() and root.name == Path(rel_norm).name:
            return root
        if root.is_dir():
            candidate = _safe_child(root, rel_norm)
            if candidate and candidate.is_file() and not candidate.is_symlink():
                return candidate

    return None


def zero_copy_materialize(src: Path, dst: Path) -> Path:
    """Link `src` to `dst` using zero extra disk bytes (hardlink -> APFS clonefile -> symlink)."""
    src = src.resolve()
    dst = dst.resolve()
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        try:
            if dst.is_file() and os.path.samefile(src, dst):
                return dst
        except OSError:
            pass
        return dst
    try:
        os.link(src, dst)
        return dst
    except OSError:
        pass
    if sys.platform == "darwin":
        try:
            res = subprocess.run(["/bin/cp", "-c", str(src), str(dst)], check=False, timeout=15)
            if res.returncode == 0 and dst.exists():
                return dst
        except OSError:
            pass
    os.symlink(src, dst)
    return dst


def is_enabled() -> bool:
    return _ENABLED


def enable(app_dir: Optional[str | os.PathLike[str]] = None) -> bool:
    """Patch `huggingface_hub.hf_hub_download` to check FrostByte's local library first."""
    global _ORIGINAL_DOWNLOAD, _ENABLED
    if _ENABLED:
        return True
    try:
        import huggingface_hub  # type: ignore
    except ImportError:
        return False

    orig = getattr(huggingface_hub, "hf_hub_download", None)
    if not callable(orig):
        return False
    _ORIGINAL_DOWNLOAD = orig

    def _frostbyte_hf_hub_download(
        repo_id: str,
        filename: str,
        *args: Any,
        subfolder: Optional[str] = None,
        revision: Optional[str] = None,
        local_dir: Optional[str | os.PathLike[str]] = None,
        force_download: bool = False,
        **kwargs: Any,
    ) -> str:
        if not force_download:
            hit = resolve_local_file(
                repo_id,
                filename,
                revision=revision,
                subfolder=subfolder,
                app_dir=app_dir,
            )
            if hit is not None:
                if local_dir:
                    rel = f"{subfolder.strip('/')}/{filename.lstrip('/')}" if subfolder else filename.lstrip("/")
                    target = _safe_child(Path(local_dir), rel)
                    if target is not None:
                        return str(zero_copy_materialize(hit, target))
                return str(hit)
        return orig(
            repo_id,
            filename,
            *args,
            subfolder=subfolder,
            revision=revision,
            local_dir=local_dir,
            force_download=force_download,
            **kwargs,
        )

    huggingface_hub.hf_hub_download = _frostbyte_hf_hub_download
    _ENABLED = True
    return True


def disable() -> None:
    """Restore original `huggingface_hub.hf_hub_download`."""
    global _ORIGINAL_DOWNLOAD, _ENABLED
    if not _ENABLED:
        return
    try:
        import huggingface_hub  # type: ignore
        if _ORIGINAL_DOWNLOAD is not None:
            huggingface_hub.hf_hub_download = _ORIGINAL_DOWNLOAD
    except ImportError:
        pass
    _ORIGINAL_DOWNLOAD = None
    _ENABLED = False
