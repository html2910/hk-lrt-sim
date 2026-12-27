"""Pack the real buildings into small streamed tiles.

Reads the cache written by fetch_landsd_models.py. Every page is one 2048 px picture sheet plus the
buildings that use it, so the game draws it with a single call.

    python build_landsd_city.py CACHE_DIR [KIND ...]        (default: buildings infrastructure)

Page file (gzip): uint32 header length, JSON header, then
    uint16 x, y, z, 0   per vertex, in the header's units from its origin
    uint16 u, v         per vertex, 65535 = 1
    uint32 index        three per triangle
"""
from __future__ import annotations

import collections
import concurrent.futures as cf
import glob
import gzip
import io
import json
import math
import os
import re
import sys

import numpy as np
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "data", "city")
DATA = os.path.join(HERE, "..", "public", "data")
CELL = 250.0
PAGE = 2048
PAD = 2
FULL = 10.0  # pixels per metre in the cache


def game(fit, e, n):
    u, v = (e - 816000) / 1e4, (n - 830000) / 1e4
    p = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], -1) @ fit
    return p[..., 0], p[..., 1]


def track_points() -> np.ndarray:
    lrt = json.load(open(os.path.join(DATA, "lrt_all_routes.json")))
    out = []
    for t in lrt["allTracks"]:
        for (x0, z0), (x1, z1) in zip(t["pts"], t["pts"][1:]):
            k = max(1, int(math.hypot(x1 - x0, z1 - z0) / 5))
            out += [(x0 + (x1 - x0) * i / k, z0 + (z1 - z0) * i / k) for i in range(k + 1)]
    return np.unique(np.round(out, 0), axis=0)


def sharpness(d: float) -> float:
    return 7.5 if d < 30 else 5.5 if d < 70 else 4.0


class Track:
    def __init__(self, pts):
        self.g = collections.defaultdict(list)
        for x, z in pts:
            self.g[int(x // 50), int(z // 50)].append((x, z))
        self.g = {k: np.array(v) for k, v in self.g.items()}

    def dist(self, x: np.ndarray, z: np.ndarray, limit: int = 4) -> np.ndarray:
        cx, cz = int(np.mean(x) // 50), int(np.mean(z) // 50)
        near = [self.g[k] for i in range(-limit, limit + 1) for j in range(-limit, limit + 1)
                if (k := (cx + i, cz + j)) in self.g]
        if not near:
            return np.full(len(x), 999.0)
        q = np.concatenate(near)
        return np.sqrt(((x[:, None] - q[:, 0]) ** 2 + (z[:, None] - q[:, 1]) ** 2).min(1))


FIT = TRACK = None


def setup(fit, pts):
    global FIT, TRACK
    FIT, TRACK = fit, Track(pts)


def survey(f: str):
    """Where a model stands, how sharp its pictures need to be, and how much room they take."""
    d = np.load(f)
    if "empty" in d:
        return None
    p = d["pos"].astype(float) + d["origin"]
    x, z = game(FIT, p[:, 0], -p[:, 2])
    y = p[:, 1]
    step = max(1, len(x) // 400)
    dist = float(TRACK.dist(x[::step], z[::step]).min())
    s = sharpness(dist) / FULL
    r = np.maximum(2, np.ceil(d["rect"][:, 2:] * s)).astype(int)
    if (r > PAGE - 2 * PAD).any():
        s *= (PAGE - 2 * PAD) / r.max()
        r = np.maximum(2, np.ceil(d["rect"][:, 2:] * s)).astype(int)
    # Outline on the ground, for finding the matching building of the old map
    cx, cz = int(x.min() // 2), int(z.min() // 2)
    plan = Image.new("1", (int(x.max() // 2) - cx + 1, int(z.max() // 2) - cz + 1))
    pen = ImageDraw.Draw(plan)
    for tri in np.stack([x / 2 - cx, z / 2 - cz], 1).reshape(-1, 6):
        pen.polygon(tri.tolist(), fill=1, outline=1)
    q = np.argwhere(np.asarray(plan))[:, ::-1] + (cx, cz)
    area = int(((r[:, 0] + 2 * PAD) * (r[:, 1] + 2 * PAD)).sum())
    return dict(f=f, x=float((x.min() + x.max()) / 2), z=float((z.min() + z.max()) / 2), lo=float(y.min()), hi=float(y.max()),
                rad=float(math.hypot(np.ptp(x), np.ptp(z)) / 2), dist=dist, s=s, area=area, tris=len(p) // 3,
                x0=float(x.min()), x1=float(x.max()), z0=float(z.min()), z1=float(z.max()), cells=q.astype(int).tolist())


def shelves(sizes):
    at = [None] * len(sizes)
    x = y = h = 0
    for i in sorted(range(len(sizes)), key=lambda i: (-sizes[i][1], -sizes[i][0])):
        w, k = sizes[i]
        if x + w > PAGE:
            x, y, h = 0, y + h, 0
        if y + k > PAGE:
            return None
        at[i] = (x, y)
        x += w
        h = max(h, k)
    return at, y + h


def build_page(job):
    name, members = job
    shrink = 1.0
    data = [np.load(m["f"]) for m in members]
    while True:
        sizes, owner = [], []
        for b, (m, d) in enumerate(zip(members, data)):
            r = np.maximum(2, np.ceil(d["rect"][:, 2:] * m["s"] * shrink)).astype(int)
            sizes += [(int(w) + 2 * PAD, int(h) + 2 * PAD) for w, h in r]
            owner += [(b, i) for i in range(len(r))]
        got = shelves(sizes)
        if got:
            break
        shrink *= 0.94
    at, height = got
    height = min(PAGE, (height + 255) // 256 * 256)
    page = np.zeros((height, PAGE, 3), np.uint8)
    place: dict = {}
    sheets = [Image.open(io.BytesIO(d["jpeg"].tobytes())).convert("RGB") for d in data]
    for (b, i), (w, h), (x, y) in zip(owner, sizes, at):
        rx, ry, rw, rh = (int(v) for v in data[b]["rect"][i])
        a = np.asarray(sheets[b].resize((w - 2 * PAD, h - 2 * PAD), Image.LANCZOS, box=(rx, ry, rx + rw, ry + rh)))
        page[y:y + h, x:x + w] = np.pad(a, ((PAD, PAD), (PAD, PAD), (0, 0)), "edge")
        place[b, i] = (x + PAD, y + PAD, w - 2 * PAD, h - 2 * PAD)
    Image.fromarray(page).save(os.path.join(OUT, name + ".webp"), quality=70, method=5)

    ox = math.floor(min(m["x0"] for m in members)) - 1
    oz = math.floor(min(m["z0"] for m in members)) - 1
    oy = math.floor(min(m["lo"] for m in members)) - 1
    # Centimetres, or a little coarser for the few structures too long for that
    unit = max(0.01, max(max(m["x1"] - ox, m["z1"] - oz, m["hi"] - oy) for m in members) / 65000)
    verts, uvs, idx, items, nv = [], [], [], [], 0
    for b, (m, d) in enumerate(zip(members, data)):
        p = d["pos"].astype(float) + d["origin"]
        x, z = game(FIT, p[:, 0], -p[:, 2])
        q = np.round(np.stack([x - ox, p[:, 1] - oy, z - oz], 1) / unit).astype(np.int64)
        assert q.min() >= 0 and q.max() < 65536, (name, m["f"], q.max())
        pl = np.array([place[b, i] for i in range(len(d["rect"]))], float)[d["patch"]]
        u = (pl[:, 0] + d["uv"][:, 0] * pl[:, 2]) / PAGE
        v = 1 - (pl[:, 1] + d["uv"][:, 1] * pl[:, 3]) / height
        uv = np.round(np.clip(np.stack([u, v], 1), 0, 1) * 65535).astype(np.int64)
        key, inv = np.unique(np.concatenate([q, uv], 1), axis=0, return_inverse=True)
        t = inv.reshape(-1, 3)
        t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])]
        verts.append(np.concatenate([key[:, :3], np.zeros((len(key), 1), int)], 1).astype("<u2"))
        uvs.append(key[:, 3:].astype("<u2"))
        idx.append((t + nv).astype("<u4"))
        items.append([nv, len(key), sum(len(i) for i in idx[:-1]) * 3, len(t) * 3, round(m["x"], 1), round(m["z"], 1),
                      round(m["lo"], 2), round(m["hi"], 1), round(m["rad"], 1), round(m["dist"], 1)])
        nv += len(key)
    head = json.dumps({"origin": [ox, oy, oz], "unit": unit, "vertices": nv, "indices": int(sum(len(i) for i in idx) * 3), "items": items}).encode()
    head += b" " * (-(len(head) + 4) % 4)
    raw = len(head).to_bytes(4, "little") + head + np.concatenate(verts).tobytes() + np.concatenate(uvs).tobytes() + np.concatenate(idx).tobytes()
    with open(os.path.join(OUT, name + ".city"), "wb") as fh:
        fh.write(gzip.compress(raw, 9, mtime=0))
    cx, cz = (min(m["x0"] for m in members) + max(m["x1"] for m in members)) / 2, (min(m["z0"] for m in members) + max(m["z1"] for m in members)) / 2
    return dict(name=name, x=round(cx, 1), z=round(cz, 1),
                r=round(max(math.hypot(m["x"] - cx, m["z"] - cz) + m["rad"] for m in members), 1),
                n=len(members), tris=int(sum(len(i) for i in idx)), shrink=round(shrink, 2))


def missing_buildings(cache: str, fit) -> np.ndarray:
    """Where the survey has a building that is not in the cache (names carry the centre in HK1980)."""
    have = {os.path.basename(f)[:-4] for f in glob.glob(os.path.join(cache, "buildings", "*.npz"))}
    at = []
    for entries in json.load(open(os.path.join(cache, "directories.json"))).values():
        for e in entries:
            part = e[0].split("/")
            m = re.match(r"B(\d{5})(\d{5})", part[1]) if part[0] == "BUILDING" and len(part) > 2 else None
            if m and part[1] not in have:
                at.append((800000 + int(m[1]), 800000 + int(m[2])))
    if not at:
        return np.empty((0, 2))
    q = np.unique(np.array(at, float), axis=0)
    return np.stack(game(fit, q[:, 0], q[:, 1]), 1)


def runs_through(p: np.ndarray, pts: np.ndarray) -> bool:
    """Whether a track passes under or through this outline."""
    q = pts[(pts[:, 0] > p[:, 0].min()) & (pts[:, 0] < p[:, 0].max()) & (pts[:, 1] > p[:, 1].min()) & (pts[:, 1] < p[:, 1].max())]
    odd = np.zeros(len(q), bool)
    for (ax, az), (bx, bz) in zip(p, np.roll(p, -1, 0)):
        if az != bz:
            odd ^= ((az > q[:, 1]) != (bz > q[:, 1])) & (q[:, 0] < (bx - ax) * (q[:, 1] - az) / (bz - az) + ax)
    return bool(odd.any())


def replaced_buildings(models, pts, missing) -> list[int]:
    """Buildings of the old outline map that now have a real model, or stand where the survey shows none."""
    real = set()
    for m in models:
        for x, z in m["cells"]:
            real.add((x, z))
    track, out = Track(pts), []
    for f in glob.glob(os.path.join(DATA, "chunks", "chunk_*.json")):
        for b in json.load(open(f))["buildings"]:
            p = np.array(b["pts"], float)
            c = p.mean(0)
            d = float(track.dist(p[:, 0], p[:, 1]).min())
            if d < 120 and runs_through(p, pts):
                d = 0.0
            probe = np.concatenate([p * 0.8 + c * 0.2, p * 0.4 + c * 0.6, c[None]])
            hit = np.mean([(int(x // 2), int(z // 2)) in real for x, z in probe])
            waiting = len(missing) and np.hypot(missing[:, 0] - c[0], missing[:, 1] - c[1]).min() < 45
            # An invented block straddling the rails looks worse than none
            if hit > 0.3 or d < 3 or (d < 120 and not waiting):
                out.append(b["id"])
    return out


def main() -> None:
    cache = sys.argv[1]
    kinds = sys.argv[2:] or ["buildings", "infrastructure"]
    os.makedirs(OUT, exist_ok=True)
    for f in glob.glob(os.path.join(OUT, "*")):
        os.remove(f)
    fit, pts = np.load(os.path.join(cache, "gridfit.npy")), track_points()
    files = sorted(f for k in kinds for f in glob.glob(os.path.join(cache, k, "*.npz")))
    with cf.ProcessPoolExecutor(8, initializer=setup, initargs=(fit, pts)) as ex:
        models = [m for m in ex.map(survey, files, chunksize=16) if m]
        print(f"{len(models)} models, {sum(m['tris'] for m in models) / 1e6:.2f} M triangles, "
              f"{sum(m['area'] for m in models) / PAGE**2:.0f} pages of pictures")
        cells = collections.defaultdict(list)
        for m in models:
            cells[int(m["x"] // CELL), int(m["z"] // CELL)].append(m)
        jobs = []
        for (cx, cz), ms in sorted(cells.items()):
            ms.sort(key=lambda m: math.atan2(m["z"] - (cz + 0.5) * CELL, m["x"] - (cx + 0.5) * CELL))
            total = sum(m["area"] for m in ms)
            pages = max(1, math.ceil(total / (PAGE**2 * 0.86)))
            part, acc, k = [], 0, 0
            for m in ms:
                part.append(m)
                acc += m["area"]
                if acc >= total / pages * (k + 1) - 1:
                    jobs.append((f"{cx}_{cz}_{k}", part))
                    part, k = [], k + 1
            if part:
                jobs.append((f"{cx}_{cz}_{k}", part))
        index = list(ex.map(build_page, jobs))
    gone = replaced_buildings([m for m in models if os.sep + "buildings" + os.sep in m["f"]], pts, missing_buildings(cache, fit))
    json.dump({"source": "Lands Department, HKSAR Government: 3D Visualisation Map (Individualised models)",
               "pages": index, "replaced": gone}, open(os.path.join(OUT, "index.json"), "w"), separators=(",", ":"))
    w = sum(os.path.getsize(p) for p in glob.glob(os.path.join(OUT, "*.webp")))
    g = sum(os.path.getsize(p) for p in glob.glob(os.path.join(OUT, "*.city")))
    print(f"{len(index)} pages, pictures {w / 1e6:.0f} MB, shapes {g / 1e6:.0f} MB, "
          f"{sum(p['tris'] for p in index) / 1e6:.2f} M triangles, {len(gone)} old outlines replaced")


if __name__ == "__main__":
    main()
