"""Generate review-only per-repository release overlays from a local source inventory."""
import argparse
import hashlib
import tempfile
import sys
import json
import os
import re
import subprocess
from pathlib import Path, PurePosixPath

import yaml

EXCLUDED = {".github"}
OUTPUT = Path(__file__).resolve().parents[1] / ".sandbox/releases"
TEMPLATES = Path(__file__).resolve().with_name("plugin-release")
WORKFLOW = ".github/workflows/release.yml"
CHECK = ".github/versions.py"
ANALYZER = ".github/release.mjs"


def dump(obj):
    return json.dumps(obj, indent=2, sort_keys=True) + "\n"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def native_workflow(source, template):
    """Migrate known publisher layouts without replacing build, region or signing policy."""
    old = "(startsWith(github.ref, 'refs/tags/v') && github.event_name == 'push')"
    guard = template.split("  release:\n", 1)[1].split("    if: ", 1)[1].splitlines()[0]
    plan = template.split("jobs:\n", 1)[1].split("  check:\n", 1)[0]
    dispatch = template.split("  workflow_dispatch:\n", 1)[1].split("permissions:\n", 1)[0]
    workflow = yaml.safe_load(source)
    jobs = workflow["jobs"]
    condition = jobs["release"]["if"]
    if condition == guard:
        require(set(workflow[True]) == {"pull_request", "workflow_dispatch"}
                and jobs["release"]["needs"] == ["check", "plan"]
                and all(jobs[job]["runs-on"] == "ubuntu-24.04" for job in ("check", "release"))
                and "  plan:\n" in source and "  check:\n" in source
                and all(jobs[job]["env"].get("SPITZLI_OCI_BACKEND") == "github-buildx"
                        for job in ("check", "release")), "Unknown hosted release policy")
        return source.split("  plan:\n")[0] + plan + "  check:\n" + source.split("  check:\n", 1)[1]
    policy = condition.split(" && " + old)[0].split(" && (" + guard)[0]
    require("SPITZLI_BLACKSMITH_BUILDER_READY" in policy and policy != condition, "Unknown native release policy")
    plan += """      - name: Require qualified native runners for publication
        if: inputs.publish && !(""" + policy + """)
        run: |
          echo 'Native publication requires an approved Blacksmith runner, builder and region.' >&2
          exit 1

"""
    if "  plan:\n" in source:
        require(guard in source and "  push:" not in source, "Unknown native release policy")
        return source.split("  plan:\n")[0] + plan + "  check:\n" + source.split("  check:\n", 1)[1]
    require(old in source and "SPITZLI_BLACKSMITH_BUILDER_READY" in source
            and source.count("          gh release create ") == 1, "Unknown native release policy")
    source = source.replace("  push:\n", "").replace("  workflow_dispatch:\n", "  workflow_dispatch:\n" + dispatch)
    source = source.replace("jobs:\n", "jobs:\n" + plan).replace(old, "(" + guard + ")")
    source = source.replace("    needs: check\n", "    needs: [check, plan]\n")
    source = source.replace("    needs: release\n", "    needs: [release, plan]\n")
    source = source.replace("GITHUB_REF_NAME", "RELEASE_TAG")
    source = source.replace("tools/plugin-ci/BLACKSMITH.md", "sdk/ORG-RELEASE.md")
    source = source.replace("release tags using the repository's tag policy", "main")
    source = source.replace("Publish exact assets on the existing source tag", "Tag and publish the checked source")
    prefix, publisher = source.split("  release:\n", 1)
    publisher = publisher.replace("    env:\n", "    env:\n      RELEASE_TAG: ${{ needs.plan.outputs.tag }}\n", 1)
    publisher = publisher.replace("    steps:\n", """    steps:
      - uses: actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131
        with:
          name: plugin-changelog
          path: ${{ runner.temp }}
      - name: Require current main before publishing the image
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: test "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" = "$GITHUB_SHA"
""", 1)
    publisher = publisher.replace("          gh release create ", """          test "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" = "$GITHUB_SHA"
          gh api --method POST "repos/$GITHUB_REPOSITORY/git/refs" -f ref="refs/tags/$RELEASE_TAG" -f sha="$GITHUB_SHA" --silent
          gh release create """)
    publisher = re.sub(r"--generate-notes|--notes '[^']+'", '--notes-file "$RUNNER_TEMP/CHANGELOG.md" "$RUNNER_TEMP/CHANGELOG.md"', publisher)
    if "  registry:\n" in publisher:
        publisher, registry = publisher.split("  registry:\n", 1)
        publisher += "  registry:\n" + registry.replace("    steps:\n", """    env:
      RELEASE_TAG: ${{ needs.plan.outputs.tag }}
    steps:
""", 1)
    result = prefix + "  release:\n" + publisher
    workflow = yaml.safe_load(result)
    require(set(workflow[True]) == {"pull_request", "workflow_dispatch"} and "--notes-file" in result
            and workflow["jobs"]["release"]["needs"] == ["check", "plan"], "Unsafe native migration")
    return result


def bundle(cache, repo):
    require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]*", repo), "Unsafe repository name")
    tree = json.loads((cache / (repo + ".json")).read_text())
    require(not tree["truncated"], "Incomplete repository inventory")
    blobs = {entry["path"]:entry.get("sha") for entry in tree["tree"] if entry["type"]=="blob"}
    paths = sorted(blobs)
    def read(path):
        require(path in paths and not PurePosixPath(path).is_absolute() and ".." not in PurePosixPath(path).parts,
                "Invalid or missing inventory path")
        data = (cache / repo / path.replace("/", "_")).read_bytes()
        digest = hashlib.sha1(f"blob {len(data)}\0".encode()+data, usedforsecurity=False).hexdigest()
        require(blobs[path] == digest, f"Cached source differs from {repo}@{tree['sha']}: {path}")
        return data.decode()

    template = (TEMPLATES / "release.yml").read_text()
    output = {CHECK: (TEMPLATES / "versions.py").read_text(), ANALYZER: (TEMPLATES / "release.mjs").read_text()}
    for key in output:
        if key in paths:
            require(read(key).splitlines()[0] == output[key].splitlines()[0], "Unknown release helper requires reconciliation")
    require(not set(paths).intersection({"release-please-config.json", ".release-please-manifest.json",
                                         ".github/workflows/plugin-autorelease.yml"}), "Remove legacy autorelease first")
    native = []
    for path in paths:
        if not re.fullmatch(r"\.github/workflows/[^/]+\.ya?ml", path):
            continue
        workflow = read(path)
        if path == WORKFLOW:
            require(workflow.startswith("name: Semantic plugin release\n"), "Existing workflow requires reconciliation")
        elif re.search(r"^  release:|gh release create", workflow, re.M):
            native.append(path)
    require(len(native) <= 1 and not (native and WORKFLOW in paths), "Conflicting release owners")
    if native:
        output[native[0]] = native_workflow(read(native[0]), template)
        for file in ("scripts/plugin-release/release.mjs", "scripts/finalize.mjs"):
            if file in paths:
                output[file] = read(file).replace("tag: process.env.GITHUB_REF_NAME",
                                                 "tag: process.env.RELEASE_TAG ?? process.env.GITHUB_REF_NAME")
    else:
        output[WORKFLOW] = template

    # Only the trusted local version checker runs. Upstream files are data.
    with tempfile.TemporaryDirectory() as temp:
        for path in paths:
            if not re.fullmatch(r"(?:.*/)?Cargo\.toml|Cargo\.lock|(?:manifest|standalone|package|plugin)\.json|"
                                r"(?:provider/|manifests/[^/]+/)?plugin\.yml|(?:manifest|reservations)\.yml|"
                                r"extensions/[^/]+/(?:package.json|src/manifest.ts)", path):
                continue
            data = read(path)
            dest = Path(temp, path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(data)
        result = subprocess.run([sys.executable, "-I", str(TEMPLATES / "versions.py")], cwd=temp,
                                capture_output=True, text=True)
        require(result.returncode == 0, f"{repo} versions disagree: {result.stderr}")
        version = result.stdout.strip()
    return output, {"repository": repo, "tree": tree["sha"], "version": version,
                    "publisher": "native-dispatch" if native else "source-dispatch",
                    "workflow": native[0] if native else WORKFLOW,
                    "lockfileReview": "standalone.json" in paths and
                    json.loads(read("standalone.json")).get("lockfileRequiresRegeneration", False)}


def generate(cache, out):
    require(OUTPUT.resolve() == OUTPUT and out.resolve().is_relative_to(OUTPUT),
            "Use the ignored .sandbox/releases output directory")
    listing = json.loads((cache / "repositories.list").read_text())
    require(isinstance(listing, list) and 0 < len(listing) < 1000, "Empty or incomplete repository inventory")
    repos = sorted(entry["name"] for entry in listing if entry["isArchived"] is False and entry["name"] not in EXCLUDED)
    require(repos and len(repos) == len(set(repos)), "Missing or duplicate active plugin repositories")
    require(not any(p.is_dir() and p.name not in repos for p in out.glob("*")),
            "Stale output detected. Choose a fresh directory under .sandbox/releases")
    plans = [bundle(cache, repo) for repo in repos]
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
    print(f"Generated {len(plans)} local bundles, {sum(info['publisher'] == 'native-dispatch' for _, info in plans)} native publishers preserved")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    generate(args.cache, args.out)
