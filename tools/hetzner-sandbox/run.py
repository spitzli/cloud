"""Start the native plugin with its built-in, loopback-only fake project."""
import argparse
import io
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import tarfile
import tempfile
import tomllib

HERE = Path(__file__).resolve().parent
REVISION = "d9f2892c5853125a8ba392166f9dbbd3f6655f91"
TEST = "hetzner::tests::local_sandbox"


# Pass only toolchain locations to trusted local tools. Never forward provider
# credentials, arbitrary compiler wrappers, Git overrides or proxy variables.
BUILD_ENV = {k: os.environ[k] for k in ("PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME") if k in os.environ}
BUILD_ENV.update(GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0", CARGO_NET_OFFLINE="true")


def replace_once(text: str, marker: str, replacement: str) -> str:
    if text.count(marker) != 1:
        raise SystemExit("Incompatible Hetzner test module. Check the fixture markers against the pinned revision.")
    return text.replace(marker, replacement)


def snapshot_local(source: Path, tree: Path) -> None:
    """Copy only the inputs of the trusted Rust library into a disposable tree."""
    budget = 8 * 1024 * 1024
    count = 0

    def copy_file(parent: int, name: str, dest: Path) -> None:
        nonlocal budget
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise SystemExit("Local sandbox inputs must be regular files")
            data = stream.read(budget + 1)
        budget -= len(data)
        if budget < 0:
            raise SystemExit("Local Hetzner source exceeds the 8 MiB limit")
        dest.write_bytes(data)

    root = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
            copy_file(root, name, tree / name)
        package = tomllib.loads((tree / "Cargo.toml").read_text()).get("package", {})
        if package.get("name") != "cloud-plugin-hetzner" or package.get("build"):
            raise SystemExit("Expected a trusted cloud-plugin-hetzner checkout without a build script")

        def fail(error: OSError) -> None:
            raise error

        for relative, dirs, files, parent in os.fwalk("src", dir_fd=root, onerror=fail):
            count += len(dirs) + len(files)
            if count > 1024 or len(Path(relative).parts) > 24:
                raise SystemExit("Local Hetzner source tree too large or deeply nested")
            dirs[:] = [name for name in dirs if not name.startswith(".")]
            dest = tree / relative
            dest.mkdir()
            for name in files:
                if name.endswith(".rs") and not name.startswith("."):
                    copy_file(parent, name, dest / name)
    finally:
        os.close(root)
    if not (tree / "src/hetzner.rs").is_file() or not (tree / "src/tests.rs").is_file():
        raise SystemExit("Missing native Hetzner fixture sources")
    for reserved in ("sandbox.rs", "tokens.rs"):
        if (tree / "src" / reserved).exists():
            raise SystemExit(f"src/{reserved} is reserved for the sandbox harness")


def build(source: Path, native_source: Path | None = None) -> Path:
    with tempfile.TemporaryDirectory(prefix="hetzner-sandbox-") as directory:
        tree = Path(directory)
        if native_source is None:
            archive = subprocess.check_output([
                "git", "--no-replace-objects", "-C", source, "archive", "--format=tar",
                REVISION, "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src", "manifests",
            ], env=BUILD_ENV, stdin=subprocess.DEVNULL)
            with tarfile.open(fileobj=io.BytesIO(archive)) as files:
                files.extractall(tree, filter="data")
        else:
            snapshot_local(native_source, tree)
        channel = tomllib.loads((tree / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
        if not isinstance(channel, str) or not channel:
            raise SystemExit("Expected a Rust toolchain channel in rust-toolchain.toml")
        installed = subprocess.check_output(["rustup", "toolchain", "list"], text=True, env=BUILD_ENV, stdin=subprocess.DEVNULL)
        if not any(line.startswith(channel + "-") for line in installed.splitlines()):
            raise SystemExit(f"Install the pinned Rust {channel} toolchain separately before running offline")
        module = tree / "src/hetzner.rs"
        text = module.read_text()
        text = replace_once(text, "mod tests {", 'mod tests {\n    include!("sandbox.rs");')
        module.write_text(replace_once(text, "                    OPERATOR_TOKEN,",
                                       "                    test::sandbox_operator_token(),"))
        helpers = tree / "src/tests.rs"
        text = replace_once(helpers.read_text(), 'format!("Bearer {RPC_TOKEN}")',
                            'format!("Bearer {}", sandbox_rpc_token())')
        text = replace_once(text, 'parse().unwrap(), RPC_TOKEN)', 'parse().unwrap(), sandbox_rpc_token())')
        helpers.write_text(text + '\ninclude!("tokens.rs");\n')
        for file in ("sandbox.rs", "tokens.rs"):
            (tree / "src" / file).write_bytes((HERE / file).read_bytes())
        result = subprocess.run([
            "rustup", "run", channel, "cargo", "test", "--lib", "--no-run",
            "--frozen", "--message-format=json-render-diagnostics",
            "--target-dir", HERE.parents[1] / "target/hetzner-sandbox",
        ], cwd=tree, check=True, stdout=subprocess.PIPE, env=BUILD_ENV, stdin=subprocess.DEVNULL)
        artifacts = [obj["executable"] for line in result.stdout.splitlines()
                     if (obj := json.loads(line)).get("executable")]
        [executable] = artifacts
        names = subprocess.check_output([executable, "--list", "--format=terse"], env={}, text=True, stdin=subprocess.DEVNULL)
        if f"{TEST}: test" not in names.splitlines():
            raise SystemExit("Native sandbox entry point missing from test binary")
        return Path(executable)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    cached = HERE.parents[1] / ".sandbox" / "cloud-plugin-hetzner"
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--native-source", type=Path, help="Build a trusted local Hetzner working directory instead of the pin")
    inputs.add_argument("--source", type=Path, default=cached if cached.is_dir() else HERE.parents[2] / "cloud-plugin-hetzner")
    parser.add_argument("--scenario", choices=["empty", "populated", "lost-create"], default="empty")
    parser.add_argument("--rpc-stdin", action="store_true", help="Read a fresh 64-character hex RPC token from stdin")
    parser.add_argument("--bridge", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--smoke", action="store_true", help="Run the real RPC lifecycle and exit")
    args = parser.parse_args()
    # Unwind the temporary tree on normal supervisor shutdown during compilation.
    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    try:
        binary = build(args.source, args.native_source)
    except subprocess.CalledProcessError as error:
        # Git and Cargo have already printed their diagnostics to the terminal.
        raise SystemExit(error.returncode) from None
    except (OSError, ValueError, KeyError) as error:
        raise SystemExit(f"Cannot prepare Hetzner sandbox inputs: {error}") from None
    env = {"SANDBOX_SCENARIO": args.scenario}
    if args.bridge or args.rpc_stdin:
        env["SANDBOX_RPC_STDIN"] = "1"
    if args.bridge:
        env["SANDBOX_BRIDGE"] = "1"
    if args.smoke:
        env["SANDBOX_SMOKE"] = "1"
    os.execve(binary, [str(binary), "--exact", TEST, "--nocapture"], env)
