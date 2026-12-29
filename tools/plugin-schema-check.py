"""Generate one SQL acceptance script per disposable database from sibling checkouts.

Run each emitted file on a different empty PG19 database with psql -X -v
ON_ERROR_STOP=1. Never point these fixture scripts at existing installations.
"""
import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OWNED = ("archives", "hosting", "mail", "object-storage", "postgres", "docker")


def check_error(statement, state="raise_exception"):
    return f"""
DO $test$ BEGIN
  BEGIN
    {statement};
  EXCEPTION WHEN {state} THEN RETURN;
  END;
  RAISE EXCEPTION 'expected {state}';
END $test$;
"""


def owned_script(repo, name, adapter):
    assert (repo / "src/owned.sql").read_text() == adapter, f"storage guard drift in {name}"
    files = sorted((repo / "migrations").glob("*.sql"))
    if name == "mail":
        files.append(repo / "src/recovery.sql")
    assert files
    scripts = ",".join("$ddl$" + f.read_text() + "$ddl$" for f in files)
    call = f"pg_temp.migrate_owned('{name}','installation-a',ARRAY[{scripts}])"
    script = adapter + "\nBEGIN; CREATE TABLE unrelated_data(id integer);\n"
    script += check_error("PERFORM " + call)
    script += "ROLLBACK;\nSELECT " + call + ";\nSELECT " + call + ";\n"
    for altered in [
        call.replace("'installation-a'", "'installation-b'"),
        call.replace(f"'{name}'", "'different-plugin'"),
        call.replace("$ddl$", "$ddl$-- changed\n", 1),
    ]:
        script += check_error("PERFORM " + altered)
    script += """
BEGIN;
INSERT INTO schema_migrations(version,checksum) VALUES (99,sha256('future'::bytea));
""" + check_error("PERFORM " + call) + "ROLLBACK;\n"
    script += """
DO $test$ BEGIN
    ASSERT (SELECT count(*) FROM schema_migrations) = %d;
    ASSERT NOT EXISTS (SELECT FROM schema_migrations WHERE octet_length(checksum)<>32);
END $test$;
""" % len(files)
    if name == "mail":
        script += """
INSERT INTO domains(id,project_id,domain,token) VALUES
 ('00000000-0000-0000-0000-000000000001','a','example.test','test');
""" + check_error("""INSERT INTO mailboxes(id,project_id,domain_id,local_part,display_name,password_sealed,quota_mb,state)
VALUES (gen_random_uuid(),'b','00000000-0000-0000-0000-000000000001','a','test','test',1,'creating')""",
                      "foreign_key_violation")
        script += """
INSERT INTO project_customers VALUES ('a','customer-one');
INSERT INTO customer_engines(customer_id,id,admin_sealed,state)
VALUES ('customer-two',gen_random_uuid(),'data','ready');
""" + check_error("""INSERT INTO mailboxes(id,project_id,domain_id,customer_id,local_part,display_name,password_sealed,quota_mb,state)
VALUES (gen_random_uuid(),'a','00000000-0000-0000-0000-000000000001','customer-two','a','test','test',1,'creating')""",
                      "foreign_key_violation")
    return script


def scripts(plugins):
    adapter = (plugins / "hosting/src/owned.sql").read_text()
    for name in OWNED:
        repo = plugins / name
        if name == "docker":
            repo /= "provider"
        yield name, owned_script(repo, name, adapter)
    for name in ("billing", "stripe"):
        files = sorted((plugins / name / "sql").glob("*.sql"))
        assert files
        sql = "\n".join(f.read_text() for f in files)
        if name == "billing":
            sql += "INSERT INTO billing.state(installation) VALUES ('sandbox');\n"
            sql += check_error("""INSERT INTO billing.operations(installation,operation_id,actor,request_id,action,input,revision)
VALUES ('sandbox','op','actor','request','test','{}',1)""", "check_violation")
        else:
            sql += check_error("""INSERT INTO stripe_inbox.attempts(account,operation,attempt_key,request)
VALUES ('acct_demo','checkout','id','[]')""", "check_violation")
        yield name, sql
    migrations = plugins / "managed-cms/apps/cms-instance/src/migrations"
    names = re.findall(r'name: "([^"]+)"', (migrations / "index.ts").read_text())
    assert names == sorted(p.stem for p in migrations.glob("[0-9]*.ts"))
    sql = "CREATE SCHEMA app;\n"
    for name in names:
        up = (migrations / (name + ".ts")).read_text().split("export async function down")[0]
        statements = re.findall(r"db.execute\(sql`([^`]+)`\)", up)
        assert len(statements) == 1 and "${" not in statements[0]
        sql += statements[0] + "\n"
    sql += check_error("TRUNCATE app.cms_media_storage")
    yield "cms", sql
    yield "runtime", "\n".join((ROOT / f).read_text() for f in (
        "crates/provider/src/jobs/schema.sql", "providers/postgres/src/plugin_runtime/schema.sql"))
    for name, file in [
        ("fixture", ROOT / "providers/fixture/src/lib.rs"),
        ("sdk_fixture", plugins / "sdk/crates/provider/src/fixture.rs"),
    ]:
        ddl = re.search(r'"(SELECT pg_advisory_xact_lock[^"]+fixture_allocations[^"]+)"', file.read_text())
        assert ddl
        yield name, "BEGIN;\n" + ddl[1] + ";\nCOMMIT;\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--plugins", type=Path, default=ROOT.parent / "cloud-plugins")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    for name, sql in scripts(args.plugins):
        (args.output / (name + ".sql")).write_text(sql)
