import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import frostbyte_hub  # noqa: E402


class FrostByteHubShimTest(unittest.TestCase):
    def test_resolves_local_verified_hf_download_and_hardlinks_to_local_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            model_dir = root / "models" / "Qwen3-8B-GGUF"
            model_dir.mkdir(parents=True)
            weight = model_dir / "Qwen3-8B-Q4_K_M.gguf"
            weight.write_bytes(b"GGUF-WEIGHTS-BYTES")

            rev = "a" * 40
            state = {
                "hfDownloads": [
                    {
                        "repoId": "Qwen/Qwen3-8B-GGUF",
                        "revision": rev,
                        "filePath": "Qwen3-8B-Q4_K_M.gguf",
                        "dest": str(weight),
                        "total": weight.stat().st_size,
                        "status": "done",
                    }
                ]
            }
            (app_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")

            # Resolves exact local file
            hit = frostbyte_hub.resolve_local_file("qwen/qwen3-8b-gguf", "Qwen3-8B-Q4_K_M.gguf", revision=rev, app_dir=app_dir)
            self.assertEqual(hit, weight)

            # Different pinned revision misses cleanly
            miss = frostbyte_hub.resolve_local_file("Qwen/Qwen3-8B-GGUF", "Qwen3-8B-Q4_K_M.gguf", revision="b" * 40, app_dir=app_dir)
            self.assertIsNone(miss)

            # Zero-copy hardlink into a target local_dir shares inode
            target_dir = root / "export"
            dst = frostbyte_hub.zero_copy_materialize(weight, target_dir / "Qwen3-8B-Q4_K_M.gguf")
            self.assertTrue(os.path.samefile(weight, dst))

    def test_enable_patches_huggingface_hub_and_falls_back_on_miss(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            weight = root / "local.gguf"
            weight.write_bytes(b"LOCAL-MODEL")
            (app_dir / "state.json").write_text(json.dumps({
                "downloadedItems": [
                    {"id": "hf:1", "device": "local", "repoId": "org/model", "path": str(root), "name": "org/model"}
                ]
            }), encoding="utf-8")

            fallback_calls = []
            fake_mod = types.ModuleType("huggingface_hub")
            def fake_download(repo_id, filename, **kwargs):
                fallback_calls.append((repo_id, filename))
                return "/remote/fallback"
            fake_mod.hf_hub_download = fake_download

            prev = sys.modules.get("huggingface_hub")
            sys.modules["huggingface_hub"] = fake_mod
            try:
                self.assertTrue(frostbyte_hub.enable(app_dir=app_dir))
                # Hit serves local verified file without calling HF
                res_hit = fake_mod.hf_hub_download("org/model", "local.gguf")
                self.assertEqual(Path(res_hit).resolve(), weight.resolve())
                self.assertEqual(fallback_calls, [])

                # Miss falls back cleanly
                res_miss = fake_mod.hf_hub_download("org/other", "missing.gguf")
                self.assertEqual(res_miss, "/remote/fallback")
                self.assertEqual(fallback_calls, [("org/other", "missing.gguf")])
            finally:
                frostbyte_hub.disable()
                if prev is None:
                    sys.modules.pop("huggingface_hub", None)
                else:
                    sys.modules["huggingface_hub"] = prev


if __name__ == "__main__":
    unittest.main()
