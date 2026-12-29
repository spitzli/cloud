"""Run the built CLI against the pinned Stripe plugin and disposable PostgreSQL."""
import json
import os
from pathlib import Path
from urllib.parse import urlparse
from plugin_runtime_fixture import _postgres
import secrets
import subprocess
import sys
import tempfile

CORE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(sys.argv[1]).resolve() / "tests"))
from webhook_inbox import ACCOUNT, ROOT, service


def main():
    with tempfile.TemporaryDirectory() as work, _postgres() as admin:
        # Keep the release pin for the binary. Its legacy Docker fixture pins
        # a different server version, so Core owns the disposable database.
        parsed = urlparse(admin)
        password = secrets.token_hex(24)
        dsn = f"postgresql://webhook:{password}@127.0.0.1:{parsed.port}/postgres"

        def sql(statement):
            subprocess.run(
                ["psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "postgres",
                 "-h", "127.0.0.1", "-p", str(parsed.port), "-d", "postgres"],
                input=statement, text=True, check=True,
                env={**os.environ, "PGPASSWORD": parsed.password},
            )

        directory = Path(work)
        for migration in sorted((ROOT / "sql").glob("*.sql")):
            sql(migration.read_text())
        sql(f"CREATE ROLE webhook LOGIN PASSWORD '{password}';"
            "GRANT USAGE ON SCHEMA stripe_inbox TO webhook;"
            "GRANT SELECT, INSERT ON stripe_inbox.incoming_events TO webhook;"
            "GRANT SELECT, INSERT ON stripe_inbox.configuration, stripe_inbox.products TO webhook;"
            "GRANT SELECT, INSERT, UPDATE ON stripe_inbox.settings, stripe_inbox.attempts,"
            " stripe_inbox.connections TO webhook;")
        token = secrets.token_hex(32)
        for key, value in [("operator", token), ("api_key", "sk_test_fixture")]:
            path = directory / key
            path.write_text(value)
            path.chmod(0o600)
        config = (ROOT / "manifests/stripe/config.example.yml").read_text()
        billing = "billing:" + config.split("billing:", 1)[1].replace(
            "/run/secrets/stripe", work).replace("acct_SANDBOX", ACCOUNT)
        with service(directory, dsn, billing=billing) as origin:
            def cli(*args, failure=None):
                result = subprocess.run(
                    [CORE / "target/debug/spitzli", "--output", "json", "addon", "stripe", *args],
                    cwd=work, capture_output=True, timeout=15, text=True,
                    env={"HOME": work, "PATH": os.environ["PATH"], "SPITZLI_STRIPE_ORIGIN": origin,
                         "SPITZLI_STRIPE_OPERATOR_TOKEN_FILE": str(directory / "operator")})
                assert all(secret not in result.stdout + result.stderr
                           for secret in (token, "sk_test_fixture", "whsec_webhook_fixture"))
                if failure:
                    assert result.returncode and failure in result.stderr, result.stderr
                    return
                assert result.returncode == 0, result.stderr
                return json.loads(result.stdout)

            assert set(cli()["actions"]) == {"status", "settings", "products_create",
                                             "products_list", "configuration_get", "configuration_replace"}
            before = cli("status")["settings"]
            update = directory / "settings.json"
            update.write_text(json.dumps(dict(before, portal_enabled=not before["portal_enabled"])))
            cli("settings", "--input", update, failure="--confirm")
            assert cli("status")["settings"] == before
            assert cli("settings", "--input", update, "--confirm") == {"ok": True}
            after = cli("status")["settings"]
            assert after["portal_enabled"] != before["portal_enabled"]
            assert after["revision"] > before["revision"]
            cli("settings", "--input", update, "--confirm", failure="409")
            assert cli("status")["settings"] == after
            cli("checkout", failure="unavailable")


if __name__ == "__main__":
    main()
