"""Private per-installation runtime fixture, using only disposable local PostgreSQL.

    with runtime_fixture(SERVER, "example.alpha") as dsn_file:
        # Keep the context open while config-serve reads this runtime-only file.
        runtime = {"namespace": "example.alpha", "dsnFile": str(dsn_file)}

An existing disposable database(core=True) fixture can pass admin=admin.
Only a fresh, separate plugin database is provisioned in the same container.
"""
from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "target/debug/server"


def _run(*cmd, **kwargs):
    return subprocess.check_output(cmd, text=True, **kwargs).strip()


@contextmanager
def _postgres():
    host = os.getenv("DOCKER_HOST") or _run(
        "docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"
    )
    if not host.startswith("unix://"):
        raise RuntimeError("runtime fixtures require a local Docker socket")
    password = secrets.token_hex(24)
    db = _run("docker", "run", "--pull=never", "--rm", "-d", "-p", "127.0.0.1::5432",
              "--env", "POSTGRES_PASSWORD", "postgres:19.0-alpine",
              env={**os.environ, "POSTGRES_PASSWORD": password})
    try:
        port = _run("docker", "port", db, "5432/tcp").rsplit(":", 1)[1]
        deadline = time.monotonic() + 20
        while subprocess.run(["docker", "exec", db, "pg_isready", "-q", "-h",
                              "127.0.0.1", "-U", "postgres", "-d", "postgres"]).returncode:
            if time.monotonic() >= deadline:
                raise RuntimeError("plugin database not ready")
            time.sleep(.2)
        yield f"postgresql://postgres:{password}@127.0.0.1:{port}/cloud"
    finally:
        subprocess.run(["docker", "stop", "-t", "2", db], check=True, stdout=subprocess.DEVNULL)


@contextmanager
def runtime_fixture(server=SERVER, namespace="example.alpha", *, admin=None):
    """Return a Path. Never pass a production DSN or an environment default."""
    if not re.fullmatch(r"[a-z][a-z0-9._-]{0,127}", namespace):
        raise ValueError("invalid test namespace")
    with ExitStack() as stack:
        if admin is None:
            admin = stack.enter_context(_postgres())
        parsed = urlparse(admin)
        if (parsed.hostname != "127.0.0.1" or parsed.path != "/cloud"
                or parsed.scheme != "postgresql" or parsed.username != "postgres"
                or not parsed.port or not parsed.password or parsed.query or parsed.fragment):
            raise ValueError("expected a disposable loopback Core test fixture")
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        database = "runtime_fixture_" + secrets.token_hex(8)
        dsn = root / "admin.dsn"
        dsn.write_text(parsed._replace(path="/" + database).geturl())
        dsn.chmod(0o600)
        config = root / "settings.json"
        config.write_text(json.dumps({"plugin_database": {
            "admin_dsn_file": "admin.dsn",
            "credentials_directory": "credentials",
            "installations": {namespace: {"jobs": True}},
        }}))
        config.chmod(0o600)
        cmd = [str(Path(server).resolve()), "--config", str(config), "plugin-database", "sync"]
        env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
        output = _run(*cmd, cwd=ROOT, timeout=60, env=env, stderr=subprocess.PIPE)
        [item] = json.loads(output)
        path = Path(item["runtime_dsn_file"])
        if (item["installation"] != namespace or not item["jobs_ready"]
                or not path.is_relative_to(root) or not path.is_file() or path.stat().st_mode & 0o077):
            raise RuntimeError("provisioner did not return a private runtime mount")
        yield path


if __name__ == "__main__":
    with _postgres() as disposable:
        subprocess.run(
            ["cargo", "test", "--locked", "--offline", "-p", "spitzli-postgres",
             "--lib", "plugin_runtime::tests::", "--", "--include-ignored"],
            cwd=ROOT, check=True, env={**os.environ,
                "SPITZLI_RUNTIME_DISPOSABLE": disposable.removesuffix("/cloud") + "/private_runtime_test"})
