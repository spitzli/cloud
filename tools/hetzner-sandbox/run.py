"""Start the pinned native plugin with its built-in, loopback-only fake project."""
import argparse
import io
import json
import os
from pathlib import Path
import signal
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
        raise SystemExit("Expected the pinned provider test module")
    return text.replace(marker, replacement)


def build(source: Path) -> Path:
    archive = subprocess.check_output([
        "git", "--no-replace-objects", "-C", source, "archive", "--format=tar",
        REVISION, "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src", "manifests",
    ], env=BUILD_ENV, stdin=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="hetzner-sandbox-") as directory:
        tree = Path(directory)
        with tarfile.open(fileobj=io.BytesIO(archive)) as files:
            files.extractall(tree, filter="data")
        channel = tomllib.loads((tree / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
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
    parser.add_argument("--source", type=Path, default=cached if cached.is_dir() else HERE.parents[2] / "cloud-plugin-hetzner")
    parser.add_argument("--scenario", choices=["empty", "populated", "lost-create"], default="empty")
    parser.add_argument("--rpc-stdin", action="store_true", help="Read a fresh 64-character hex RPC token from stdin")
    parser.add_argument("--bridge", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--smoke", action="store_true", help="Run the real RPC lifecycle and exit")
    args = parser.parse_args()
    # Unwind the temporary tree on normal supervisor shutdown during compilation.
    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    binary = build(args.source)
    env = {"SANDBOX_SCENARIO": args.scenario}
    if args.bridge or args.rpc_stdin:
        env["SANDBOX_RPC_STDIN"] = "1"
    if args.bridge:
        env["SANDBOX_BRIDGE"] = "1"
    if args.smoke:
        env["SANDBOX_SMOKE"] = "1"
    os.execve(binary, [str(binary), "--exact", TEST, "--nocapture"], env)
