"""Core lookup, zero-copy linking, and huggingface_hub monkeypatch shim."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import platform
import secrets
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Optional

_ORIGINAL_DOWNLOAD: Optional[Callable[..., str]] = None
_ENABLED = False
_MUTABLE_REVISIONS = {"", "main"}
_SHORT_SHA_MIN = 7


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


def _sha256_file(path: Path) -> Optional[str]:
    try:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def _expected_sha256(row: dict[str, Any]) -> Optional[str]:
    for key in ("sha256", "etag"):
        value = row.get(key)
        if isinstance(value, str):
            cleaned = value.strip().lower()
            if len(cleaned) == 64 and all(c in "0123456789abcdef" for c in cleaned):
                return cleaned
    return None


def _revision_matches(requested: str, recorded: str) -> bool:
    want = (requested or "").strip().lower()
    got = (recorded or "").strip().lower()
    if want in _MUTABLE_REVISIONS:
        return True
    if not got:
        return False
    if want == got:
        return True
    # A short commit SHA can match a recorded full 40-hex commit.
    if (_SHORT_SHA_MIN <= len(want) < 40 and all(c in "0123456789abcdef" for c in want)
            and len(got) == 40 and got.startswith(want)):
        return True
    return False


def _recency_key(row: dict[str, Any], path: Path) -> tuple[float, int]:
    stamp = 0.0
    for key in ("completedAt", "updatedAt", "finishedAt", "startedAt"):
        value = row.get(key)
        if isinstance(value, (int, float)) and value == value:
            stamp = max(stamp, float(value))
        elif isinstance(value, str) and value.strip():
            try:
                from datetime import datetime
                ts = value.strip().replace("Z", "+00:00")
                stamp = max(stamp, datetime.fromisoformat(ts).timestamp())
            except ValueError:
                pass
    try:
        mtime = path.stat().st_mtime_ns
    except OSError:
        mtime = 0
    return (stamp, mtime)


def _validated_file(
    path: Path,
    expected_size: Any = None,
    expected_sha256: Optional[str] = None,
) -> Optional[Path]:
    if not path.is_file() or path.is_symlink():
        return None
    try:
        if isinstance(expected_size, int) and expected_size > 0 and path.stat().st_size != expected_size:
            return None
    except OSError:
        return None
    if expected_sha256:
        actual = _sha256_file(path)
        if actual is None or not hmac.compare_digest(actual, expected_sha256):
            return None
    return path


def _item_file_meta(item: dict[str, Any], rel_norm: str) -> tuple[Any, Optional[str]]:
    """Per-file size/hash metadata from a downloadedItems entry, if recorded."""
    files = item.get("files")
    if isinstance(files, list):
        for entry in files:
            if not isinstance(entry, dict):
                continue
            entry_path = str(entry.get("path") or entry.get("relative") or entry.get("filePath") or "")
            entry_path = entry_path.replace("\\", "/").lstrip("/")
            if entry_path == rel_norm or entry_path.endswith("/" + rel_norm):
                return entry.get("size"), _expected_sha256(entry)
    return None, None


def _newest_valid(candidates: list[tuple[tuple[float, int], Path]]) -> Optional[Path]:
    if not candidates:
        return None
    candidates.sort(key=lambda entry: entry[0], reverse=True)
    return candidates[0][1]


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
    """Find a completed local copy of `(repo_id, filename)` inside FrostByte.

    The local copy is size-verified and SHA-256-verified whenever the state record
    carries a SHA-256 (or a 64-hex HF LFS etag). Revision semantics:
      - absent/"main" (mutable): the newest verified local revision for the file;
      - full commit SHA / matching tag: exact record revision match;
      - short commit SHA (>=7 hex chars): prefix match against a pinned 40-hex record.
    Unmatched tags/short-SHAs miss so the caller falls back to the real downloader.
    """
    if not repo_id or not filename:
        return None
    rel_target = f"{subfolder.strip('/')}/{filename.lstrip('/')}" if subfolder else filename.lstrip("/")
    rel_norm = rel_target.replace("\\", "/")
    want_rev = (revision or "").strip().lower()

    state = _load_state(app_dir)
    candidates: list[tuple[tuple[float, int], Path]] = []

    # 1. Exact completed HF transfer records (carry exact dest + pinned commit SHA)
    for row in state.get("hfDownloads") or []:
        if not isinstance(row, dict) or row.get("status") != "done" or row.get("removed"):
            continue
        if not _same_repo(str(row.get("repoId", "")), repo_id):
            continue
        if str(row.get("filePath", "")).replace("\\", "/") != rel_norm:
            continue
        if not _revision_matches(want_rev, str(row.get("revision", ""))):
            continue
        dest = Path(str(row.get("dest", "")))
        hit = _validated_file(dest, row.get("total"), _expected_sha256(row))
        if hit is not None:
            candidates.append((_recency_key(row, hit), hit))

    # 2. Downloaded inventory collections
    for item in state.get("downloadedItems") or []:
        if not isinstance(item, dict) or item.get("device", "local") != "local":
            continue
        if not _same_repo(str(item.get("repoId", "")), repo_id):
            continue
        if not _revision_matches(want_rev, str(item.get("revision", ""))):
            continue
        root = Path(str(item.get("path", "")))
        if root.is_file() and not root.is_symlink() and root.name == Path(rel_norm).name:
            hit = _validated_file(root, item.get("size"), _expected_sha256(item))
            if hit is not None:
                candidates.append((_recency_key(item, hit), hit))
        if root.is_dir():
            candidate = _safe_child(root, rel_norm)
            if candidate is not None:
                expected_size, expected_sha = _item_file_meta(item, rel_norm)
                hit = _validated_file(candidate, expected_size, expected_sha)
                if hit is not None:
                    candidates.append((_recency_key(item, hit), hit))

    return _newest_valid(candidates)


def _paths_match(src: Path, dst: Path) -> bool:
    """True only for a regular (non-symlink) dst with identical bytes to src."""
    try:
        if dst.is_symlink() or not dst.is_file():
            return False
        if src.stat().st_size != dst.stat().st_size:
            return False
        try:
            if os.path.samefile(src, dst):
                return True
        except OSError:
            pass
        left = _sha256_file(src)
        right = _sha256_file(dst)
        return bool(left and right and hmac.compare_digest(left, right))
    except OSError:
        return False


def _materialize_tmp(src: Path, tmp: Path) -> None:
    tmp.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(src, tmp)
        return
    except FileExistsError:
        try:
            tmp.unlink()
        except OSError:
            pass
        os.link(src, tmp)
        return
    except OSError:
        pass
    if sys.platform == "darwin":
        try:
            res = subprocess.run(["/bin/cp", "-c", str(src), str(tmp)], check=False, timeout=15)
            if res.returncode == 0 and tmp.is_file() and not tmp.is_symlink():
                return
        except OSError:
            pass
        try:
            if tmp.exists() or tmp.is_symlink():
                tmp.unlink()
        except OSError:
            pass
    # Final fallback writes real bytes (no dangling symlink to the cache path).
    shutil.copyfile(src, tmp)


def zero_copy_materialize(src: Path, dst: Path, *, root: Optional[Path] = None) -> Path:
    """Materialize `src` at `dst` via hardlink -> APFS clone -> copy, atomically.

    A pre-existing destination is verified by size + SHA-256 and replaced when it
    differs. A symlink at `dst` is replaced (never followed), and the final path
    must remain inside `root` when provided.
    """
    src = Path(src)
    if not src.is_file():
        raise FileNotFoundError(f"Source file does not exist: {src}")
    src = src.resolve()

    dst_input = Path(dst)
    # Check parent containment against the resolved root, but keep the caller's
    # path spelling and never resolve the final component: a symlink at `dst`
    # must be detected and replaced rather than silently followed.
    dst_parent = dst_input.parent
    if root is not None:
        root_resolved = Path(root).resolve()
        try:
            dst_parent.resolve().relative_to(root_resolved)
        except ValueError as exc:
            raise ValueError(f"Destination escapes the local directory: {dst}") from exc
    dst = dst_parent / dst_input.name
    dst.parent.mkdir(parents=True, exist_ok=True)

    if dst.is_dir() and not dst.is_symlink():
        raise IsADirectoryError(f"Destination is a directory: {dst}")
    if _paths_match(src, dst):
        return dst

    tmp = dst.parent / f".{dst.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    try:
        _materialize_tmp(src, tmp)
        if not _paths_match(src, tmp):
            raise OSError("Materialized file does not match the verified source.")
        os.replace(tmp, dst)
    finally:
        try:
            if tmp.exists() or tmp.is_symlink():
                tmp.unlink()
        except OSError:
            pass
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
                    local_root = Path(local_dir)
                    target = _safe_child(local_root, rel)
                    if target is not None:
                        return str(zero_copy_materialize(hit, target, root=local_root))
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
