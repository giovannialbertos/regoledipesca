#!/usr/bin/env python3
"""Build site/data/lombardia/acque.geojson: rivers, canals, streams and lakes.

Water bodies come from OpenStreetMap (Overpass API, cached in tools/cache/).
Each one is split by fishing basin and gets the name "keys" the web app uses
to find the rules that mention it in that basin's JSON.

Kept: every named river, lakes > 0.5 km², canals > 15 km, streams > 8 km,
plus any smaller water body whose name appears in its basin's rules.

    uv run tools/build_waters.py            # uses the cache if present
    uv run tools/build_waters.py --refresh  # download OSM data again
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
import warnings
from collections import Counter, defaultdict
from pathlib import Path

from pyproj import Transformer
from shapely import STRtree
from shapely.geometry import LineString, MultiLineString, Polygon, mapping, shape
from shapely.ops import linemerge, polygonize, substring, transform, unary_union

warnings.filterwarnings("ignore", category=DeprecationWarning)

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "site/data/lombardia"
CACHE = ROOT / "tools/cache/osm_waters.json"
OUT = DATA / "acque.geojson"
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
QUERY = """[out:json][timeout:600];
area["ISO3166-2"="IT-25"]["admin_level"="4"]->.a;
(
  way["waterway"~"^(river|canal|stream|ditch|drain)$"]["name"](area.a);
  way["natural"="water"]["name"](area.a);
);
out tags geom qt;
relation["natural"="water"]["name"](area.a);
out geom qt;"""

KIND = {"river": "river", "canal": "canal", "stream": "stream", "ditch": "ditch", "drain": "ditch"}
RANK = {"river": 0, "lake": 1, "canal": 2, "stream": 3, "ditch": 4}
# words that describe the type of water body, stripped to get the distinctive name
PREFIX = {"fiume", "torrente", "rio", "roggia", "canale", "cavo", "colatore", "scolo", "fosso", "fossa",
          "vaso", "seriola", "lago", "laghetto", "laghi", "bacino", "diramatore", "scaricatore", "canaletta",
          "cavetto", "fontanile", "risorgiva", "lanca", "morta", "riale", "rogge", "naviglio"}
CONNECT = {"di", "del", "della", "dei", "delle", "d", "dello", "degli", "dell"}
# too generic to be matched on their own
STOP = {"grande", "piccolo", "piccola", "nuovo", "nuova", "vecchio", "vecchia", "morto", "morta", "bianco",
        "bianca", "nero", "nera", "rosso", "rossa", "valle", "val", "maggiore", "inferiore", "superiore", "mezzo",
        "alto", "alta", "basso", "bassa", "secco", "pavese", "lungo", "lunga", "sotto", "sopra", "san", "santa",
        "nord", "sud", "est", "ovest", "comunale", "consortile", "principale", "secondario", "molino", "mulino",
        "fontana", "fontane", "acqua", "acque", "chiara", "fredda", "verde", "lago", "porto", "ponte", "prato",
        "bosco", "campo", "monte", "piano", "villa", "corte", "casa", "chiesa", "lago grande", "navigabile",
        "reale", "milano", "strada", "costa", "levata", "foce", "confine", "emissario", "immissario",
        "bergamasco", "gera", "fino", "centrale", "campi", "sola", "fornaci", "essere", "scolmatore",
        "cava", "cave", "vecchia", "lombardo", "bresciano", "mantovano", "cremonese"}
# water=* values of natural=water areas that are not lakes (rivers and canals come as lines)
NOT_LAKE = {"river", "canal", "stream", "ditch", "drain", "wastewater", "harbour", "lock", "moat",
            "reflecting_pool", "basin", "fountain", "stream_pool"}
KEEP_AREA = {"darsena"}  # exceptions to NOT_LAKE (normalized names)
# names too generic to identify a water body
GENERIC = {"stagno", "fontanile", "centrale", "lago", "laghetto", "laghetti", "cava", "lago di cava",
           "laghetto di cava", "lago della cava", "laghi di cava", "vasca", "peschiera", "bacino", "invaso",
           "pozza", "palude", "acqua", "fontana", "canale", "roggia", "fosso", "cavo", "rio", "torrente", "essere",
           "reale", "d adda"}
# a lake whose name contains none of these words is matched only after a lake word (see mentions)
LAKE_NAME = {"lago", "laghetto", "laghi", "lanca", "lanche", "morta", "morte", "stagno", "invaso", "darsena",
             "idroscalo", "palude", "torbiere", "torbiera", "lame", "cava", "cave", "bodri", "mortizza"}
# well-known alternative names used in the handbooks
ALIASES = {
    "lago maggiore": ["verbano", "lago maggiore"], "lago di como": ["lario", "lago di como"],
    "lago di lugano": ["ceresio", "lago di lugano"], "lago di garda": ["benaco", "lago di garda", "garda"],
    "lago d iseo": ["sebino", "lago d iseo", "lago di iseo"], "naviglio martesana": ["martesana"],
    "naviglio della martesana": ["martesana"], "naviglio grande": ["naviglio grande"],
}
# basin forced for some water bodies (normalized name -> basin)
FORCE = {"po": 2, "fiume po": 2, "lago di mezzola": 5}
MAJOR = {"lake": 0.5e6, "canal": 15_000, "stream": 8_000}  # m² / m


def merge(g):
    """linemerge that also accepts a single LineString."""
    if isinstance(g, LineString):
        return g
    if isinstance(g, MultiLineString):
        return linemerge(g)
    lines = [x for x in getattr(g, "geoms", []) if isinstance(x, (LineString, MultiLineString))]
    return linemerge(unary_union(lines)) if lines else g


def norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def line_base(name: str) -> str:
    """Grouping key for rivers and canals: "Fiume Lambro", "Lambro" and "Torrente di Livo"/"Livo" match."""
    toks = norm(name).split()
    if len(toks) > 1 and toks[0] in ("fiume", "torrente", "t"):
        toks = toks[1:]
        while len(toks) > 1 and toks[0] in CONNECT:
            toks = toks[1:]
    return " ".join(toks)


def keys_for(name: str, kind: str) -> tuple[list[str], list[str]]:
    """(keys, ctx_keys): phrases that identify the water body in the rules text.
    ctx_keys only count when a type word (lago/laghi for lakes, roggia/torrente/cavo… for the
    others) comes shortly before: "Sola" alone is not Cavo Sola, "una sola canna" is not a canal."""
    full = norm(name)
    toks = full.split()
    i = 0
    while i < len(toks) and (toks[i] in PREFIX or toks[i] in CONNECT):
        i += 1
    rest = " ".join(toks[i:])
    keys, ctx_keys = {full}, set()
    if kind == "lake" and not LAKE_NAME & set(toks) and full not in ALIASES:
        keys, ctx_keys = set(), {full}
    keys.update(ALIASES.get(full, []))
    if rest and rest != full and rest not in STOP and (len(rest) >= 4 or rest == "po"):
        (keys if kind == "river" else ctx_keys).add(rest)
    if toks and toks[0] == "torrente" and rest:
        keys.add("t " + rest)
    return sorted(keys), sorted(ctx_keys - keys)


# "bacino" is left out: in the handbooks it usually means the fishing basin
LAKE_WORDS = {"lago", "laghi", "laghetto", "laghetti", "invaso", "invasi", "lame"}
# type words that introduce a canal, stream or ditch name
WATER_WORDS = (PREFIX - {"lago", "laghetto", "laghi", "bacino"}) | {
    "t", "torr", "torrenti", "fiumi", "rii", "canali", "cavi", "colatori", "scoli", "fossi",
    "seriole", "vasi", "fontanili", "rogge", "roggie", "corsi", "affluente", "affluenti", "immissario",
    "immissari", "emissario", "emissari"}
CTX_WINDOW = 5  # tokens


def mentions(line: str, keys: list[str], ctx_keys: list[str], kind: str) -> bool:
    """Same logic as waterMentions() in site/js/waters.js."""
    t = f" {line} "
    if any(f" {k} " in t for k in keys):
        return True
    words = LAKE_WORDS if kind == "lake" else WATER_WORDS
    for k in ctx_keys:
        start = 0
        while (i := t.find(f" {k} ", start)) >= 0:
            if words & set(t[:i].split()[-CTX_WINDOW:]):
                return True
            start = i + 1
    return False


def basin_lines(doc) -> list[str]:
    """Every piece of text in a basin JSON, normalized, one entry per line."""
    out = []

    def walk(x):
        if isinstance(x, str):
            out.extend(norm(l) for l in x.split("\n") if l.strip())
        elif isinstance(x, list):
            for v in x:
                walk(v)
        elif isinstance(x, dict):
            for k, v in x.items():
                if k not in ("pdf", "territory", "authority", "name", "updated", "id"):
                    walk(v)
    walk(doc)
    return out


def fetch(refresh: bool) -> list[dict]:
    if CACHE.exists() and not refresh:
        return json.loads(CACHE.read_text())["elements"]
    print("↓ Overpass (può richiedere qualche minuto)…", file=sys.stderr)
    raw = None
    for attempt in range(3):
        for url in OVERPASS:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                         headers={"User-Agent": "pesca-map-build/1.0"})
            try:
                with urllib.request.urlopen(req, timeout=900) as r:
                    raw = r.read()
                break
            except OSError as e:  # HTTPError, URLError, timeouts
                print(f"  {url}: {e}", file=sys.stderr)
        if raw:
            break
        time.sleep(30)
    if not raw:
        sys.exit("Overpass non raggiungibile")
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_bytes(raw)
    return json.loads(raw)["elements"]


def geoms(elements):
    """Yield (name, kind, shapely geometry in lon/lat) for each OSM element."""
    for e in elements:
        tags = e.get("tags", {})
        name = tags.get("name")
        if not name or norm(name) in GENERIC:
            continue
        if "natural" in tags and "waterway" not in tags and norm(name) not in KEEP_AREA and (
                tags.get("water") in NOT_LAKE or tags.get("leisure") == "marina"):
            continue
        if e["type"] == "way":
            pts = [(p["lon"], p["lat"]) for p in e.get("geometry", [])]
            if len(pts) < 2:
                continue
            if "waterway" in tags:
                if norm(name).split()[0] in ("lago", "laghetto", "laghi"):
                    continue  # flow line drawn through a lake
                yield name, KIND[tags["waterway"]], LineString(pts)
            elif len(pts) >= 4 and pts[0] == pts[-1]:
                yield name, "lake", Polygon(pts)
        elif e["type"] == "relation":
            outer, inner = [], []
            for m in e.get("members", []):
                if m["type"] != "way" or "geometry" not in m:
                    continue
                line = LineString([(p["lon"], p["lat"]) for p in m["geometry"]])
                (inner if m.get("role") == "inner" else outer).append(line)
            polys = list(polygonize(unary_union(outer))) if outer else []
            if not polys:
                continue
            g = unary_union(polys)
            if inner:
                g = g.difference(unary_union(list(polygonize(unary_union(inner)))))
            yield name, "lake", g


def split_line(line, basins, tree, near_tree_idx, forced):
    """Cut a line into runs by basin, smoothing short flips at approximate borders."""
    step = 100.0
    n = max(2, int(line.length // step) + 1)
    dists = [min(line.length, i * step) for i in range(n)]
    labels = []
    for d in dists:
        p = line.interpolate(d)
        hit = [i for i in tree.query(p, predicate="within")]
        if hit:
            labels.append(basins[hit[0]][0])
            continue
        j = tree.nearest(p)
        labels.append(basins[j][0] if basins[j][1].distance(p) < 1500 else -1)
    if forced is not None:
        labels = [forced if l != -1 else -1 for l in labels]
    # majority filter over ~2 km
    w = 10
    smooth = [Counter(labels[max(0, i - w): i + w + 1]).most_common(1)[0][0] for i in range(n)]
    runs, start = [], 0
    for i in range(1, n + 1):
        if i == n or smooth[i] != smooth[start]:
            if smooth[start] != -1:
                a, b = dists[start], dists[i] if i < n else line.length
                if b > a:
                    runs.append((smooth[start], substring(line, a, b)))
            start = i
    return runs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true")
    args = ap.parse_args()

    to_utm = Transformer.from_crs(4326, 32632, always_xy=True).transform
    to_wgs = Transformer.from_crs(32632, 4326, always_xy=True).transform

    geo = json.loads((DATA / "bacini.geojson").read_text())
    basins = [(f["properties"]["id"], transform(to_utm, shape(f["geometry"]))) for f in geo["features"]]
    tree = STRtree([g for _, g in basins])
    lines_by_basin = {}
    for bid, _ in basins:
        p = DATA / "bacini" / f"{bid}.json"
        lines_by_basin[bid] = basin_lines(json.loads(p.read_text())) if p.exists() else []

    # 1. group OSM pieces: lakes by name; rivers, streams and canals by name without "Fiume"/"Torrente"
    groups = defaultdict(list)
    variants = defaultdict(Counter)  # group -> {(name, kind): size}
    for name, kind, g in geoms(fetch(args.refresh)):
        if not g.is_valid:
            g = g.buffer(0)
        g = transform(to_utm, g)
        gk = ("lake", norm(name)) if kind == "lake" else ("line", line_base(name))
        groups[gk].append(g)
        variants[gk][(name, kind)] += g.area if kind == "lake" else g.length
    # display name: the longest variant (keeps "Fiume"/"Torrente"); kind: the most important one
    info = {gk: (max((n for n, _ in v), key=len), min((k for _, k in v), key=RANK.get), {norm(n) for n, _ in v})
            for gk, v in variants.items()}
    print(f"{len(groups)} corpi idrici con nome", file=sys.stderr)

    # 2. split each water body by basin
    pieces = defaultdict(list)  # (group, basin) -> [geometries]
    for gk, gs in groups.items():
        name, kind, _ = info[gk]
        forced = FORCE.get(norm(name)) or FORCE.get(gk[1]) if kind == "river" else None
        if kind == "lake":
            g = unary_union(gs)
            areas = [(bid, g.intersection(bg).area) for bid, bg in basins if g.intersects(bg)]
            if not areas:
                continue
            bid = FORCE.get(norm(name)) or max(areas, key=lambda x: x[1])[0]
            clip = g.intersection(unary_union([bg.buffer(300) for _, bg in basins if g.intersects(bg)]))
            if not clip.is_empty:
                pieces[(gk, bid)].append(clip)
            continue
        merged = merge(unary_union(gs))
        for line in getattr(merged, "geoms", [merged]):
            for bid, part in split_line(line, basins, tree, None, forced):
                pieces[(gk, bid)].append(part)

    # 3. decide what to keep and which keys each feature gets
    feats = []
    for (gk, bid), gs in pieces.items():
        name, kind, fulls = info[gk]
        g = unary_union(gs) if kind == "lake" else merge(unary_union(gs))
        size = g.area if kind == "lake" else g.length
        keys, ctx_keys = keys_for(name, kind)
        if gk[0] == "line":  # every spelling of the name, e.g. "lambro" and "fiume lambro"
            keys = sorted(set(keys) | {k for k in fulls - GENERIC if len(k) >= 4 or " " in k})
        feats.append({"name": name, "kind": kind, "basin": bid, "geom": g, "size": size,
                      "keys": keys, "ctx_keys": [k for k in ctx_keys if k not in keys], "fulls": fulls})

    # a distinctive key belongs to the most important water body of the basin that has it
    owner = {}
    for f in sorted(feats, key=lambda f: (RANK[f["kind"]], -f["size"])):
        full = norm(f["name"])
        for lst in (f["keys"], f["ctx_keys"]):
            for k in lst[:]:
                space = "lake" if f["kind"] == "lake" else "water"
                o = owner.setdefault((f["basin"], k, space), f)
                # a body's own full names are never taken away
                if o is not f and not (k == full or k in f["fulls"] or k in ALIASES.get(full, [])):
                    lst.remove(k)

    out, kept = [], Counter()
    for f in feats:
        lines = lines_by_basin.get(f["basin"], [])
        mentioned = any(mentions(l, f["keys"], f["ctx_keys"], f["kind"]) for l in lines)
        major = f["kind"] == "river" or f["size"] >= MAJOR.get(f["kind"], float("inf"))
        if f["kind"] == "ditch" and not mentioned:
            continue
        if not (mentioned or major):
            continue
        g = f["geom"].simplify(15 if f["kind"] != "lake" else 10)
        if g.is_empty:
            continue
        kept[f["kind"]] += 1
        props = {"name": f["name"], "kind": f["kind"], "basin": f["basin"], "keys": f["keys"]}
        if f["ctx_keys"]:
            props["ctxKeys"] = f["ctx_keys"]
        if not mentioned:
            props["plain"] = True
        out.append({"type": "Feature", "properties": props, "geometry": mapping(transform(to_wgs, g))})

    # stable ids: sort by basin, kind, name
    out.sort(key=lambda f: (f["properties"]["basin"], RANK[f["properties"]["kind"]], f["properties"]["name"]))
    for i, f in enumerate(out, 1):
        f["properties"] = {"id": i, **f["properties"]}

    def rnd(c):
        return [rnd(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], 5), round(c[1], 5)]
    for f in out:
        f["geometry"]["coordinates"] = rnd(f["geometry"]["coordinates"])

    OUT.write_text(json.dumps({"type": "FeatureCollection",
                               "attribution": "© OpenStreetMap contributors (ODbL)",
                               # read by site/js/waters.js, so both sides match names the same way
                               "match": {"lakeWords": sorted(LAKE_WORDS), "waterWords": sorted(WATER_WORDS),
                                         "window": CTX_WINDOW},
                               "features": out}, ensure_ascii=False, separators=(",", ":")))
    print(f"→ {OUT.relative_to(ROOT)}: {len(out)} elementi {dict(kept)}, "
          f"{OUT.stat().st_size / 1e6:.1f} MB; con regole: {sum(1 for f in out if 'plain' not in f['properties'])}",
          file=sys.stderr)


if __name__ == "__main__":
    main()
