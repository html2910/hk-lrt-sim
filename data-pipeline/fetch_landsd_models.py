"""Fetch the real Tuen Mun / Yuen Long / Tin Shui Wai models along the Light Rail.

Source: Lands Department, HKSAR Government, "3D Visualisation Map (Individualised models)",
free to reuse with attribution (https://3d.map.gov.hk, https://portal.csdi.gov.hk).

The full sheets run to about 134 GB, so nothing is downloaded whole. The zip directory of
each 750 x 600 m sheet is read first, then only the parts wanted are requested by byte range.
Every model is cut down as it arrives and cached, so an interrupted run carries on.

    python fetch_landsd_models.py CACHE_DIR [buildings|terrain|infrastructure] [SHEET ...]
"""
from __future__ import annotations

import collections
import concurrent.futures as cf
import io
import json
import math
import os
import re
import struct
import sys
import threading
import time
import urllib.request
import zlib

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
HERE = os.path.dirname(os.path.abspath(__file__))
INDEX_URL = ("https://portal.csdi.gov.hk/csdi-webpage/file-api?dataset_id=landsd_rcd_1671676915450_88604"
             "&format=geojson&layer_name=Individualised_models")
BANDS = (45.0, 80.0, 115.0, 150.0)  # metres from a track centre line, fetched nearest first
RANK = int(os.environ.get("LANDSD_RANK", "9"))
REACH = float(os.environ.get("LANDSD_REACH", BANDS[-1]))
CONNECTIONS = int(os.environ.get("LANDSD_CONNECTIONS", "2"))  # the server slows down anyone who asks for much at once
KEEP_PX_PER_M = 10.0
HEADERS = {"User-Agent": "Mozilla/5.0 (hk-lrt-sim data pipeline)"}


# ---------------------------------------------------------------- coordinates
ORIGIN_LAT, ORIGIN_LON = 22.4112, 113.9786
M_LAT, M_LON = 110735.8628, 102961.8049


def hk1980(lat: float, lon: float) -> tuple[float, float]:
    """WGS84 to the Hong Kong 1980 grid, good to about a metre."""
    la, lo = math.radians(lat + 5.5 / 3600), math.radians(lon - 8.8 / 3600)
    a, e2 = 6378388.0, 6.722670022e-3
    la0 = math.radians(22 + 18 / 60 + 43.68 / 3600)
    lo0 = math.radians(114 + 10 / 60 + 42.80 / 3600)

    def m(p: float) -> float:
        return a * ((1 - e2 / 4 - 3 * e2**2 / 64) * p - 3 / 8 * (e2 + e2**2 / 4) * math.sin(2 * p)
                    + 15 / 256 * e2**2 * math.sin(4 * p))

    nu = a / math.sqrt(1 - e2 * math.sin(la) ** 2)
    rho = a * (1 - e2) / (1 - e2 * math.sin(la) ** 2) ** 1.5
    psi, t, d = nu / rho, math.tan(la), lo - lo0
    e = 836694.05 + nu * d * math.cos(la) + nu * d**3 / 6 * math.cos(la) ** 3 * (psi - t * t)
    n = 819069.80 + m(la) - m(la0) + nu * math.sin(la) * d * d / 2 * math.cos(la)
    return e, n


def game_from_grid(index: dict) -> np.ndarray:
    """Least-squares fit, grid -> game metres, from the published corners of the map sheets."""
    src, dst = [], []
    for f in index["features"]:
        for lon, lat in f["geometry"]["coordinates"][0][:4]:
            if not (22.34 < lat < 22.50 and 113.93 < lon < 114.06):
                continue
            e, n = hk1980(lat, lon)
            e, n = round((e - 800000) / 750) * 750 + 800000, round((n - 800000) / 600) * 600 + 800000
            u, v = (e - 816000) / 1e4, (n - 830000) / 1e4
            src.append([1, u, v, u * u, u * v, v * v])
            dst.append([(lon - ORIGIN_LON) * M_LON, -(lat - ORIGIN_LAT) * M_LAT])
    a, b = np.array(src), np.array(dst)
    fit = np.linalg.lstsq(a, b, rcond=None)[0]
    err = np.abs(a @ fit - b).max()
    print(f"grid fit from {len(a)} sheet corners, worst error {err:.3f} m")
    assert err < 0.5
    return fit


def to_game(fit: np.ndarray, e: np.ndarray, n: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    u, v = (e - 816000) / 1e4, (n - 830000) / 1e4
    p = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], -1) @ fit
    return p[..., 0], p[..., 1]


# ---------------------------------------------------------------- remote zips
PIECE = 4_000_000  # large single requests are refused


def fetch(url: str, a: int | None = None, b: int | None = None, method: str = "GET"):
    if a is not None and b - a >= PIECE:
        return b"".join(fetch(url, k, min(b, k + PIECE - 1)) for k in range(a, b + 1, PIECE))
    err: Exception | None = None
    for attempt in range(5):
        try:
            h = dict(HEADERS)
            if a is not None:
                h["Range"] = f"bytes={a}-{b}"
            with urllib.request.urlopen(urllib.request.Request(url, headers=h, method=method), timeout=40) as r:
                if method == "HEAD":
                    return int(r.headers["Content-Length"])
                parts, stop = [], time.time() + 60 + (0 if a is None else (b - a) / 12_000)
                while part := r.read(1 << 20):
                    parts.append(part)
                    if time.time() > stop:
                        raise IOError("stalled")
                d = b"".join(parts)
            if a is not None and len(d) != b - a + 1:
                raise IOError("short read")
            return d
        except Exception as e:  # noqa: BLE001 - the server is retried on any failure
            err = e
            print("retry", type(e).__name__, getattr(e, "code", ""), a, flush=True)
            # Refusals mean too much was asked for: leave the server alone for a while
            time.sleep(45 if getattr(e, "code", 0) in (403, 429, 503) else 2 * 2**attempt)
    raise IOError(re.sub(r"key=\w+", "key=...", f"{url}: {err}"))


def zip_directory(url: str) -> list[list]:
    size = fetch(url, method="HEAD")
    tail = fetch(url, max(0, size - 70000), size - 1)
    i = tail.rfind(b"PK\x05\x06")
    cs, co = struct.unpack("<II", tail[i + 12:i + 20])
    k = tail.rfind(b"PK\x06\x06")
    if k >= 0:
        cs, co = struct.unpack("<QQ", tail[k + 40:k + 56])
    d, o, out = fetch(url, co, co + cs - 1), 0, []
    while d[o:o + 4] == b"PK\x01\x02":
        m, = struct.unpack("<H", d[o + 10:o + 12])
        c, un, nl, xl, cl = struct.unpack("<IIHHH", d[o + 20:o + 34])
        lo, = struct.unpack("<I", d[o + 42:o + 46])
        name = d[o + 46:o + 46 + nl].decode("utf8", "replace")
        x, p = d[o + 46 + nl:o + 46 + nl + xl], 0
        while p + 4 <= len(x):
            hid, ln = struct.unpack("<HH", x[p:p + 4])
            q = p + 4
            if hid == 1:
                if un == 0xFFFFFFFF:
                    un, = struct.unpack("<Q", x[q:q + 8]); q += 8
                if c == 0xFFFFFFFF:
                    c, = struct.unpack("<Q", x[q:q + 8]); q += 8
                if lo == 0xFFFFFFFF:
                    lo, = struct.unpack("<Q", x[q:q + 8])
            p += 4 + ln
        out.append([name, m, c, un, lo])
        o += 46 + nl + xl + cl
    return out


# ---------------------------------------------------------------- one model
CTYPE = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_accessor(g: dict, blob: bytes, i: int) -> np.ndarray:
    a = g["accessors"][i]
    v = g["bufferViews"][a["bufferView"]]
    dt, nc = np.dtype(CTYPE[a["componentType"]]), NCOMP[a["type"]]
    off, step = v.get("byteOffset", 0) + a.get("byteOffset", 0), v.get("byteStride", 0)
    if step and step != dt.itemsize * nc:
        raw = np.frombuffer(blob, np.uint8, count=step * (a["count"] - 1) + dt.itemsize * nc, offset=off)
        idx = np.arange(a["count"])[:, None] * step + np.arange(dt.itemsize * nc)
        return np.frombuffer(raw[idx].tobytes(), dt).reshape(-1, nc)
    return np.frombuffer(blob, dt, count=a["count"] * nc, offset=off).reshape(-1, nc)


def primitives(files: dict[str, bytes]):
    """Yields (east, height, north), uv, triangles and picture name for each part of a model."""
    g = json.loads(next(v for k, v in files.items() if k.endswith(".gltf")))
    blob = files[g["buffers"][0]["uri"]]

    def visit(i: int, m: np.ndarray):
        n = g["nodes"][i]
        if "matrix" in n:
            m = m @ np.array(n["matrix"], float).reshape(4, 4).T
        elif "translation" in n:
            t = np.eye(4)
            t[:3, 3] = n["translation"]
            m = m @ t
        if "mesh" in n:
            for p in g["meshes"][n["mesh"]]["primitives"]:
                pos = read_accessor(g, blob, p["attributes"]["POSITION"]).astype(float)
                w = pos @ m[:3, :3].T + m[:3, 3]
                uv = p["attributes"].get("TEXCOORD_0")
                uv = read_accessor(g, blob, uv).astype(float) if uv is not None else np.zeros((len(w), 2))
                tri = read_accessor(g, blob, p["indices"]).reshape(-1, 3) if "indices" in p \
                    else np.arange(len(w)).reshape(-1, 3)
                mat = g["materials"][p["material"]].get("pbrMetallicRoughness", {}) if "material" in p else {}
                pic = None
                if "baseColorTexture" in mat:
                    pic = g["images"][g["textures"][mat["baseColorTexture"]["index"]]["source"]]["uri"]
                yield w, uv, tri.astype(np.int64), pic, mat.get("baseColorFactor", [1, 1, 1, 1])[:3]
        for c in n.get("children", []):
            yield from visit(c, m)

    for r in g["scenes"][g.get("scene", 0)]["nodes"]:
        yield from visit(r, np.eye(4))


def islands(uv: np.ndarray, tri: np.ndarray) -> np.ndarray:
    """Number the patches of picture that hang together; one number per triangle."""
    _, key = np.unique(np.round(uv * 16384).astype(np.int64), axis=0, return_inverse=True)
    t = key.reshape(-1)[tri]
    lab = np.arange(t.max() + 1)
    while True:
        low = lab[t].min(1)
        new = lab.copy()
        for k in range(3):
            np.minimum.at(new, t[:, k], low)
        new = new[new]
        if (new == lab).all():
            break
        lab = new
    return np.unique(lab[t[:, 0]], return_inverse=True)[1].reshape(-1)


def merge_boxes(box: np.ndarray, gap: float) -> np.ndarray:
    """Join boxes while the joined box is hardly bigger than the parts; returns a group per box."""
    group = np.arange(len(box))
    live = {i: box[i].copy() for i in range(len(box))}
    if len(box) > 1500:
        return group
    area = lambda b: max(b[2] - b[0], gap) * max(b[3] - b[1], gap)  # noqa: E731
    changed = True
    while changed:
        changed = False
        ids = sorted(live, key=lambda i: -area(live[i]))
        for ai, i in enumerate(ids):
            if i not in live:
                continue
            rest = np.array([j for j in ids[ai + 1:] if j in live])
            if not len(rest):
                break
            o = np.array([live[j] for j in rest])
            u = np.concatenate([np.minimum(o[:, :2], live[i][:2]), np.maximum(o[:, 2:], live[i][2:])], 1)
            ua = (u[:, 2] - u[:, 0]) * (u[:, 3] - u[:, 1])
            oa = np.maximum(o[:, 2] - o[:, 0], gap) * np.maximum(o[:, 3] - o[:, 1], gap)
            hit = np.nonzero(ua <= (area(live[i]) + oa) * 1.02)[0]
            if len(hit):
                j = int(rest[hit[0]])
                live[i] = np.array([*np.minimum(live[i][:2], live[j][:2]), *np.maximum(live[i][2:], live[j][2:])])
                group[group == j] = i
                del live[j]
                changed = True
    return group


def pack_shelves(sizes: list[tuple[int, int]], width: int) -> tuple[list[tuple[int, int]], int]:
    at: list = [None] * len(sizes)
    x = y = shelf = 0
    for i in sorted(range(len(sizes)), key=lambda i: -sizes[i][1]):
        w, h = sizes[i]
        if x + w > width:
            x, y, shelf = 0, y + shelf, 0
        at[i] = (x, y)
        x += w
        shelf = max(shelf, h)
    return at, y + shelf


def shrink_model(name: str, files: dict[str, bytes], out: str) -> int:
    pos_all, uv_all, tri_all, patch_all, pics, base = [], [], [], [], [], 0
    cache: dict[str, Image.Image] = {}
    for w, uv, tri, pic, tint in primitives(files):
        a, b, c = w[tri[:, 0]], w[tri[:, 1]], w[tri[:, 2]]
        big = np.linalg.norm(np.cross(b - a, c - a), axis=1) * 0.5
        tri = tri[big > 1e-3]
        if not len(tri):
            continue
        if pic and pic in files:
            if pic not in cache:
                cache[pic] = Image.open(io.BytesIO(files[pic])).convert("RGB")
            im = cache[pic]
        else:
            im = Image.new("RGB", (4, 4), tuple(int(255 * max(0, min(1, v)) ** (1 / 2.2)) for v in tint))
            uv = np.full_like(uv, 0.5)
        isl = islands(uv, tri)
        # Pull wrapped patches back on to the picture
        t_uv = uv[tri]
        lo = np.full((isl.max() + 1, 2), np.inf)
        np.minimum.at(lo, isl, t_uv.min(1))
        t_uv = t_uv - np.floor(lo + 1e-6)[isl][:, None, :]
        px = np.clip(t_uv, 0, 1) * np.array(im.size)
        lo[:] = np.inf
        hi = np.full_like(lo, -np.inf)
        np.minimum.at(lo, isl, px.min(1))
        np.maximum.at(hi, isl, px.max(1))
        grp = merge_boxes(np.concatenate([lo, hi], 1), 3.0)[isl]
        # Photo pixels per metre of wall, by area
        p3 = w[tri]
        a3 = np.linalg.norm(np.cross(p3[:, 1] - p3[:, 0], p3[:, 2] - p3[:, 0]), axis=1)
        d1, d2 = px[:, 1] - px[:, 0], px[:, 2] - px[:, 0]
        a2 = np.abs(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0])
        for g in np.unique(grp):
            sel = grp == g
            q = px[sel]
            x0, y0 = np.floor(q.reshape(-1, 2).min(0)) - 1
            x1, y1 = np.ceil(q.reshape(-1, 2).max(0)) + 1
            x0, y0, x1, y1 = max(0, x0), max(0, y0), min(im.width, x1), min(im.height, y1)
            dens = math.sqrt(max(a2[sel].sum(), 1e-6) / max(a3[sel].sum(), 1e-6))
            s = min(1.0, KEEP_PX_PER_M / max(dens, 1e-3))
            W, H = max(2, round((x1 - x0) * s)), max(2, round((y1 - y0) * s))
            pics.append(im.resize((W, H), Image.LANCZOS if s < 1 else Image.NEAREST, box=(x0, y0, x1, y1)))
            local = (q - [x0, y0]) / [x1 - x0, y1 - y0]
            n = len(q) * 3
            pos_all.append(p3[sel].reshape(-1, 3))
            uv_all.append(local.reshape(-1, 2))
            patch_all.append(np.full(n, len(pics) - 1))
            tri_all.append(np.arange(n) + base)
            base += n
    if not pics:
        np.savez_compressed(out, empty=1)
        return 0
    width = max(max(p.width for p in pics), int(math.sqrt(sum(p.width * p.height for p in pics)) * 1.1) + 1)
    at, height = pack_shelves([p.size for p in pics], width)
    sheet = Image.new("RGB", (width, height))
    for p, xy in zip(pics, at):
        sheet.paste(p, xy)
    buf = io.BytesIO()
    sheet.save(buf, "JPEG", quality=92, subsampling=0)
    pos = np.concatenate(pos_all)
    origin = np.floor(pos.min(0))
    np.savez_compressed(
        out, origin=origin, pos=(pos - origin).astype(np.float32),
        uv=np.concatenate(uv_all).astype(np.float32), patch=np.concatenate(patch_all).astype(np.uint16),
        rect=np.array([[x, y, p.width, p.height] for p, (x, y) in zip(pics, at)], np.int32),
        jpeg=np.frombuffer(buf.getvalue(), np.uint8))
    return base // 3


def shrink_ground(name: str, files: dict[str, bytes], out: str) -> int:
    """Ground photo at 25 cm a pixel, and bare-earth heights on a 2.5 m grid."""
    pts, n = [], 0
    for w, uv, tri, pic, _ in primitives(files):
        pts.append(w[np.unique(tri)])
        n += len(tri)
        im = Image.open(io.BytesIO(files[pic])).convert("RGB")
        im.resize((3000, 2400), Image.LANCZOS, box=None).save(out[:-4] + ".jpg", quality=90)
        # Where the picture sits on the ground
        A = np.column_stack([w[:, 0] - w[:, 0].mean(), -w[:, 2] + w[:, 2].mean(), np.ones(len(w))])
        fit = np.linalg.lstsq(A, uv, rcond=None)[0]
        frame = np.array([w[:, 0].mean(), -w[:, 2].mean()])
        resid = np.abs(A @ fit - uv).max()
    p = np.concatenate(pts)
    np.savez_compressed(out, east=p[:, 0], north=-p[:, 2], h=p[:, 1].astype(np.float32),
                        uvfit=fit, frame=frame, resid=resid)
    return n


def work(job: tuple[str, str, dict[str, bytes], str]) -> tuple[str, int, str]:
    kind, name, files, out = job
    try:
        n = (shrink_ground if kind == "terrain" else shrink_model)(name, files, out)
        return name, n, ""
    except Exception as e:  # noqa: BLE001 - one bad model must not stop the run
        return name, 0, f"{type(e).__name__}: {e}"


# ---------------------------------------------------------------- the run
def main() -> None:
    cache = os.path.abspath(sys.argv[1])
    kind = sys.argv[2] if len(sys.argv) > 2 else "buildings"
    only = set(sys.argv[3:])
    folder = {"buildings": "BUILDING", "terrain": "TERRAIN(TB)", "infrastructure": "INFRASTRUCTURE"}[kind]
    os.makedirs(os.path.join(cache, kind), exist_ok=True)
    ix = os.path.join(cache, "index.json")
    if not os.path.exists(ix):
        open(ix, "wb").write(fetch(INDEX_URL))
    index = json.load(open(ix))
    np.save(os.path.join(cache, "gridfit.npy"), game_from_grid(index))

    lrt = json.load(open(os.path.join(HERE, "..", "public", "data", "lrt_all_routes.json")))
    track = set()
    for t in lrt["allTracks"]:
        for (x0, z0), (x1, z1) in zip(t["pts"], t["pts"][1:]):
            k = max(1, int(math.hypot(x1 - x0, z1 - z0) / 20))
            for i in range(k + 1):
                x, z = x0 + (x1 - x0) * i / k, z0 + (z1 - z0) * i / k
                track.add(tuple(round(v) for v in hk1980(ORIGIN_LAT - z / M_LAT, ORIGIN_LON + x / M_LON)))
    grid = collections.defaultdict(list)
    for e, n in track:
        grid[e // 200, n // 200].append((e, n))

    def reach(e: float, n: float) -> float:
        a, b = int(e // 200), int(n // 200)
        return min((math.hypot(e - p, n - q) for i in (-1, 0, 1) for j in (-1, 0, 1)
                    for p, q in grid.get((a + i, b + j), ())), default=1e9)

    sheets = {}
    for f in index["features"]:
        ring = [hk1980(la, lo) for lo, la in f["geometry"]["coordinates"][0][:4]]
        e0, e1 = min(p[0] for p in ring), max(p[0] for p in ring)
        n0, n1 = min(p[1] for p in ring), max(p[1] for p in ring)
        if any(e0 - REACH <= e <= e1 + REACH and n0 - REACH <= n <= n1 + REACH for e, n in track):
            sheets[f["properties"]["SHEETNO"]] = f["properties"]["Format_glTF"]
    dirs_path = os.path.join(cache, "directories.json")
    dirs = json.load(open(dirs_path)) if os.path.exists(dirs_path) else {}
    missing = [s for s in sheets if s not in dirs]
    with cf.ThreadPoolExecutor(6) as ex:
        for s, d in zip(missing, ex.map(lambda s: zip_directory(sheets[s]), missing)):
            dirs[s] = d
    if missing:
        json.dump(dirs, open(dirs_path, "w"))

    # Optional: model name -> rank, to fetch what the driver sees first
    order_path = os.path.join(cache, "order.json")
    order = json.load(open(order_path)) if os.path.exists(order_path) else {}

    # What is still wanted, grouped into runs of the zip that sit close together
    runs = []
    models = volume = 0
    for s in sorted(only or sheets):
        per = collections.defaultdict(list)
        for e in dirs[s]:
            p = e[0].split("/")
            if p[0] == folder and len(p) > 2 and e[2]:
                per[p[1]].append(e)
        want = collections.defaultdict(list)
        for name, es in per.items():
            m = re.match(r"[A-Z](\d{5})(\d{5})", name)
            away = reach(800000 + int(m[1]), 800000 + int(m[2])) if kind != "terrain" and m else 0
            if away > REACH:
                continue
            if os.path.exists(os.path.join(cache, kind, name + ".npz")):
                continue
            band = order.get(name, next(i for i, b in enumerate(BANDS) if away <= b))
            if band > RANK:
                continue
            models += 1
            volume += sum(e[2] for e in es)
            want[band].append((min(e[4] for e in es), max(e[4] + e[2] for e in es) + 1000, name, es))
        for band, ws in want.items():
            cur: list = []
            for w in sorted(ws):
                if cur and (w[0] - cur[-1][1] > 200_000 or w[1] - cur[0][0] > 8_000_000):
                    runs.append((band, s, cur))
                    cur = []
                cur.append(w)
            if cur:
                runs.append((band, s, cur))
    runs = [(s, cur) for _, s, cur in sorted(runs, key=lambda r: r[0])]
    print(f"{len(sheets)} sheets, {models} {kind}, {volume / 1e9:.1f} GB in {len(runs)} requests", flush=True)

    done = bytes_in = 0
    bad = []
    started = time.time()
    gate = threading.Semaphore(28)  # limits how much waits in memory
    lock = threading.Lock()
    with cf.ProcessPoolExecutor(max(2, (os.cpu_count() or 4) - 3)) as pool, cf.ThreadPoolExecutor(CONNECTIONS) as net:
        def one(run) -> None:
            nonlocal done, bytes_in
            sheet, group = run
            a, b = group[0][0], max(w[1] for w in group)
            with gate:
                try:
                    d = fetch(sheets[sheet], a, b)
                except IOError as e:
                    bad.append((group[0][2], str(e)))
                    print("failed", group[0][2], e, flush=True)
                    return
                futures = []
                for _, _, name, es in group:
                    files = {}
                    for n, method, csize, _, lo in es:
                        nl, xl = struct.unpack("<HH", d[lo - a + 26:lo - a + 30])
                        q = lo - a + 30 + nl + xl
                        raw = d[q:q + csize]
                        files[os.path.basename(n)] = zlib.decompress(raw, -15) if method == 8 else raw
                    futures.append(pool.submit(work, (kind, name, files, os.path.join(cache, kind, name + ".npz"))))
                for f in futures:
                    name, _, err = f.result()
                    if err:
                        bad.append((name, err))
                        print("failed", name, err, flush=True)
                with lock:
                    done += len(group)
                    bytes_in += b - a
                    t = time.time() - started
                    print(f"{done}/{models} models, {bytes_in / 1e9:.2f} GB, {t:.0f} s, {bytes_in / 1e6 / t:.1f} MB/s, "
                          f"{len(bad)} failed", flush=True)
        list(net.map(one, runs))
    for n, e in bad[:20]:
        print("failed", n, e)


if __name__ == "__main__":
    main()
