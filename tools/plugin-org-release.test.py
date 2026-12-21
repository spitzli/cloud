"""Offline release-overlay tests with synthetic repositories."""
import hashlib
import contextlib
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

import yaml

release = runpy.run_path(str(Path(__file__).with_name("plugin-org-release.py")))
ROOT = Path(".sandbox/releases")


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        ROOT.mkdir(parents=True, exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name)
        self.repo = self.cache / "example"
        self.repo.mkdir()
        (self.cache / "example._tags").write_text("v0.2.0\n")
        self.paths = []

    def store(self, path, text):
        (self.repo / path.replace("/", "_")).write_text(text)
        if path not in self.paths:
            self.paths.append(path)
        def digest(p):
            data = (self.repo / p.replace("/", "_")).read_bytes()
            return hashlib.sha1(f"blob {len(data)}\0".encode()+data,usedforsecurity=False).hexdigest()
        tree = {"tree": [{"path": p, "type": "blob", "sha":digest(p)} for p in self.paths], "sha": "a" * 40, "truncated": False}
        (self.cache / "example.json").write_text(json.dumps(tree))

    def plan(self):
        return release["bundle"](self.cache, "example")

    def test_workspace_lock_and_guards(self):
        self.store("Cargo.toml", '[workspace]\nmembers = ["provider"]\n[workspace.package]\nversion = "0.2.0"\n')
        self.store("provider/Cargo.toml", '[package]\nname = "provider"\nversion.workspace = true\n')
        self.store("Cargo.lock", 'version = 4\n[[package]]\nname = "provider"\nversion = "0.2.0"\n')
        self.store("provider/plugin.yml", "version: 0.2.0\n")
        self.store("tools/other/Cargo.toml", '[package]\nname="unrelated"\nversion="8.0.0"')
        files, info = self.plan()
        self.assertEqual(info["publisher"], "release-please")
        package = json.loads(files[release["CONFIG"]])["packages"]["."]
        changes = {obj["path"]: obj["jsonpath"] for obj in package["extra-files"]}
        self.assertEqual(changes["Cargo.toml"], "$.workspace.package.version")
        self.assertNotIn("provider/Cargo.toml", changes)
        self.assertIn("!@.source", changes["Cargo.lock"])
        self.assertIn('"provider"', changes["Cargo.lock"])
        self.assertNotIn("unrelated", changes["Cargo.lock"])
        self.assertIn("github.ref_protected", files[release["WORKFLOW"]])
        self.assertNotIn("GH_TOKEN", files[release["WORKFLOW"]])
        check = files[release["CHECK"]]
        for path in self.paths:
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((self.repo / path.replace("/", "_")).read_bytes())
        for path in ("VERSION", release["MANIFEST"]):
            (self.repo / path).write_text(files[path])
        subprocess.run([sys.executable, "-I", "-c", check], cwd=self.repo, check=True)
        (self.repo / "Cargo.lock").write_text('version = 4\n[[package]]\nname = "provider"\nversion = "0.1.0"\n')
        self.assertNotEqual(subprocess.run([sys.executable, "-I", "-c", check], cwd=self.repo, capture_output=True).returncode, 0)

    def test_reject_modified_cache(self):
        self.store("package.json", '{"version":"0.2.0"}')
        (self.repo / "package.json").write_text('{"version":"0.2.1"}')
        with self.assertRaisesRegex(ValueError, "Cached source differs"):
            self.plan()

    def test_inheritance_outside_the_repository_and_initial_version(self):
        (self.cache / "example._tags").write_text("")
        self.store("Cargo.toml",'[package]\nname = "example"\nversion.workspace = true\n')
        self.store("plugin.yml","version: 0.2.0\n")
        files,_ = self.plan()
        self.assertIn('version = "0.2.0"',files["Cargo.toml"])
        self.assertEqual(json.loads(files[release["MANIFEST"]])["."],"0.0.0")
        self.assertEqual(json.loads(files[release["CONFIG"]])["packages"]["."]["initial-version"],"0.2.0")

    def test_existing_tag_workflow_retains_ownership(self):
        self.store("manifest.json", '{"version":"0.2.0","coreVersion":">=0.1.0"}')
        workflow = ".github/workflows/publish.yml"
        self.store(workflow, """jobs:
  release:
    if: vars.SPITZLI_BLACKSMITH_READY == 'true' && startsWith(github.ref, 'refs/tags/v')
""")
        files, info = self.plan()
        self.assertEqual(info["publisher"], "existing-tag-workflow")
        self.assertNotIn(workflow, files)
        job = yaml.safe_load(files[release["WORKFLOW"]])["jobs"]["release"]
        self.assertIn("SPITZLI_BLACKSMITH_BUILDER_READY", job["if"])
        self.assertIn("SPITZLI_PLUGIN_AUTORELEASE", job["if"])
        self.assertTrue(job["steps"][-1]["with"]["skip-github-release"])
        self.assertIn("SPITZLI_PLUGIN_TAG_TOKEN", files[release["WORKFLOW"]])
        self.assertNotIn("coreVersion", files[release["CONFIG"]])

    def test_local_overlay_and_exclusions(self):
        self.store("package.json", '{"version":"0.2.0"}')
        path = "extensions/demo/src/manifest.ts"
        self.store(path, 'export const entry = {version:"0.2.0"};\n')
        for repo in release["EXCLUDED"]:
            (self.cache / (repo + ".json")).write_text("{}")
        (self.cache / "stale.json").write_text("{}")
        (self.cache / "retired.json").write_text("{}")
        listing = [{"name": name, "isArchived": False} for name in [*release["EXCLUDED"], "example"]]
        listing.append({"name": "retired", "isArchived": True})
        (self.cache / "repositories.list").write_text(json.dumps(listing))
        out = self.cache / "out"
        with contextlib.redirect_stdout(io.StringIO()):
            release["generate"](self.cache, out)
        self.assertEqual(len(json.loads((out / "inventory.json").read_text())), 1)
        self.assertIn("x-release-please-version", (out / "example" / path).read_text())
        self.assertNotIn("x-release-please-version", (self.repo / path.replace("/", "_")).read_text())

    def test_reject_incomplete_or_conflicting_inventory(self):
        self.store("manifest.yml", "version: 0.2.0\n")
        self.store("manifest.json", '{"version":"0.3.0"}')
        with self.assertRaisesRegex(ValueError, "disagree"):
            self.plan()
        self.store("manifest.json", '{"version":"0.2.0"}')
        self.store(release["WORKFLOW"], "existing workflow")
        with self.assertRaisesRegex(ValueError, "reconciliation"):
            self.plan()
        (self.cache / "example.json").write_text('{"truncated":true}')
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.plan()


if __name__ == "__main__":
    unittest.main()
