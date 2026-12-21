#!/usr/bin/env python3
"""Check the official Lombardy fishing PDFs for updates.

Downloads the two ZIP archives published by Regione Lombardia, hashes every PDF
inside them and compares the result with ``sources.lock.json``.

    python3 tools/sync_sources.py            # report changes (exit 2 if any)
    python3 tools/sync_sources.py --apply    # also update the lock file and
                                             # copy the PDFs into site/pdf/
    python3 tools/sync_sources.py --report changes.md   # write a Markdown report

Only the standard library is used, so it runs as-is in GitHub Actions.
After ``--apply`` the basin JSON files must still be reviewed by hand: the
script only tells you *which* handbooks changed.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import urllib.request
import zipfile
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCK = ROOT / "sources.lock.json"
REGION = "lombardia"
REGION_JSON = ROOT / "site" / "data" / REGION / "region.json"
PDF_DIR = ROOT / "site" / "pdf" / REGION
BASINS = ROOT / "site" / "data" / REGION / "bacini"
MAP_PDF = "Bacini pesca (cartina).pdf"


def used_pdfs() -> set[str]:
    """PDFs the site links to: one per basin, plus the regional map."""
    return {json.loads(p.read_text())["pdf"] for p in BASINS.glob("*.json")} | {MAP_PDF}


def zip_name(info: zipfile.ZipInfo) -> str:
    """File name inside a ZIP, fixing the cp437/utf-8 mix-up of old archivers."""
    name = info.filename
    if not info.flag_bits & 0x800:
        try:
            name = name.encode("cp437").decode("utf-8")
        except UnicodeError:
            pass
    return name.rsplit("/", 1)[-1]


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "pesca-lombardia-sync/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def scan(sources: list[dict]) -> tuple[dict, dict]:
    """Return ({pdf name: sha256}, {pdf name: bytes}) for every PDF in the archives."""
    hashes, blobs = {}, {}
    for src in sources:
        print(f"↓ {src['title']}", file=sys.stderr)
        with zipfile.ZipFile(io.BytesIO(fetch(src["url"]))) as zf:
            for info in zf.infolist():
                name = zip_name(info)
                if info.is_dir() or not name.lower().endswith(".pdf"):
                    continue
                data = zf.read(info)
                hashes[name] = hashlib.sha256(data).hexdigest()
                blobs[name] = data
    return hashes, blobs


def diff(old: dict, new: dict) -> dict:
    return {
        "added": sorted(set(new) - set(old)),
        "removed": sorted(set(old) - set(new)),
        "changed": sorted(n for n in set(old) & set(new) if old[n] != new[n]),
    }


def report(d: dict) -> str:
    lines = ["Sono cambiati i PDF ufficiali pubblicati da Regione Lombardia.", ""]
    for key, title in (("added", "Nuovi"), ("changed", "Modificati"), ("removed", "Rimossi")):
        if d[key]:
            lines.append(f"### {title}")
            lines += [f"- `{n}`" for n in d[key]]
            lines.append("")
    lines += [
        "Cosa fare:",
        "1. `python3 tools/sync_sources.py --apply` (aggiorna `sources.lock.json` e `site/pdf/`)",
        "2. rileggere i prontuari cambiati e aggiornare `site/data/lombardia/bacini/<n>.json` "
        "(campi `pdf`, `updated` e le regole)",
        "3. `node tools/validate.mjs`",
    ]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="update the lock file and site/pdf")
    ap.add_argument("--report", type=Path, help="write a Markdown report of the changes here")
    args = ap.parse_args()

    region = json.loads(REGION_JSON.read_text())
    old = json.loads(LOCK.read_text())["files"] if LOCK.exists() else {}
    new, blobs = scan(region["sources"])
    d = diff(old, new)
    changed = any(d.values())

    for key, mark in (("added", "+"), ("changed", "~"), ("removed", "-")):
        for n in d[key]:
            print(f"{mark} {n}")
    if not changed:
        print("Nessuna modifica.")
    if args.report and changed:
        args.report.write_text(report(d))

    if args.apply:
        LOCK.write_text(json.dumps({"checked": date.today().isoformat(), "files": dict(sorted(new.items()))},
                                   ensure_ascii=False, indent=2) + "\n")
        PDF_DIR.mkdir(parents=True, exist_ok=True)
        used = used_pdfs()
        for name in used & set(blobs):
            (PDF_DIR / name).write_bytes(blobs[name])
        for name in used - set(blobs):
            print(f"! {name} non è più negli archivi: aggiorna il campo \"pdf\" del bacino", file=sys.stderr)
        for name in sorted(n for n in d["added"] if n not in used and n.lower().startswith("prontuario")):
            print(f"? nuovo prontuario non collegato a nessun bacino: {name}", file=sys.stderr)
        print(f"Aggiornati {LOCK.name} e {PDF_DIR.relative_to(ROOT)}/", file=sys.stderr)
        return 0
    return 2 if changed else 0


if __name__ == "__main__":
    sys.exit(main())
