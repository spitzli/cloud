"""Build a self-contained, content-addressed single-service operator package.

Run on the approved build host. The generated digest is input to manual release
approval. No credential, service address, registry login or signing key is needed.
"""
from argparse import ArgumentParser
import hashlib
import json
from pathlib import Path
import shutil
import tempfile


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def package(definition, binary, descriptor, output):
    if output.exists():
        raise FileExistsError("Use a new directory for each immutable release")
    data = json.loads(definition.read_text(encoding="utf-8"))
    manifest = data["manifest"]
    backend, = manifest["backend"]
    if "artifact" in backend or "descriptor" in backend:
        raise ValueError("Expected a release template without artifact pins")
    output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        root = Path(tmp) / "bundle"
        root.mkdir()
        def copy(source, name):
            if source.is_symlink() or not source.is_file():
                raise ValueError("Use regular artifact files")
            target = root / name
            shutil.copyfile(source, target)
            target.chmod(0o755 if name == "provider" else 0o644)
            return {"entry": name, "sha256": digest(target)}
        backend["artifact"] = {"kind": "binary", "binary": copy(binary, "provider")}
        backend["descriptor"] = copy(descriptor, "descriptor.pb")
        if "settings" in manifest:
            manifest["settings"]["descriptor"] = backend["descriptor"]
        release = root / "release.json"
        release.write_text(json.dumps(data, ensure_ascii=False, sort_keys=True,
                                      separators=(",", ":"))+"\n", encoding="utf-8")
        pin = digest(release)
        root.rename(output)
    return {"entry":str(output / "release.json"), "sha256":pin}


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    for key in ["definition", "binary", "descriptor", "output"]:
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    print(json.dumps(package(**vars(args))))
