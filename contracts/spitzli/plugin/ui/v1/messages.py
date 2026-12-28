"""Compile one plugin's static gettext labels into release translations JSON."""
import argparse
import gettext
import json
from pathlib import Path
import subprocess
import tempfile

def compile_po(source: Path, keys: list[str]) -> dict[str,str]:
    with tempfile.TemporaryDirectory() as work:
        binary = Path(work) / "messages.mo"
        subprocess.run(["msgfmt", "--check", "-o", binary, source], check=True)
        with binary.open("rb") as stream:
            catalog = gettext.GNUTranslations(stream)
        return {key: catalog.gettext(key) for key in keys if catalog.gettext(key) != key}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("messages", type=Path, help="JSON array of public English labels")
    parser.add_argument("de", type=Path, help="German PO file for this release")
    args = parser.parse_args()
    keys = json.loads(args.messages.read_text(encoding="utf-8"))
    if not isinstance(keys, list) or not all(isinstance(s, str) and 0 < len(s) <= 4096 for s in keys):
        parser.error("Expected an array of non-empty public labels")
    translations = compile_po(args.de,keys)
    if any(len(s) > 4096 for s in translations.values()):
        parser.error("Translation too long")
    print(json.dumps({"de":translations},ensure_ascii=False,sort_keys=True,indent=2))
