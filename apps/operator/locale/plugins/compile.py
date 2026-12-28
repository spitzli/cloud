"""Generate the private operator gettext domain. External plugins ship their own catalogs."""
from pathlib import Path
import gettext
import json
import subprocess
import tempfile

root = Path(__file__).resolve().parent

def run(*args):
    subprocess.run(args, cwd=root, check=True)

with tempfile.TemporaryDirectory() as work:
    mo = Path(work) / "plugins.mo"
    run("xgettext", "--language=TypeScript", "--from-code=UTF-8", "--keyword=",
        "--keyword=gettext", "--no-wrap", "--omit-header", "-o", "plugins.pot",
        "../../plugin-control.ts", "../../plugin-fields.ts")
    pot = root / "plugins.pot"
    pot.write_text('msgid ""\nmsgstr ""\n"Content-Type: text/plain; charset=UTF-8\\n"\n\n' + pot.read_text())
    run("msgmerge", "--quiet", "--no-fuzzy-matching", "--no-wrap", "--update",
        "--backup=none", "de.po", "plugins.pot")
    run("msgfmt", "--check", "-o", mo, "de.po")
    run("msgcmp", "de.po", "plugins.pot")
    with mo.open("rb") as stream:
        translations = gettext.GNUTranslations(stream)
    keys = [json.loads(line[6:]) for line in pot.read_text().splitlines()
            if line.startswith("msgid ") and line != 'msgid ""']
    catalog = {key: translations.gettext(key) for key in keys}
    (root / "de.ts").write_text("// Generated from de.po by compile.py.\nexport const de = "
        + json.dumps(catalog, ensure_ascii=False, indent=2) + " as const;\n")
