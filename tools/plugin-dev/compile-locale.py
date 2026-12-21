"""Compile the developer panel's gettext catalog into a browser import."""
import gettext
import io
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parent
mo = subprocess.check_output(["msgfmt", "-o", "-", root / "de.po"])
messages = gettext.GNUTranslations(io.BytesIO(mo))
catalog = {key: messages.gettext(key) for key in messages._catalog if key}
(root / "de.json").write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n")
