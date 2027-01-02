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
        self.assertEqual(info["publisher"], "source-dispatch")
        workflow = yaml.safe_load(files[release["WORKFLOW"]])
        self.assertEqual(set(workflow[True]), {"workflow_dispatch"})
        self.assertFalse(workflow[True]["workflow_dispatch"]["inputs"]["publish"]["default"])
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        job = workflow["jobs"]["release"]
        self.assertIn("refs/heads/main", job["if"])
        self.assertIn("inputs.publish", job["if"])
        self.assertEqual(job["needs"], ["plan", "check"])
        self.assertNotIn("GH_TOKEN", str(workflow["jobs"]["plan"]))
        self.assertIn("git/refs", str(job))
        self.assertIn("CHANGELOG.md", str(job))
        check = files[release["CHECK"]]
        for path in self.paths:
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((self.repo / path.replace("/", "_")).read_bytes())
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
        files, info = self.plan()
        self.assertNotIn("Cargo.toml", files)
        self.assertEqual(info["version"], "0.2.0")

    def test_existing_tag_workflow_retains_ownership(self):
        self.store("manifest.json", '{"version":"0.2.0","coreVersion":">=0.1.0"}')
        workflow = ".github/workflows/plugin.yml"
        self.store(workflow, """name: Native plugin
on:
  push:
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
  release:
    needs: check
    if: vars.SPITZLI_BLACKSMITH_BUILDER_READY == 'true' && (startsWith(github.ref, 'refs/tags/v') && github.event_name == 'push')
    env:
      PLATFORM: native
    steps:
      - run: |
          gh release create "$GITHUB_REF_NAME" manifest.json --verify-tag --generate-notes
  registry:
    needs: release
    if: vars.SPITZLI_BLACKSMITH_READY == 'true' && (startsWith(github.ref, 'refs/tags/v') && github.event_name == 'push')
    steps:
      - run: verify-signature
""")
        files, info = self.plan()
        self.assertEqual(info["publisher"], "native-dispatch")
        self.assertNotIn(release["WORKFLOW"], files)
        migrated = yaml.safe_load(files[workflow])
        self.assertEqual(set(migrated[True]), {"pull_request", "workflow_dispatch"})
        job = migrated["jobs"]["release"]
        for field in ("SPITZLI_BLACKSMITH_BUILDER_READY", "refs/heads/main", "inputs.publish"):
            self.assertIn(field, job["if"])
        self.assertNotIn("GITHUB_REF_NAME", str(job))
        self.assertIn("RELEASE_TAG", job["env"])
        self.assertIn("verify-signature", str(migrated["jobs"]["registry"]))
        self.assertIn("Require qualified native runners", str(migrated["jobs"]["plan"]))
        self.store(workflow, files[workflow])
        self.assertEqual(self.plan()[0], files)

    def test_hosted_publisher_keeps_its_checks_and_manual_gate(self):
        template = (release["TEMPLATES"] / "release.yml").read_text()
        guard = template.split("  release:\n")[1].split("    if: ")[1].splitlines()[0]
        source = f"""name: Native plugin
on:
  pull_request:
  workflow_dispatch:
jobs:
  plan:
    runs-on: ubuntu-24.04
  check:
    runs-on: ubuntu-24.04
    env:
      SPITZLI_OCI_BACKEND: github-buildx
  release:
    needs: [check, plan]
    if: {guard}
    runs-on: ubuntu-24.04
    env:
      SPITZLI_OCI_BACKEND: github-buildx
  registry:
    steps:
      - run: verify-signature
"""
        migrate = release["native_workflow"]
        result = migrate(source, template)
        self.assertEqual(result.split("  check:\n")[1], source.split("  check:\n")[1])
        self.assertEqual(result, migrate(result, template))
        for invalid in [source.replace("pull_request:", "push:"),
                        source.replace("check, plan", "plan"),
                        source.replace("github-buildx", "unknown")]:
            with self.assertRaises(ValueError):
                migrate(invalid, template)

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
        self.assertTrue((out / "example" / release["WORKFLOW"]).is_file())
        self.assertFalse((out / "example" / path).exists())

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
