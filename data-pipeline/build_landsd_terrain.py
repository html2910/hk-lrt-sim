"""Real ground for the game: heights, aerial photograph and tree cover.

Reads the cache written by fetch_landsd_models.py plus the 5 m terrain model of the whole
territory (Whole_HK_DTM_5m.asc, Lands Department, https://data.gov.hk).

    python build_landsd_terrain.py CACHE_DIR DTM.asc

Writes public/data/terrain_heightmap.bin + terrain_meta.json, public/data/ground/*.webp + index.json,
and public/data/ground/trees.bin.
"""
from __future__ import annotations

import concurrent.futures as cf
import glob
import json
import os
import sys

import numpy as np
from PIL import Image
from scipy.interpolate import LinearNDInterpolator
from scipy.ndimage import gaussian_filter, map_coordinates, uniform_filter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "data")
COLS, ROWS = 1200, 1500
CM = 100.0
OFFSET_M = 20.0
PHOTO = (2048, 1638)
TREE_CELL = 4.0


def inverse_fit(fit: np.ndarray) -> np.ndarray:
    """Second-order polynomial from game metres back to the Hong Kong grid."""
    e, n = np.meshgrid(np.linspace(812000, 823500, 40), np.linspace(824000, 838000, 40))
    x, z = game(fit, e.ravel(), n.ravel())
    u, v = x / 1e4, z / 1e4
    a = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], -1)
    b = np.stack([e.ravel() - 816000, n.ravel() - 830000], -1)
    inv = np.linalg.lstsq(a, b, rcond=None)[0]
    print("inverse fit error %.4f m" % np.abs(a @ inv - b).max())
    return inv


def game(fit, e, n):
    u, v = (e - 816000) / 1e4, (n - 830000) / 1e4
    p = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], -1) @ fit
    return p[..., 0], p[..., 1]


def grid(inv, x, z):
    u, v = x / 1e4, z / 1e4
    p = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], -1) @ inv
    return p[..., 0] + 816000, p[..., 1] + 830000


def sheet_heights(f: str):
    """The ground mesh of one sheet on a 5 m lattice."""
    d = np.load(f)
    e, n, h = d["east"], d["north"], d["h"].astype(float)
    e0, n0 = round(e.min() / 50) * 50, round(n.min() / 50) * 50
    # Thin dense meshes first: one mean height per 2 m square keeps the triangulation quick
    k = (np.floor((e - e0) / 2) * 100000 + np.floor((n - n0) / 2)).astype(np.int64)
    _, inv, cnt = np.unique(k, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    pe, pn, ph = (np.bincount(inv, a) / cnt for a in (e - e0, n - n0, h))
    ge, gn = np.meshgrid(np.arange(0, 751, 5.0), np.arange(0, 601, 5.0))
    z = LinearNDInterpolator(np.column_stack([pe, pn]), ph)(ge, gn)
    return e0, n0, z


def photo(job):
    f, fit, uvfit, frame, out = job
    im = Image.open(f).convert("RGB")
    im.resize(PHOTO, Image.LANCZOS).save(out, quality=74, method=5)
    # Vegetation: greener than it is red or blue, and textured
    a = np.asarray(im.resize((750, 600), Image.BOX), float)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    lum = a.mean(-1)
    green = (g > r * 1.02) & (g > b * 1.08) & (lum > 18) & (lum < 120)
    fine = np.asarray(im.convert("L").resize((1500, 1200), Image.BOX), float)
    rough = np.sqrt(np.maximum(0, uniform_filter(fine**2, 9) - uniform_filter(fine, 9) ** 2))[::2, ::2]
    return uniform_filter((green & (rough > 6)).astype(float), 5) > 0.55


def main() -> None:
    cache, asc = sys.argv[1], sys.argv[2]
    fit = np.load(os.path.join(cache, "gridfit.npy"))
    inv = inverse_fit(fit)
    meta = json.load(open(os.path.join(OUT, "terrain_meta.json")))
    xs = np.linspace(meta["minX"], meta["maxX"], COLS)
    zs = np.linspace(meta["minZ"], meta["maxZ"], ROWS)
    X, Z = np.meshgrid(xs, zs)
    E, N = grid(inv, X, Z)

    # Only the rows of the territory-wide model that are needed
    with open(asc) as fh:
        head = {k: float(v) for k, v in (fh.readline().split() for _ in range(6))}
        nrows, cell = int(head["nrows"]), head["cellsize"]
        west, south = head["xllcorner"] + cell / 2, head["yllcorner"] + cell / 2
        r0 = int(nrows - 1 - (N.max() - south) / cell) - 3
        r1 = int(nrows - 1 - (N.min() - south) / cell) + 3
        c0, c1 = int((E.min() - west) / cell) - 3, int((E.max() - west) / cell) + 3
        rows = []
        for r, line in enumerate(fh):
            if r > r1:
                break
            if r >= r0:
                rows.append(np.array(line.split()[max(0, c0):c1], np.float32))
    dtm = np.stack(rows).astype(float)
    dtm[dtm < -100] = 0
    c0 = max(0, c0)
    H = map_coordinates(dtm, [(nrows - 1 - (N - south) / cell) - r0, (E - west) / cell - c0], order=1, mode="nearest")
    print("5 m model: %d x %d window, highest %.1f m" % (*dtm.shape, dtm.max()))

    # The ground meshes along the line are newer, and leave out trees and flyovers
    files = sorted(glob.glob(os.path.join(cache, "terrain", "*.npz")))
    acc, wgt = np.zeros_like(H), np.zeros_like(H)
    with cf.ProcessPoolExecutor(7) as ex:
        for e0, n0, z in ex.map(sheet_heights, files):
            sel = (E >= e0) & (E <= e0 + 750) & (N >= n0) & (N <= n0 + 600)
            q = map_coordinates(z, [(N[sel] - n0) / 5, (E[sel] - e0) / 5], order=1, mode="nearest")
            ok = np.isfinite(q)
            iy, ix = np.nonzero(sel)
            acc[iy[ok], ix[ok]] += q[ok]
            wgt[iy[ok], ix[ok]] += 1
    have = wgt > 0
    mesh = np.where(have, acc / np.maximum(wgt, 1), 0)
    print("ground meshes cover %.1f%% of the map; median difference from the 5 m model %.2f m"
          % (100 * have.mean(), np.median((mesh - H)[have])))
    # Fade from one to the other over about 80 m at the outer edge
    soft = np.clip(gaussian_filter(have.astype(float), 5) * 2 - 1, 0, 1) * have
    H = H * (1 - soft) + mesh * soft

    np.clip(np.round((H + OFFSET_M) * CM), 0, 65535).astype("<u2").tofile(os.path.join(OUT, "terrain_heightmap.bin"))
    top = np.unravel_index(H.argmax(), H.shape)
    keep = ("origin", "bbox", "metersPerDegLat", "metersPerDegLon", "minX", "maxX", "minZ", "maxZ", "widthMeters", "depthMeters")
    out = {k: meta[k] for k in keep}
    out.update(
        cols=COLS, rows=ROWS, cellSizeX=round(float(xs[1] - xs[0]), 6), cellSizeZ=round(float(zs[1] - zs[0]), 6),
        minHeight=round(float(H.min()), 2), maxHeight=round(float(H.max()), 2),
        peakLocation={"x": round(float(xs[top[1]]), 1), "z": round(float(zs[top[0]]), 1), "height": round(float(H.max()), 1)},
        encoding="uint16le-cm", heightOffset=OFFSET_M, rowOrder="north_to_south_minZ_to_maxZ",
        source="Lands Department, HKSAR Government: Digital Terrain Model (5 m) and 3D Visualisation Map ground meshes",
    )
    json.dump(out, open(os.path.join(OUT, "terrain_meta.json"), "w"), indent=2)

    # Aerial photographs, one per map sheet
    gdir = os.path.join(OUT, "ground")
    os.makedirs(gdir, exist_ok=True)
    jobs, sheets = [], []
    for f in files:
        d = np.load(f)
        e0, n0 = round(d["east"].min() / 750 - 800000 / 750) * 750 + 800000, round(d["north"].min() / 600 - 800000 / 600) * 600 + 800000
        # The picture always covers the whole sheet, north side up; a few stray texture points aside
        uv = np.array([[e0 - d["frame"][0], n0 + 600 - d["frame"][1], 1]]) @ d["uvfit"]
        if not np.abs(uv).max() < 0.05:
            print("check picture placement:", os.path.basename(f), uv)
        name = f"{int(e0 // 750 - 1066)}_{int(n0 // 600)}.webp"
        jobs.append((f[:-4] + ".jpg", fit, d["uvfit"], d["frame"], os.path.join(gdir, name)))
        sheets.append({"file": name, "e": e0, "n": n0})
    tw, th = int((meta["maxX"] - meta["minX"]) / TREE_CELL), int((meta["maxZ"] - meta["minZ"]) / TREE_CELL)
    TX, TZ = np.meshgrid(meta["minX"] + (np.arange(tw) + 0.5) * TREE_CELL, meta["minZ"] + (np.arange(th) + 0.5) * TREE_CELL)
    TE, TN = grid(inv, TX, TZ)
    trees = np.zeros((th, tw), bool)
    with cf.ProcessPoolExecutor(7) as ex:
        for s, mask in zip(sheets, ex.map(photo, jobs)):
            sel = (TE >= s["e"]) & (TE < s["e"] + 750) & (TN > s["n"]) & (TN <= s["n"] + 600)
            trees[sel] = mask[np.minimum(599, (s["n"] + 600 - TN[sel]).astype(int)), np.minimum(749, (TE[sel] - s["e"]).astype(int))]
    np.packbits(trees, axis=None).tofile(os.path.join(gdir, "trees.bin"))
    json.dump({
        "source": "Lands Department, HKSAR Government: 3D Visualisation Map",
        "sheetWidth": 750, "sheetHeight": 600,
        "toGrid": [[float(v) for v in row] for row in inv.T], "toGame": [[float(v) for v in row] for row in fit.T],
        "trees": {"file": "trees.bin", "cols": tw, "rows": th, "cell": TREE_CELL},
        "sheets": sheets,
    }, open(os.path.join(gdir, "index.json"), "w"))
    size = sum(os.path.getsize(p) for p in glob.glob(os.path.join(gdir, "*")))
    print(f"{len(sheets)} photographs, {trees.sum()} tree cells, {size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
