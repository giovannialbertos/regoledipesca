"""Build the fishing-basin polygons (GeoJSON) from the regional map PDF.

Regione Lombardia does not publish the 14 "bacini di pesca" as GIS data: the
only source is an ArcMap export ("Bacini pesca (cartina).pdf") where basins are
colour fills baked into a raster, while province borders are vector paths.

Pipeline:
  1. render the PDF page (1 px = 1 pt);
  2. georeference: fit the red province paths of the PDF to the official
     province boundaries (affine x/y scale + offset, refined by ICP);
  3. segment basins with a seeded watershed on a chroma-gradient image, seeds
     coming from colour classification plus a few manual corrections;
  4. polygonize, force basin 13 = Provincia di Sondrio (exact), clip to the
     official regional boundary, fill gaps, simplify, write WGS84 GeoJSON.

Inner boundaries are approximate (~150-300 m); the outer boundary is exact.

Usage:  uv run python tools/build_basins.py [--debug DIR]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path

import numpy as np
import pymupdf
import rasterio.features
import shapely
from affine import Affine
from pyproj import Transformer
from scipy import ndimage as ndi
from shapely.geometry import mapping, shape
from shapely.ops import polylabel, unary_union
from skimage.filters import sobel
from skimage.segmentation import watershed

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / "site/pdf/lombardia/Bacini pesca (cartina).pdf"  # kept up to date by sync_sources.py
CACHE = ROOT / "tools/cache"
OUT = ROOT / "site/data/lombardia/bacini.geojson"
PROVINCE_URL = (
    "https://www.cartografia.servizirl.it/arcgis/rest/services/opendata/bacini/"
    "MapServer/0/query?where=1%3D1&outFields=NOME_PRO,SIG_PRO&outSR=32632&f=geojson"
)
LEGEND = pymupdf.Rect(1690, 400, 2384, 1310)  # legend box (PDF points), excluded

NAMES = {
    1: "Oltrepò Pavese",
    2: "Asta del fiume Po",
    3: "Ticino, Terdoppio, Sesia, Agogna",
    4: "Lambro - Olona",
    5: "Verbano, Ceresio e Lario",
    6: "Adda sublacuale",
    7: "Valle Brembana",
    8: "Valle Seriana",
    9: "Oglio",
    10: "Valle Camonica",
    11: "Valle Trompia, Valle Sabbia e Benaco",
    12: "Mincio",
    13: "Provincia di Sondrio",
    14: "Sebino",
}

# Manual seed corrections, in PDF points (x, y). Checked visually against the PDF.
EXTRA_SEEDS = {
    5: [(250, 620), (300, 700), (200, 700), (330, 760), (165, 720)],  # Varese / Verbano
    11: [(1350, 960), (1330, 1010)],  # Lago di Garda (Benaco)
    14: [(1000, 860)],  # Lago d'Iseo
}
# Marker boxes to drop (basin, x0, y0, x1, y1): colour look-alikes far from home.
DROP_MARKERS = [(3, 0, 0, 420, 815)]


def log(*a):
    print(*a, file=sys.stderr)


def load_provinces():
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / "province_32632.geojson"
    if not f.exists():
        log("downloading provinces...")
        urllib.request.urlretrieve(PROVINCE_URL, f)
    feats = json.loads(f.read_text())["features"]
    return {ft["properties"]["SIG_PRO"]: shapely.make_valid(shape(ft["geometry"]).simplify(5)) for ft in feats}


def red_path_points(page):
    pts = []
    for d in page.get_drawings():
        c = d.get("color")
        if not c or tuple(round(x, 2) for x in c) != (1.0, 0.0, 0.0):
            continue
        if d["rect"].intersects(LEGEND):
            continue
        for it in d["items"]:
            for p in it[1:]:
                if isinstance(p, pymupdf.Point):
                    pts.append((p.x, p.y))
    return np.unique(np.round(np.array(pts), 2), axis=0)


def fit_affine(pts, boundary):
    """Fit X = a*x + c, Y = e*y + f (e < 0) mapping PDF points onto boundary lines."""
    minx, miny, maxx, maxy = boundary.bounds
    px0, py0 = pts.min(0)
    px1, py1 = pts.max(0)
    a = (maxx - minx) / (px1 - px0)
    e = -(maxy - miny) / (py1 - py0)
    c = minx - a * px0
    f = maxy - e * py0
    rng = np.random.default_rng(0)
    sample = pts[rng.choice(len(pts), min(20000, len(pts)), replace=False)]
    for it in range(40):
        X = a * sample[:, 0] + c
        Y = e * sample[:, 1] + f
        geo = shapely.points(X, Y)
        near = shapely.get_coordinates(shapely.shortest_line(geo, boundary))[1::2]
        dist = np.hypot(near[:, 0] - X, near[:, 1] - Y)
        ok = dist < np.percentile(dist, 80)
        A = np.c_[sample[ok, 0], np.ones(ok.sum())]
        a, c = np.linalg.lstsq(A, near[ok, 0], rcond=None)[0]
        A = np.c_[sample[ok, 1], np.ones(ok.sum())]
        e, f = np.linalg.lstsq(A, near[ok, 1], rcond=None)[0]
        if it % 5 == 4: log(f"  icp {it}: median residual {np.median(dist):.0f} m, p90 {np.percentile(dist, 90):.0f} m")
    return Affine(a, 0, c, 0, e, f)


def basin_seeds(page):
    seeds = {}
    for b in page.get_text("blocks"):
        t = b[4].replace("\n", " ").strip()
        m = re.match(r"^(1[0-4O]|[1-9])\s+[A-Z]", t)
        if m and not pymupdf.Rect(b[:4]).intersects(LEGEND):
            seeds[int(m.group(1).replace("O", "0"))] = ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, b[2] - b[0])
    assert sorted(seeds) == list(range(1, 15)), seeds
    return seeds


def segment(img, seeds, mask, sondrio):
    sm = ndi.uniform_filter(img, size=(5, 5, 1))
    s = sm.sum(-1, keepdims=True) + 1e-6
    F = np.concatenate([(sm / s)[..., :2] * 10, (s / 765) * 1.5], -1)

    ids = list(range(1, 15))
    cents = []
    for n in ids:
        cx, cy, w = seeds[n]
        ys = np.r_[int(cy) - 35:int(cy) - 10, int(cy) + 10:int(cy) + 35]
        cents.append(np.median(F[ys][:, int(cx - w / 2):int(cx + w / 2)].reshape(-1, 3), 0))
    D = np.linalg.norm(F[..., None, :] - np.array(cents)[None, None], axis=-1)
    lab = np.array(ids)[D.argmin(-1)]
    order = np.sort(D, -1)
    confident = (order[..., 0] < 0.6) & (order[..., 1] - order[..., 0] > 0.08) & mask
    lab[~confident] = 0

    markers = np.zeros(img.shape[:2], np.int32)
    for n in ids:
        m = lab == n
        # thin Po strip: light cleanup only; everything else: strong erosion
        m = ndi.binary_opening(m, iterations=1) if n == 2 else ndi.binary_erosion(ndi.binary_opening(m, iterations=2), iterations=4)
        cc, k = ndi.label(m)
        if k:
            sizes = ndi.sum(m, cc, range(1, k + 1))
            keep = [i + 1 for i, sz in enumerate(sizes) if sz > (150 if n == 2 else 800)]
            markers[np.isin(cc, keep)] = n
        cx, cy, w = seeds[n]
        for dy in ((-30, -12), (12, 30)):
            markers[int(cy) + dy[0]:int(cy) + dy[1], int(cx - w / 3):int(cx + w / 3)] = n
    for n, x0, y0, x1, y1 in DROP_MARKERS:
        sub = markers[y0:y1, x0:x1]
        sub[sub == n] = 0
    for n, pts in EXTRA_SEEDS.items():
        for x, y in pts:
            markers[y - 6:y + 6, x - 6:x + 6] = n
    markers[sondrio] = 13
    markers[(markers == 13) & ~sondrio] = 0
    markers[~mask] = 0

    med = ndi.median_filter(img, size=(7, 7, 1))
    s = med.sum(-1) + 1e-6
    ch = med / s[..., None]
    grad = sum(sobel(ndi.gaussian_filter(ch[..., i], 1.5)) for i in range(3)) * 10
    grad = grad + sobel(ndi.gaussian_filter(s / 765, 1.5)) * 0.5
    ws = watershed(grad, markers, mask=mask)
    ws[po_strip(img) & mask] = 2
    for n in range(1, 15):  # drop specks: they get absorbed by their neighbours below
        cc, k = ndi.label(ws == n)
        sizes = ndi.sum(ws == n, cc, range(1, k + 1))
        ws[np.isin(cc, [i + 1 for i, v in enumerate(sizes) if v < 80])] = 0
    # extend labels to the whole grid (nearest), so clipping to the exact border leaves no gaps
    idx = ndi.distance_transform_edt(ws == 0, return_distances=False, return_indices=True)
    return ws[tuple(idx)].astype(np.int32)


def po_strip(img):
    """Basin 2 is a thin strip along the Po (between the main levees): too thin for
    the watershed, so detect its pink fill directly at full resolution."""
    sm = ndi.median_filter(img, size=(3, 3, 1))
    s = sm.sum(-1) + 1e-6
    r, g, b = (sm[..., i] / s for i in range(3))
    pink = (b - g > 0.025) & (r - g > 0.02) & (s / 765 > 0.6)
    pink[:1150] = False  # Po plain only (keeps Sebino's lilac out)
    pink = ndi.binary_closing(ndi.binary_opening(pink, iterations=2), iterations=2)
    cc, k = ndi.label(pink)
    sizes = ndi.sum(pink, cc, range(1, k + 1))
    return np.isin(cc, [i + 1 for i, v in enumerate(sizes) if v > 300])


def fill_gaps(basins, region):
    gaps = region.difference(unary_union(list(basins.values())))
    pieces = [g for g in getattr(gaps, "geoms", [gaps]) if g.area > 0]
    for g in pieces:
        best = max(basins, key=lambda n: basins[n].intersection(g.buffer(5)).area)
        basins[best] = basins[best].union(g)
    return basins


def drop_specks(basins, min_area=1e6):
    """Fill holes < 1 km² (raster noise, e.g. map labels) and drop the matching specks of other basins."""
    def parts(g):
        return [p for p in getattr(g, "geoms", [g]) if p.geom_type == "Polygon"]
    filled = {n: unary_union([shapely.Polygon(p.exterior, [r for r in p.interiors if shapely.Polygon(r).area >= min_area])
                              for p in parts(g)]) for n, g in basins.items()}
    out = {}
    for n, g in filled.items():
        keep = [p for p in parts(g) if p.area >= min_area or not any(
            m != n and o.contains(p.representative_point()) for m, o in filled.items())]
        out[n] = unary_union(keep)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--debug", type=Path, help="write debug PNGs here")
    args = ap.parse_args()

    doc = pymupdf.open(PDF)
    page = doc[0]
    pm = page.get_pixmap(matrix=pymupdf.Matrix(1, 1), alpha=False)
    img = np.frombuffer(pm.samples, np.uint8).reshape(pm.height, pm.width, 3).astype(float)

    prov = load_provinces()
    region = unary_union(list(prov.values()))
    lines = unary_union([p.boundary for p in prov.values()])
    log("georeferencing...")
    T = fit_affine(red_path_points(page), lines.simplify(30))

    shp = img.shape[:2]
    mask = rasterio.features.rasterize([(region, 1)], out_shape=shp, transform=T).astype(bool)
    sondrio = rasterio.features.rasterize([(prov["SO"], 1)], out_shape=shp, transform=T).astype(bool)

    log("segmenting...")
    lab = segment(img, basin_seeds(page), mask, sondrio)

    log("polygonizing...")
    basins = {n: [] for n in NAMES}
    for geom, val in rasterio.features.shapes(lab, transform=T):
        if int(val) in basins:
            basins[int(val)].append(shape(geom))
    basins = {n: unary_union(g) for n, g in basins.items()}
    so = prov["SO"]
    basins = {n: (so if n == 13 else g.difference(so)).intersection(region) for n, g in basins.items()}
    basins = drop_specks(fill_gaps(basins, region))

    to_wgs = Transformer.from_crs(32632, 4326, always_xy=True)
    feats = []
    for n, g in basins.items():
        g = shapely.make_valid(g.simplify(40))
        g = shapely.transform(g, lambda xy: np.c_[to_wgs.transform(xy[:, 0], xy[:, 1])])
        g = shapely.set_precision(g, 1e-5)
        polys = [p for p in getattr(g, "geoms", [g]) if p.geom_type == "Polygon"]
        g = shapely.MultiPolygon(polys) if len(polys) > 1 else polys[0]
        biggest = max(polys, key=lambda p: p.area)
        lab_pt = polylabel(biggest, tolerance=0.001)
        props = {"id": n, "nome": NAMES[n], "label": [round(lab_pt.y, 5), round(lab_pt.x, 5)]}
        feats.append({"type": "Feature", "properties": props, "geometry": mapping(g)})
        log(f"  bacino {n:2d}: {basins[n].area / 1e6:7.0f} km2  {len(polys)} parts")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")))
    log(f"wrote {OUT} ({OUT.stat().st_size // 1024} KiB)")

    if args.debug:
        args.debug.mkdir(parents=True, exist_ok=True)
        rng = np.random.default_rng(3)
        pal = np.r_[[[255, 255, 255]], rng.integers(40, 255, (14, 3))]
        vis = (img * 0.4 + pal[lab] * 0.6) * mask[..., None] + img * ~mask[..., None]
        vis = np.ascontiguousarray(vis[:, :1850].astype(np.uint8))
        pix = pymupdf.Pixmap(pymupdf.csRGB, vis.shape[1], vis.shape[0], vis.tobytes(), False)
        dbg = pymupdf.open()
        pg = dbg.new_page(width=pix.width, height=pix.height)
        pg.insert_image(pg.rect, pixmap=pix)
        lab[~mask] = 0
        for n in NAMES:
            cc, k = ndi.label(lab == n)
            for i in range(1, k + 1):
                sz = (cc == i).sum()
                if sz > 100:
                    y, x = ndi.center_of_mass(cc == i)
                    pg.insert_text((x - 8, y + 6), str(n), fontsize=24 if sz > 5000 else 12)
        pg.get_pixmap().save(args.debug / "basins.png")


if __name__ == "__main__":
    main()
