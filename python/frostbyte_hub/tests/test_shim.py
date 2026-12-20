import hashlib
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

    def test_sha256_verification_rejects_same_size_tampering(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            dest = root / "model.bin"
            dest.write_bytes(b"GOOD-BYTES")
            rev = "a" * 40
            sha = hashlib.sha256(b"GOOD-BYTES").hexdigest()
            state = {"hfDownloads": [{
                "repoId": "org/model", "revision": rev, "filePath": "model.bin",
                "dest": str(dest), "total": dest.stat().st_size, "status": "done", "sha256": sha,
            }]}
            (app_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")
            self.assertEqual(
                frostbyte_hub.resolve_local_file("org/model", "model.bin", revision=rev, app_dir=app_dir),
                dest,
            )
            # Same-size tamper must fail the content-hash gate.
            dest.write_bytes(b"EVIL-BYTES")
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/model", "model.bin", revision=rev, app_dir=app_dir)
            )

    def test_revision_match_policy_for_main_short_sha_and_tags(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            old = root / "old.bin"
            new = root / "new.bin"
            old.write_bytes(b"OLD-REVISION")
            new.write_bytes(b"NEW-REVISION")
            rev_a, rev_b = "a" * 40, "b" * 40
            state = {"hfDownloads": [
                {"repoId": "org/model", "revision": rev_a, "filePath": "cfg.json", "dest": str(old),
                 "total": old.stat().st_size, "status": "done", "completedAt": 100},
                {"repoId": "org/model", "revision": rev_b, "filePath": "cfg.json", "dest": str(new),
                 "total": new.stat().st_size, "status": "done", "completedAt": 200},
            ]}
            (app_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")
            # Mutable main/absent picks the newest completed revision.
            self.assertEqual(frostbyte_hub.resolve_local_file("org/model", "cfg.json", revision="main", app_dir=app_dir), new)
            self.assertEqual(frostbyte_hub.resolve_local_file("org/model", "cfg.json", app_dir=app_dir), new)
            # Exact pinned revision matches only its own record.
            self.assertEqual(frostbyte_hub.resolve_local_file("org/model", "cfg.json", revision=rev_a, app_dir=app_dir), old)
            # Short commit SHA matches its 40-hex prefix.
            self.assertEqual(frostbyte_hub.resolve_local_file("org/model", "cfg.json", revision=rev_b[:12], app_dir=app_dir), new)
            # A tag/branch name is not silently confused with a different commit.
            self.assertIsNone(frostbyte_hub.resolve_local_file("org/model", "cfg.json", revision="v1.0", app_dir=app_dir))

    def test_zero_copy_replaces_stale_destination_and_symlink_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "verified.bin"
            src.write_bytes(b"VERIFIED-CONTENT")
            export = root / "export"
            export.mkdir()
            # Stale pre-existing destination with wrong bytes is replaced.
            dst = export / "model.bin"
            dst.write_bytes(b"STALE-CONTENT-DIFFERENT")
            out = frostbyte_hub.zero_copy_materialize(src, dst, root=export)
            self.assertEqual(out, dst)
            self.assertEqual(dst.read_bytes(), b"VERIFIED-CONTENT")
            # Existing symlink at dst is replaced, never followed outside root.
            outside = root / "outside.bin"
            outside.write_bytes(b"OUTSIDE-TARGET")
            link_dst = export / "linked.bin"
            link_dst.symlink_to(outside)
            out2 = frostbyte_hub.zero_copy_materialize(src, link_dst, root=export)
            self.assertFalse(link_dst.is_symlink())
            self.assertEqual(link_dst.read_bytes(), b"VERIFIED-CONTENT")
            self.assertEqual(outside.read_bytes(), b"OUTSIDE-TARGET")
            self.assertEqual(out2, link_dst)
            # Destination outside the provided root is refused.
            sibling = root / "other"
            sibling.mkdir()
            with self.assertRaises(ValueError):
                frostbyte_hub.zero_copy_materialize(src, sibling / "escape.bin", root=export)

    def test_zero_copy_noop_clobber_symlink_parent_and_error_branches(self):
        from frostbyte_hub import shim

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "verified.bin"
            src.write_bytes(b"VERIFIED-CONTENT")
            export = root / "export"
            export.mkdir()

            # A differing pre-existing destination is clobbered atomically.
            dst = export / "model.bin"
            dst.write_bytes(b"ATTACKER-CONTENT")
            out = frostbyte_hub.zero_copy_materialize(src, dst, root=export)
            self.assertEqual(out, dst)
            self.assertEqual(dst.read_bytes(), b"VERIFIED-CONTENT")
            self.assertEqual(dst.stat().st_ino, src.stat().st_ino, "hardlink shares the verified inode")

            # An identical-bytes destination is left untouched (not unreachable).
            same = export / "same.bin"
            same.write_bytes(b"VERIFIED-CONTENT")
            same_ino = same.stat().st_ino
            out_same = frostbyte_hub.zero_copy_materialize(src, same, root=export)
            self.assertEqual(out_same, same)
            self.assertEqual(same.stat().st_ino, same_ino)
            self.assertEqual(same.read_bytes(), b"VERIFIED-CONTENT")

            # Every pre-existing link at dst is replaced, never followed.
            outside = root / "outside.bin"
            outside.write_bytes(b"OUTSIDE-TARGET")
            for link_name in ("symlink.bin", "symlink2.bin"):
                link = export / link_name
                link.symlink_to(outside)
                frostbyte_hub.zero_copy_materialize(src, link, root=export)
                self.assertFalse(link.is_symlink(), f"{link_name} replaced with a real file")
                self.assertEqual(link.read_bytes(), b"VERIFIED-CONTENT")
                self.assertEqual(outside.read_bytes(), b"OUTSIDE-TARGET", "symlink target untouched")

            # A directory at dst is refused, not clobbered.
            directory = export / "adir"
            directory.mkdir()
            with self.assertRaises(IsADirectoryError):
                frostbyte_hub.zero_copy_materialize(src, directory, root=export)

            # Missing source fails closed.
            with self.assertRaises(FileNotFoundError):
                frostbyte_hub.zero_copy_materialize(root / "missing.bin", export / "m.bin")

            # A symlinked parent escaping `root` is refused by containment check.
            outside_dir = root / "outside-dir"
            outside_dir.mkdir()
            (export / "linkparent").symlink_to(outside_dir)
            with self.assertRaises(ValueError):
                frostbyte_hub.zero_copy_materialize(src, export / "linkparent" / "x.bin", root=export)
            self.assertFalse((outside_dir / "x.bin").exists())

            # _safe_child rejects traversal/dot segments and keeps absolute-looking
            # paths inside the root.
            here = export.resolve()
            self.assertIsNone(shim._safe_child(export, "../x"))
            self.assertIsNone(shim._safe_child(export, ".."))
            self.assertIsNone(shim._safe_child(export, "."))
            self.assertIsNone(shim._safe_child(export, ""))
            self.assertIsNone(shim._safe_child(export, "a/./b"))
            self.assertIsNone(shim._safe_child(export, "a/../b"))
            self.assertIsNone(shim._safe_child(export, "a\\..\\b"))
            self.assertIsNone(shim._safe_child(export, "sub/../../x"))
            self.assertIsNone(shim._safe_child(export, "../escape.bin"))
            positive = shim._safe_child(export, "nested/dir/file.bin")
            self.assertIsNotNone(positive)
            self.assertTrue(str(positive).startswith(str(here)))
            # A leading slash is stripped rather than treated as filesystem root.
            rooted = shim._safe_child(export, "/etc/passwd")
            self.assertEqual(rooted, here / "etc" / "passwd")

    def test_local_lookup_rejects_traversal_and_never_follows_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            real = root / "real"
            real.mkdir()
            file_ok = real / "ok.bin"
            file_ok.write_bytes(b"OK-CONTENT")
            link_to_ok = real / "linked.bin"
            link_to_ok.symlink_to(file_ok)
            outside = root / "outside.bin"
            outside.write_bytes(b"OUTSIDE")
            link_outside = real / "outlinked.bin"
            link_outside.symlink_to(outside)
            symlink_root = root / "rootlink"
            symlink_root.symlink_to(real)
            rev = "a" * 40
            state = {
                "hfDownloads": [
                    {"repoId": "org/hfonly", "revision": rev, "filePath": "ok.bin", "dest": str(file_ok),
                     "total": file_ok.stat().st_size, "status": "done"},
                    {"repoId": "org/hfonly", "revision": rev, "filePath": "linked.bin", "dest": str(link_to_ok),
                     "total": file_ok.stat().st_size, "status": "done"},
                    {"repoId": "org/hfonly", "revision": rev, "filePath": "outlinked.bin", "dest": str(link_outside),
                     "total": outside.stat().st_size, "status": "done"},
                ],
                "downloadedItems": [
                    {"id": "1", "device": "local", "repoId": "org/model", "revision": rev,
                     "path": str(real), "name": "org/model", "size": 1},
                    {"id": "2", "device": "local", "repoId": "org/rootlink", "revision": rev,
                     "path": str(symlink_root), "name": "org/rootlink", "size": file_ok.stat().st_size,
                     "files": [{"path": "ok.bin", "size": file_ok.stat().st_size}]},
                    {"id": "3", "device": "local", "repoId": "org/filelink", "revision": rev,
                     "path": str(link_to_ok), "name": "org/filelink", "size": file_ok.stat().st_size},
                ],
            }
            (app_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")

            # Exact hit via hfDownloads resolves.
            self.assertEqual(
                frostbyte_hub.resolve_local_file("org/hfonly", "ok.bin", revision=rev, app_dir=app_dir),
                file_ok,
            )
            # Symlinked dest records are rejected (dest must be a regular file).
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/hfonly", "linked.bin", revision=rev, app_dir=app_dir)
            )
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/hfonly", "outlinked.bin", revision=rev, app_dir=app_dir)
            )
            # Directory-collection lookup resolves an inside-root symlink to the
            # real file (still contained) and rejects one escaping the root.
            resolved_ok = file_ok.resolve()
            self.assertEqual(
                frostbyte_hub.resolve_local_file("org/model", "ok.bin", revision=rev, app_dir=app_dir),
                resolved_ok,
            )
            self.assertEqual(
                frostbyte_hub.resolve_local_file("org/model", "linked.bin", revision=rev, app_dir=app_dir),
                resolved_ok,
            )
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/model", "outlinked.bin", revision=rev, app_dir=app_dir)
            )
            # Relative traversal in filename or subfolder misses cleanly and
            # never escapes the collection root.
            for rel in ("../outside.bin", "..\\outside.bin", "sub/../../outside.bin"):
                self.assertIsNone(
                    frostbyte_hub.resolve_local_file("org/model", rel, revision=rev, app_dir=app_dir)
                )
            self.assertIsNone(
                frostbyte_hub.resolve_local_file(
                    "org/model", "ok.bin", revision=rev, subfolder="../../x", app_dir=app_dir
                )
            )
            # A symlinked collection root resolves to the real file inside its
            # resolved root; a symlink as the item file itself is rejected by
            # the `not root.is_symlink()` branch.
            self.assertEqual(
                frostbyte_hub.resolve_local_file(
                    "org/rootlink", "ok.bin", revision=rev, app_dir=app_dir
                ),
                resolved_ok,
            )
            self.assertIsNone(
                frostbyte_hub.resolve_local_file(
                    "org/filelink", "linked.bin", revision=rev, app_dir=app_dir
                )
            )
            # Non-local device inventory is ignored.
            state["downloadedItems"][0]["device"] = "remote"
            (app_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/model", "ok.bin", revision=rev, app_dir=app_dir)
            )
            # Missing state file or missing repo/name resolves to None.
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/hfonly", "ok.bin", revision=rev, app_dir=root / "nope")
            )
            self.assertIsNone(
                frostbyte_hub.resolve_local_file("org/hfonly", "", revision=rev, app_dir=app_dir)
            )

    def test_enable_handles_local_dir_force_download_traversal_and_missing_module(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            app_dir.mkdir()
            model_dir = root / "models" / "Qwen"
            model_dir.mkdir(parents=True)
            weight = model_dir / "Qwen-Q4.gguf"
            weight.write_bytes(b"VERIFIED-QWEN")
            rev = "a" * 40
            (app_dir / "state.json").write_text(json.dumps({
                "hfDownloads": [{
                    "repoId": "Qwen/Qwen-GGUF", "revision": rev, "filePath": "Qwen-Q4.gguf",
                    "dest": str(weight), "total": weight.stat().st_size,
                    "status": "done", "sha256": hashlib.sha256(b"VERIFIED-QWEN").hexdigest(),
                }],
            }), encoding="utf-8")

            calls = []
            fake_mod = types.ModuleType("huggingface_hub")

            def fake_download(repo_id, filename, *args, **kwargs):
                calls.append((repo_id, filename, kwargs))
                return "/remote/fallback"

            fake_mod.hf_hub_download = fake_download
            old = sys.modules.get("huggingface_hub")
            sys.modules["huggingface_hub"] = fake_mod
            try:
                self.assertTrue(frostbyte_hub.enable(app_dir=app_dir))
                self.assertTrue(frostbyte_hub.is_enabled())
                # Second enable is idempotent.
                self.assertTrue(frostbyte_hub.enable(app_dir=app_dir))

                # local_dir materializes a real copy inside the requested dir.
                local_dir = (root / "local-target").resolve()
                res = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "Qwen-Q4.gguf", revision=rev, local_dir=str(local_dir)
                )
                out = Path(res)
                self.assertTrue(out.exists())
                self.assertTrue(out.is_relative_to(local_dir))
                self.assertEqual(out.read_bytes(), b"VERIFIED-QWEN")
                self.assertEqual(calls, [], "local_dir hit does not invoke the upstream downloader")

                # force_download bypasses the local hit and calls upstream with
                # the same arguments.
                res_force = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "Qwen-Q4.gguf", revision=rev,
                    local_dir=str(local_dir), force_download=True,
                )
                self.assertEqual(res_force, "/remote/fallback")
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][0:2], ("Qwen/Qwen-GGUF", "Qwen-Q4.gguf"))
                self.assertTrue(calls[0][2].get("force_download"))
                self.assertEqual(Path(calls[0][2].get("local_dir")), local_dir)

                # Path traversal in filename or subfolder must fall back to the
                # upstream downloader and must not create anything outside
                # local_dir.
                escape_target = root / "escape.bin"
                res_trav = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "../escape.bin", revision=rev,
                    local_dir=str(root / "local-two"),
                )
                self.assertEqual(res_trav, "/remote/fallback")
                self.assertFalse(escape_target.exists())
                res_sub = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "Qwen-Q4.gguf", revision=rev,
                    subfolder="../../away", local_dir=str(root / "local-two"),
                )
                self.assertEqual(res_sub, "/remote/fallback")
                self.assertFalse((root / "away" / "Qwen-Q4.gguf").exists())

                # Hit without local_dir returns the verified local path directly.
                res_direct = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "Qwen-Q4.gguf", revision=rev
                )
                self.assertEqual(Path(res_direct).resolve(), weight.resolve())

                # Wrong revision still falls back upstream.
                res_miss = fake_mod.hf_hub_download(
                    "Qwen/Qwen-GGUF", "Qwen-Q4.gguf", revision="b" * 40
                )
                self.assertEqual(res_miss, "/remote/fallback")
                # force_download + filename traversal + subfolder traversal + miss
                self.assertEqual(len(calls), 4)
            finally:
                frostbyte_hub.disable()
                self.assertFalse(frostbyte_hub.is_enabled())
                if old is None:
                    sys.modules.pop("huggingface_hub", None)
                else:
                    sys.modules["huggingface_hub"] = old

            # Missing hf_hub_download attribute -> enable() returns False and
            # does not flip the enabled flag.
            fake_bad = types.ModuleType("huggingface_hub")
            sys.modules["huggingface_hub"] = fake_bad
            try:
                self.assertFalse(frostbyte_hub.enable(app_dir=app_dir))
                self.assertFalse(frostbyte_hub.is_enabled())
            finally:
                sys.modules.pop("huggingface_hub", None)

            # Missing huggingface_hub module entirely -> enable() returns False.
            try:
                import huggingface_hub  # noqa: F401
                had_real = True
            except ImportError:
                had_real = False
                self.assertFalse(frostbyte_hub.enable(app_dir=app_dir))
                self.assertFalse(frostbyte_hub.is_enabled())
            if had_real:
                # Real module is installed in this environment; do not touch it.
                self.assertFalse(frostbyte_hub.is_enabled())


if __name__ == "__main__":
    unittest.main()
