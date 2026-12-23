"""Generate review-only per-repository release overlays from a local source inventory."""
import argparse
import hashlib
import tempfile
import sys
import json
import os
import re
import subprocess
import tomllib
from pathlib import Path, PurePosixPath

import yaml

EXCLUDED = {".github", "sdk", "ui", "template"}
OUTPUT = Path(__file__).resolve().parents[1] / ".sandbox/releases"
VERSION = re.compile(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?")
ACTION = "googleapis/release-please-action@5c625bfb5d1ff62eadeeb3772007f7f66fdcf071"
CHECKOUT = "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803"
WORKFLOW = ".github/workflows/plugin-autorelease.yml"
MANIFEST = ".release-please-manifest.json"
CONFIG = "release-please-config.json"
CHECK = ".github/check-plugin-versions.py"


def dump(obj):
    return json.dumps(obj, indent=2, sort_keys=True) + "\n"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def workflow(repo, publisher):
    # The existing publisher creates the release and its assets. A scoped App
    # token is required for a tag push that must trigger another workflow.
    tag = """
      - name: Hand a reviewed version bump to the existing tag publisher
        env:
          PREVIOUS: ${{ github.event.before }}
          GH_TOKEN: ${{ secrets.SPITZLI_PLUGIN_TAG_TOKEN }}
        run: |
          set -euo pipefail
          [[ "$PREVIOUS" =~ ^[0-9a-f]{40}$ ]]
          git cat-file -e "$PREVIOUS^{commit}"
          if ! git cat-file -e "$PREVIOUS:.release-please-manifest.json" 2>/dev/null; then exit 0; fi
          old=$(git show "$PREVIOUS:.release-please-manifest.json" | jq -er '.["."]')
          version=$(jq -er '.["."]' .release-please-manifest.json)
          if [[ "$old" == "$version" ]]; then exit 0; fi
          test -n "$GH_TOKEN"
          tag="v$version"
          if git show-ref --verify --quiet "refs/tags/$tag"; then
            test "$(git rev-parse "refs/tags/$tag^{commit}")" = "$GITHUB_SHA"
            exit 0
          fi
          gh api --method POST "repos/$GITHUB_REPOSITORY/git/refs" -f ref="refs/tags/$tag" -f sha="$GITHUB_SHA" --silent
""" if publisher else ""
    guard = (" && vars.SPITZLI_BLACKSMITH_READY == 'true' && vars.SPITZLI_BLACKSMITH_BUILDER_READY == 'true'"
             " && vars.SPITZLI_BLACKSMITH_REGION != ''") if publisher else ""
    return f"""name: Plugin autorelease
on:
  push:
    branches: ['**']
permissions:
  contents: read
concurrency:
  group: plugin-autorelease
  cancel-in-progress: false
jobs:
  release:
    if: github.repository == 'cloud-plugin/{repo}' && github.ref_name == github.event.repository.default_branch && github.ref_protected && vars.SPITZLI_PLUGIN_AUTORELEASE == 'true'{guard}
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: write
      pull-requests: write
      issues: write
    steps:
      - uses: {CHECKOUT}
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: python3 -I {CHECK}
{tag}      - uses: {ACTION}
        with:
          config-file: {CONFIG}
          manifest-file: {MANIFEST}
          skip-github-release: {str(publisher).lower()}
"""


def version_check(sources, crates, annotations):
    # No extra Python dependencies on the target runner. All supported YAML
    # manifests have a single top-level scalar version field.
    return '''"""Verify the approved version before handing off any release."""
import json
import re
import tomllib
from pathlib import Path

''' + f"SOURCES = {sources!r}\nCRATES = {crates!r}\nANNOTATIONS = {annotations!r}\n" + r'''
version = json.loads(Path(".release-please-manifest.json").read_text())["."]
if version == "0.0.0":
    version = json.loads(Path("release-please-config.json").read_text())["packages"]["."]["initial-version"]
if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?", version):
    raise SystemExit("Invalid release version")
if Path("VERSION").read_text().strip() != version:
    raise SystemExit("VERSION is out of sync")
for path, field in SOURCES:
    content = Path(path).read_text()
    if path.endswith(".yml"):
        found = re.findall(r"""^version:\s*['"]?([^\s'"]+)['"]?\s*(?:#.*)?$""", content, re.M)
        if found != [version]:
            raise SystemExit(f"Version mismatch in {path}")
    else:
        obj = tomllib.loads(content) if path.endswith(".toml") else json.loads(content)
        for key in field.split("."):
            obj = obj[key]
        if obj != version:
            raise SystemExit(f"Version mismatch in {path}")
for path in ANNOTATIONS:
    lines = [s for s in Path(path).read_text().splitlines() if "x-release-please-version" in s]
    if len(lines) != 1 or f'version:"{version}"' not in lines[0].replace(" ", ""):
        raise SystemExit(f"Version mismatch in {path}")
if CRATES:
    packages = tomllib.loads(Path("Cargo.lock").read_text())["package"]
    for name in CRATES:
        local = [p["version"] for p in packages if p["name"] == name and "source" not in p]
        if local != [version]:
            raise SystemExit("Local Cargo.lock entries must match the release version")
'''


def bundle(cache, repo):
    require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]*", repo), "Unsafe repository name")
    tree = json.loads((cache / (repo + ".json")).read_text())
    require(not tree["truncated"], "Incomplete repository inventory")
    blobs = {entry["path"]:entry.get("sha") for entry in tree["tree"] if entry["type"]=="blob"}
    paths = sorted(blobs)
    require(not set(paths).intersection({WORKFLOW, CHECK, MANIFEST, CONFIG, "VERSION"}),
            "Existing release configuration requires manual reconciliation")

    def read(path):
        require(path in paths and not PurePosixPath(path).is_absolute() and ".." not in PurePosixPath(path).parts,
                "Invalid or missing inventory path")
        data = (cache / repo / path.replace("/", "_")).read_bytes()
        digest = hashlib.sha1(f"blob {len(data)}\0".encode()+data, usedforsecurity=False).hexdigest()
        require(blobs[path] == digest, f"Cached source differs from {repo}@{tree['sha']}: {path}")
        return data.decode()

    sources, versions, crates, annotations, output = [], set(), [], [], {}

    def add(path, field, value):
        require(isinstance(value, str) and VERSION.fullmatch(value), "Unsupported manifest version")
        sources.append((path, field))
        versions.add(value)

    inherited = []
    if "Cargo.toml" in paths:
        cargo = tomllib.loads(read("Cargo.toml"))
        workspace = cargo.get("workspace", {})
        if "package" in workspace:
            add("Cargo.toml", "workspace.package.version", workspace["package"]["version"])
        for path in ["Cargo.toml"] + [f"{m}/Cargo.toml" for m in workspace.get("members", [])]:
            package = tomllib.loads(read(path)).get("package")
            if not package:
                continue
            if package["version"] != {"workspace": True}:
                add(path, "package.version", package["version"])
            elif "package" not in workspace:
                inherited.append(path)
            if "Cargo.lock" in paths:
                require(re.fullmatch(r"[\w-]+", package["name"]), "Invalid crate name")
                crates.append(package["name"])

    publisher = False
    for path in paths:
        if path in ("manifest.json", "package.json") or re.fullmatch(r"extensions/[^/]+/package.json", path):
            add(path, "version", json.loads(read(path))["version"])
        elif path in ("plugin.yml", "provider/plugin.yml", "manifest.yml", "reservations.yml") or re.fullmatch(r"manifests/[^/]+/plugin.yml", path):
            add(path, "version", yaml.safe_load(read(path))["version"])
        elif path.startswith(".github/workflows/") and path.endswith((".yml", ".yaml")):
            jobs = yaml.safe_load(read(path)).get("jobs", {})
            release = jobs.get("release", {})
            if "refs/tags/v" in str(release.get("if", "")):
                require("SPITZLI_BLACKSMITH_READY" in release["if"], "Unknown tag publication policy")
                publisher = True

    require(len(versions) == 1, "Version sources missing or disagree")
    version = next(iter(versions))
    for path in inherited:
        # Some libraries inherit a version only when composed into the Core
        # workspace. Make version ownership explicit in the proposed overlay.
        updated, count = re.subn(r'^version\.workspace\s*=\s*true[ \t]*$', f'version = "{version}"', read(path), flags=re.M)
        require(count == 1, "Cannot safely detach inherited Cargo version")
        output[path] = updated
        add(path, "package.version", version)
    tags = (cache / (repo + "._tags")).read_text().splitlines()
    require(not tags or "v" + version in tags, "Tag and manifest require reconciliation")
    extras = [{"type": "yaml" if path.endswith(".yml") else path.rsplit(".", 1)[1],
               "path": path, "jsonpath": "$." + field} for path, field in sources]
    if crates:
        # release-please GenericToml uses tagged scalars in its JSONPath input.
        # Avoid matching registry/git dependencies or unrelated tooling crates.
        predicate = " || ".join(f'@.name.value == "{name}"' for name in crates)
        extras.append({"type": "toml", "path": "Cargo.lock",
                       "jsonpath": f"$.package[?(!@.source && ({predicate}))].version"})
    for path in paths:
        if not re.fullmatch(r"extensions/[^/]+/src/manifest.ts", path):
            continue
        lines = read(path).splitlines(keepends=True)
        selected = [i for i, line in enumerate(lines) if f'version:"{version}"' in line.replace(" ", "")]
        require(len(selected) == 1, "Cannot identify a unique extension manifest version")
        i = selected[0]
        require(VERSION.search(lines[i]).group() == version, "Ambiguous extension annotation")
        lines[i] = lines[i].rstrip("\n") + " // x-release-please-version\n"
        output[path] = "".join(lines)
        annotations.append(path)
        extras.append({"type": "generic", "path": path})
    package = {"release-type": "simple", "version-file": "VERSION", "include-component-in-tag": False,
               "include-v-in-tag": True, "extra-files": extras}
    if not tags:
        package["initial-version"] = version
    if "-" in version:
        package.update({"versioning": "prerelease", "prerelease": True})
    output.update({
        "VERSION": version + "\n", CONFIG: dump({"packages": {".": package}}),
        MANIFEST: dump({".": version if tags else "0.0.0"}), WORKFLOW: workflow(repo, publisher),
        CHECK: version_check(sources, crates, annotations),
    })
    # Run only our generated verifier. Treat upstream files exclusively as data.
    with tempfile.TemporaryDirectory() as temp:
        for path, _ in sources:
            target = Path(temp, path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(read(path))
        if crates:
            Path(temp, "Cargo.lock").write_text(read("Cargo.lock"))
        for path in [MANIFEST, CONFIG, "VERSION", *annotations, *inherited]:
            target = Path(temp, path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(output[path])
        subprocess.run([sys.executable, "-I", "-c", output[CHECK]], cwd=temp, check=True)
    return output, {"repository": repo, "tree": tree["sha"], "version": version,
                    "publisher": "existing-tag-workflow" if publisher else "release-please",
                    "lockfileReview": "standalone.json" in paths and
                    json.loads(read("standalone.json")).get("lockfileRequiresRegeneration", False)}


def generate(cache, out, schema=None):
    require(OUTPUT.resolve() == OUTPUT and out.resolve().is_relative_to(OUTPUT),
            "Use the ignored .sandbox/releases output directory")
    listing = json.loads((cache / "repositories.list").read_text())
    require(isinstance(listing, list) and 0 < len(listing) < 1000, "Empty or incomplete repository inventory")
    repos = sorted(entry["name"] for entry in listing if entry["isArchived"] is False and entry["name"] not in EXCLUDED)
    require(repos and len(repos) == len(set(repos)), "Missing or duplicate active plugin repositories")
    require(not any(p.is_dir() and p.name not in repos for p in out.glob("*")),
            "Stale output detected. Choose a fresh directory under .sandbox/releases")
    plans = [bundle(cache, repo) for repo in repos]
    if schema:
        subprocess.run(["node", "-e", """
const fs=require("node:fs"),Ajv=require("ajv");
const check=new Ajv({strict:false,validateFormats:false}).compile(JSON.parse(fs.readFileSync(process.argv[1])));
for(const config of JSON.parse(fs.readFileSync(0)))if(!check(config))throw Error(JSON.stringify(check.errors));
""", str(schema)], input=json.dumps([json.loads(files[CONFIG]) for files, _ in plans]), text=True, check=True)
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    for files, info in plans:
        for path, data in files.items():
            dest = out / info["repository"] / path
            require(dest.resolve().is_relative_to(out.resolve()), "Output must stay within the release directory")
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(data)
    inventory = out / "inventory.json"
    require(not inventory.is_symlink(), "Unexpected inventory symlink")
    inventory.write_text(dump([info for _, info in plans]))
    print(f"Generated {len(plans)} local bundles, {sum(info['publisher'] == 'existing-tag-workflow' for _, info in plans)} existing tag workflows preserved")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--schema", type=Path, help="Validate against the release-please schema using local Ajv")
    args = parser.parse_args()
    os.umask(0o077)
    generate(args.cache, args.out, args.schema)
