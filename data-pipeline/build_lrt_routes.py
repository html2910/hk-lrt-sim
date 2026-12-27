"""Fetch, topologically stitch, and export all 11 HK Light Rail main routes and 68 stations."""

from __future__ import annotations

import json
import math
import os
import pathlib
from collections import defaultdict
from typing import Any

from geo_utils import EAST, NORTH, ORIGIN_LAT, ORIGIN_LON, SOUTH, WEST, latlon_to_enu
from overpass_client import fetch_overpass

PIPELINE_DIR = pathlib.Path(__file__).resolve().parent
PROJECT_DIR = PIPELINE_DIR.parent
OUT_PATH = PROJECT_DIR / "public" / "data" / "lrt_all_routes.json"

MAIN_ROUTES = ["505", "507", "610", "614", "614P", "615", "615P", "705", "706", "751", "761P"]
CIRCULAR_ROUTES = {"705", "706"}

ROUTE_COLORS: dict[str, str] = {
    "505": "#DA2128",
    "507": "#00A650",
    "610": "#551B14",
    "614": "#00AEEF",
    "614P": "#F4858E",
    "615": "#FFDD00",
    "615P": "#006684",
    "705": "#73BF43",
    "706": "#B27AB4",
    "751": "#F58220",
    "761P": "#6F2C91",
}

PODIUM_TERMINUS_REFS = {"001", "600", "920"}  # under an estate; the aerial photographs show the other termini in the open
ELEVATED_REFS = {"295", "300", "468"}
TSW_MODERN_REFS = {
    "425", "435", "445", "448", "450", "455", "460",
    "480", "490", "510", "520", "530", "540",
}
COMPACT_RURAL_REFS = {
    "020", "030", "040", "110", "310", "320", "330", "340",
    "350", "360", "370", "380", "390", "400", "560",
}

EXCLUDED_STATION_REFS = {"385"}  # Hung Tin Road Emergency Platform (non-passenger)


def _is_bridge_way(tags: dict[str, str]) -> bool:
    bridge = tags.get("bridge", "")
    if bridge and bridge.lower() != "no":
        return True
    layer = tags.get("layer", "")
    try:
        if layer and int(layer) >= 1:
            return True
    except ValueError:
        pass
    return False


def _parse_layer(tags: dict[str, str]) -> int:
    try:
        return int(tags.get("layer", "0"))
    except ValueError:
        return 0


def _split_bilingual_name(name: str) -> tuple[str, str]:
    """Fallback split for combined OSM names like '屯門碼頭 Tuen Mun Ferry Pier'."""
    name = name.strip()
    if not name:
        return "", ""
    # Find first ASCII letter separating Chinese prefix from English suffix
    for i, ch in enumerate(name):
        if ch.isascii() and ch.isalpha():
            zh = name[:i].strip()
            en = name[i:].strip()
            return zh or name, en or name
    return name, name


def _way_centroid_enu(
    way: dict[str, Any], nodes_by_id: dict[int, dict[str, Any]]
) -> tuple[float, float] | None:
    xs: list[float] = []
    zs: list[float] = []
    for nid in way.get("nodes", []):
        n = nodes_by_id.get(nid)
        if n is not None:
            x, z = latlon_to_enu(n["lat"], n["lon"])
            xs.append(x)
            zs.append(z)
    if not xs:
        return None
    return sum(xs) / len(xs), sum(zs) / len(zs)


def _dist_sq_pt_seg(
    px: float, pz: float, ax: float, az: float, bx: float, bz: float
) -> tuple[float, float, float, float]:
    """Return (dist_sq, t, proj_x, proj_z) for point p onto segment a->b."""
    abx = bx - ax
    abz = bz - az
    ab_len_sq = abx * abx + abz * abz
    if ab_len_sq < 1e-12:
        dx = px - ax
        dz = pz - az
        return dx * dx + dz * dz, 0.0, ax, az
    t = ((px - ax) * abx + (pz - az) * abz) / ab_len_sq
    if t < 0.0:
        t = 0.0
    elif t > 1.0:
        t = 1.0
    qx = ax + t * abx
    qz = az + t * abz
    dx = px - qx
    dz = pz - qz
    return dx * dx + dz * dz, t, qx, qz


def _stitch_ways_sequential(
    way_ids: list[int],
    ways_by_id: dict[int, dict[str, Any]],
    first_stop_nid: int | None,
) -> tuple[list[tuple[int, bool]], int]:
    """Stitch ordered OSM ways end-to-end. Returns ([(node_id, is_bridge), ...], break_count)."""
    valid_ways = [ways_by_id[wid] for wid in way_ids if wid in ways_by_id and len(ways_by_id[wid].get("nodes", [])) >= 2]
    if not valid_ways:
        return [], 0

    def orient_pair_first(w0: dict[str, Any], w1: dict[str, Any] | None) -> list[int]:
        n0 = list(w0["nodes"])
        if w1 is None:
            if first_stop_nid is not None and n0[-1] == first_stop_nid and n0[0] != first_stop_nid:
                return list(reversed(n0))
            return n0
        ends1 = {w1["nodes"][0], w1["nodes"][-1]}
        start_match = n0[0] in ends1
        end_match = n0[-1] in ends1
        if end_match and not start_match:
            return n0
        if start_match and not end_match:
            return list(reversed(n0))
        if start_match and end_match and first_stop_nid is not None:
            if n0[-1] == first_stop_nid:
                return list(reversed(n0))
        return n0

    seq: list[tuple[int, bool]] = []
    breaks = 0

    first_nodes = orient_pair_first(valid_ways[0], valid_ways[1] if len(valid_ways) > 1 else None)
    first_bridge = _is_bridge_way(valid_ways[0].get("tags", {}))
    for nid in first_nodes:
        seq.append((nid, first_bridge))

    for idx in range(1, len(valid_ways)):
        w = valid_ways[idx]
        wnodes = list(w["nodes"])
        wbridge = _is_bridge_way(w.get("tags", {}))
        prev_nid = seq[-1][0]

        if wnodes[0] == prev_nid:
            oriented = wnodes
        elif wnodes[-1] == prev_nid:
            oriented = list(reversed(wnodes))
        else:
            breaks += 1
            oriented = wnodes

        for k, nid in enumerate(oriented):
            if k == 0 and nid == seq[-1][0]:
                # Merge junction vertex preserving bridge if either incident way is elevated
                seq[-1] = (nid, seq[-1][1] or wbridge)
            else:
                seq.append((nid, wbridge))

    return seq, breaks


def _stitch_ways_graph_fallback(
    way_ids: list[int],
    ways_by_id: dict[int, dict[str, Any]],
    nodes_by_id: dict[int, dict[str, Any]],
    first_stop_xy: tuple[float, float] | None,
) -> tuple[list[tuple[int, bool]], int]:
    """Graph-based endpoint trail stitching fallback when OSM member ways are out of order."""
    valid_ways = [ways_by_id[wid] for wid in way_ids if wid in ways_by_id and len(ways_by_id[wid].get("nodes", [])) >= 2]
    if not valid_ways:
        return [], 0

    adj: dict[int, list[int]] = defaultdict(list)
    for i, w in enumerate(valid_ways):
        a, b = w["nodes"][0], w["nodes"][-1]
        adj[a].append(i)
        if b != a:
            adj[b].append(i)

    # Pick start way: degree-1 endpoint nearest first_stop_xy, else way nearest first_stop_xy
    start_idx = 0
    start_rev = False
    if first_stop_xy is not None:
        fx, fz = first_stop_xy
        best_score: tuple[int, float] = (2, float("inf"))
        for i, w in enumerate(valid_ways):
            for rev, end_nid in ((False, w["nodes"][0]), (True, w["nodes"][-1])):
                n = nodes_by_id.get(end_nid)
                if n is None:
                    continue
                x, z = latlon_to_enu(n["lat"], n["lon"])
                d = math.hypot(x - fx, z - fz)
                deg_rank = 0 if len(adj[end_nid]) == 1 else 1
                if (deg_rank, d) < best_score:
                    best_score = (deg_rank, d)
                    start_idx = i
                    start_rev = rev

    used = [False] * len(valid_ways)
    seq: list[tuple[int, bool]] = []
    breaks = 0

    cur_idx = start_idx
    cur_rev = start_rev
    while True:
        used[cur_idx] = True
        w = valid_ways[cur_idx]
        wnodes = list(reversed(w["nodes"])) if cur_rev else list(w["nodes"])
        wbridge = _is_bridge_way(w.get("tags", {}))
        for k, nid in enumerate(wnodes):
            if seq and k == 0 and nid == seq[-1][0]:
                seq[-1] = (nid, seq[-1][1] or wbridge)
            else:
                seq.append((nid, wbridge))

        tail = seq[-1][0]
        next_candidates = [i for i in adj[tail] if not used[i]]
        if next_candidates:
            nxt = next_candidates[0]
            cur_idx = nxt
            cur_rev = valid_ways[nxt]["nodes"][-1] == tail and valid_ways[nxt]["nodes"][0] != tail
            continue

        remaining = [i for i, u in enumerate(used) if not u]
        if not remaining:
            break
        breaks += 1
        # Jump to nearest unused way endpoint
        tn = nodes_by_id.get(tail)
        tx, tz = latlon_to_enu(tn["lat"], tn["lon"]) if tn else (0.0, 0.0)
        best_nxt = (float("inf"), remaining[0], False)
        for i in remaining:
            for rev, end_nid in ((False, valid_ways[i]["nodes"][0]), (True, valid_ways[i]["nodes"][-1])):
                en = nodes_by_id.get(end_nid)
                if en is None:
                    continue
                ex, ez = latlon_to_enu(en["lat"], en["lon"])
                d = math.hypot(ex - tx, ez - tz)
                if d < best_nxt[0]:
                    best_nxt = (d, i, rev)
        _, cur_idx, cur_rev = best_nxt

    return seq, breaks


def _build_polyline_points(
    seq: list[tuple[int, bool]], nodes_by_id: dict[int, dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[int]]:
    """Build enriched polyline vertices with ENU coordinates and cumulative distance."""
    pts: list[dict[str, Any]] = []
    nids: list[int] = []
    cum = 0.0
    for nid, is_bridge in seq:
        n = nodes_by_id.get(nid)
        if n is None:
            continue
        x, z = latlon_to_enu(n["lat"], n["lon"])
        if pts:
            step = math.hypot(x - pts[-1]["x"], z - pts[-1]["z"])
            if step < 1e-4 and nid == nids[-1]:
                if is_bridge:
                    pts[-1]["isBridge"] = True
                continue
            cum += step
        pts.append({"x": x, "z": z, "dist": cum, "isBridge": is_bridge})
        nids.append(nid)
    return pts, nids


def _densify_polyline(pts: list[dict[str, Any]], max_step: float = 25.0) -> list[dict[str, Any]]:
    """Subdivide polyline segments longer than max_step meters for smooth terrain/bridge sampling."""
    if len(pts) < 2:
        return pts
    out: list[dict[str, Any]] = [pts[0]]
    for i in range(len(pts) - 1):
        a = pts[i]
        b = pts[i + 1]
        seg_len = b["dist"] - a["dist"]
        if seg_len > max_step:
            n_sub = math.ceil(seg_len / max_step)
            is_br = bool(a["isBridge"] and b["isBridge"])
            for k in range(1, n_sub):
                t = k / n_sub
                out.append({
                    "x": a["x"] + (b["x"] - a["x"]) * t,
                    "z": a["z"] + (b["z"] - a["z"]) * t,
                    "dist": a["dist"] + seg_len * t,
                    "isBridge": is_br,
                })
        out.append(b)
    return out


def _densify_track_pts(tpts: list[list[float]], max_step: float = 25.0) -> list[list[float]]:
    """Subdivide [x, z] track way segments longer than max_step meters."""
    if len(tpts) < 2:
        return tpts
    out: list[list[float]] = [tpts[0]]
    for i in range(len(tpts) - 1):
        ax, az = tpts[i]
        bx, bz = tpts[i + 1]
        seg_len = math.hypot(bx - ax, bz - az)
        if seg_len > max_step:
            n_sub = math.ceil(seg_len / max_step)
            for k in range(1, n_sub):
                t = k / n_sub
                out.append([round(ax + (bx - ax) * t, 2), round(az + (bz - az) * t, 2)])
        out.append(tpts[i + 1])
    return out


def _tangent_angle_at_dist(pts: list[dict[str, Any]], target_dist: float) -> float:
    """Compute local tangent angle atan2(dz, dx) at cumulative distance target_dist."""
    if len(pts) < 2:
        return 0.0
    idx = 0
    while idx < len(pts) - 2 and pts[idx + 1]["dist"] < target_dist:
        idx += 1
    # Use a small symmetric window around target_dist for smooth orientation at curved stops
    i0 = max(0, idx - 1)
    i1 = min(len(pts) - 1, idx + 2)
    dx = pts[i1]["x"] - pts[i0]["x"]
    dz = pts[i1]["z"] - pts[i0]["z"]
    if dx * dx + dz * dz < 1e-8:
        dx = pts[idx + 1]["x"] - pts[idx]["x"]
        dz = pts[idx + 1]["z"] - pts[idx]["z"]
    return math.atan2(dz, dx)


def _project_point_onto_polyline(
    pts: list[dict[str, Any]],
    px: float,
    pz: float,
    min_dist: float = 0.0,
) -> tuple[float, float, float, float, bool]:
    """Project (px, pz) onto polyline starting at min_dist. Returns (dist, perp_dist, qx, qz, is_bridge)."""
    best = (float("inf"), 0.0, pts[0]["x"], pts[0]["z"], pts[0]["isBridge"])
    for i in range(len(pts) - 1):
        a = pts[i]
        b = pts[i + 1]
        if b["dist"] < min_dist - 1e-3:
            continue
        dsq, t, qx, qz = _dist_sq_pt_seg(px, pz, a["x"], a["z"], b["x"], b["z"])
        d_along = a["dist"] + t * (b["dist"] - a["dist"])
        if d_along < min_dist - 1e-3:
            continue
        if dsq < best[0]:
            is_br = bool(a["isBridge"] and b["isBridge"]) if (0.05 < t < 0.95) else bool(a["isBridge"] if t <= 0.5 else b["isBridge"])
            best = (dsq, d_along, qx, qz, is_br)
    return best[1], math.sqrt(best[0]), best[2], best[3], best[4]


def _find_best_node_dist(
    nids: list[int],
    pts: list[dict[str, Any]],
    target_nid: int,
    min_dist: float = 0.0,
) -> tuple[int, float] | None:
    for idx, nid in enumerate(nids):
        if nid == target_nid and pts[idx]["dist"] >= min_dist - 1e-3:
            return idx, pts[idx]["dist"]
    return None


def _match_canonical_station(
    stations_list: list[dict[str, Any]],
    sx: float,
    sz: float,
    hint_tags: dict[str, str],
) -> tuple[dict[str, Any], float]:
    hint_en = (hint_tags.get("name:en") or "").strip().lower()
    hint_zh = (hint_tags.get("name:zh") or "").strip()

    if hint_en or hint_zh:
        exact_matches: list[tuple[float, dict[str, Any]]] = []
        for st in stations_list:
            d = math.hypot(st["x"] - sx, st["z"] - sz)
            if d < 350.0:
                if (hint_en and st["nameEn"].lower() == hint_en) or (hint_zh and st["nameZh"] == hint_zh):
                    exact_matches.append((d, st))
        if exact_matches:
            exact_matches.sort(key=lambda item: item[0])
            return exact_matches[0][1], exact_matches[0][0]

    best_st = stations_list[0]
    best_d = float("inf")
    for st in stations_list:
        d = math.hypot(st["x"] - sx, st["z"] - sz)
        if d < best_d:
            best_d = d
            best_st = st
    return best_st, best_d


def build_lrt_routes() -> dict[str, Any]:
    print("=== [2/3] Building HK Light Rail 11 Main Routes & 68 Stations ===")

    ref_clauses = "\n  ".join(
        f'relation["route"="light_rail"]["ref"="{r}"]({SOUTH},{WEST},{NORTH},{EAST});'
        for r in MAIN_ROUTES
    )
    routes_query = f"""
[out:json][timeout:120];
(
  {ref_clauses}
)->.rels;
.rels out body;
way(r.rels)->.rways;
.rways out body;
node(w.rways)->.wnodes;
.wnodes out body;
node(r.rels)->.rnodes;
.rnodes out body;
"""
    infra_query = f"""
[out:json][timeout:120];
(
  node["railway"="station"]["station"="light_rail"]({SOUTH},{WEST},{NORTH},{EAST});
  node["railway"="level_crossing"]({SOUTH},{WEST},{NORTH},{EAST});
  node["railway"="tram_level_crossing"]({SOUTH},{WEST},{NORTH},{EAST});
  way["railway"="light_rail"]({SOUTH},{WEST},{NORTH},{EAST});
);
out body;
>;
out skel qt;
"""
    routes_raw = fetch_overpass(routes_query, "lrt_routes_raw", timeout=150)
    infra_raw = fetch_overpass(infra_query, "lrt_infra_raw", timeout=150)

    nodes_by_id: dict[int, dict[str, Any]] = {}
    ways_by_id: dict[int, dict[str, Any]] = {}
    rels_by_ref: dict[str, list[dict[str, Any]]] = defaultdict(list)

    # Merge infra first, then routes so tagged nodes/ways override skel entries
    for source in (infra_raw["elements"], routes_raw["elements"]):
        for el in source:
            etype = el["type"]
            eid = el["id"]
            if etype == "node":
                prev = nodes_by_id.get(eid)
                if prev is None or ("tags" in el and "tags" not in prev):
                    nodes_by_id[eid] = el
                elif prev is not None and "tags" in el:
                    merged_tags = dict(prev.get("tags", {}))
                    merged_tags.update(el["tags"])
                    prev["tags"] = merged_tags
            elif etype == "way":
                prev = ways_by_id.get(eid)
                if prev is None or ("tags" in el and "tags" not in prev):
                    ways_by_id[eid] = el
                elif prev is not None and "tags" in el:
                    merged_tags = dict(prev.get("tags", {}))
                    merged_tags.update(el["tags"])
                    prev["tags"] = merged_tags

    for el in routes_raw["elements"]:
        if el["type"] == "relation":
            ref = el.get("tags", {}).get("ref", "")
            if ref in MAIN_ROUTES:
                rels_by_ref[ref].append(el)

    # Build canonical 68 stations
    stations_by_ref: dict[str, dict[str, Any]] = {}
    for el in infra_raw["elements"]:
        if el["type"] != "node":
            continue
        t = el.get("tags", {})
        if t.get("railway") != "station" or t.get("station") != "light_rail":
            continue
        ref = (t.get("ref") or "").strip()
        if not ref or ref in EXCLUDED_STATION_REFS:
            continue
        x, z = latlon_to_enu(el["lat"], el["lon"])
        fallback_zh, fallback_en = _split_bilingual_name(t.get("name", ""))
        name_zh = (t.get("name:zh") or fallback_zh).strip()
        name_en = (t.get("name:en") or fallback_en).strip()

        if ref in PODIUM_TERMINUS_REFS:
            arch = "podium_terminus"
        elif ref in ELEVATED_REFS:
            arch = "elevated"
        elif ref in TSW_MODERN_REFS:
            arch = "tsw_modern"
        elif ref in COMPACT_RURAL_REFS:
            arch = "compact_rural"
        else:
            arch = "ground_classic"

        st_obj: dict[str, Any] = {
            "ref": ref,
            "id": el["id"],
            "nameZh": name_zh,
            "nameEn": name_en,
            "lat": round(el["lat"], 6),
            "lon": round(el["lon"], 6),
            "x": round(x, 2),
            "z": round(z, 2),
            "angle": 0.0,
            "fareZone": t.get("fare_zone", ""),
            "archType": arch,
            "isElevated": ref in ELEVATED_REFS,
            "routes": [],
            "platforms": [],
        }
        old_zh = t.get("old_name:zh")
        old_en = t.get("old_name:en")
        if old_zh:
            st_obj["oldNameZh"] = old_zh
        if old_en:
            st_obj["oldNameEn"] = old_en
        stations_by_ref[ref] = st_obj

    stations_list = [stations_by_ref[k] for k in sorted(stations_by_ref.keys())]
    print(f"  Canonical passenger stations loaded: {len(stations_list)}")

    # Collect all level crossing nodes
    crossing_nodes: dict[int, tuple[float, float]] = {}
    for nid, n in nodes_by_id.items():
        rw = n.get("tags", {}).get("railway", "")
        if rw in ("level_crossing", "tram_level_crossing"):
            crossing_nodes[nid] = latlon_to_enu(n["lat"], n["lon"])
    print(f"  Level crossing nodes found: {len(crossing_nodes)}")

    # Helper trackers for station aggregation
    station_routes: dict[str, set[str]] = defaultdict(set)
    station_angles: dict[str, list[float]] = defaultdict(list)
    station_elevated: dict[str, bool] = defaultdict(bool)
    station_platforms: dict[str, list[dict[str, Any]]] = defaultdict(list)

    routes_out: list[dict[str, Any]] = []
    global_crossings: list[dict[str, Any]] = []

    for ref in MAIN_ROUTES:
        rels = sorted(rels_by_ref.get(ref, []), key=lambda r: r["id"])
        is_circular = ref in CIRCULAR_ROUTES
        if not rels:
            raise RuntimeError(f"Missing OSM relation(s) for main route {ref}")

        directions_out: list[dict[str, Any]] = []
        for rel in rels:
            rt = rel.get("tags", {})
            way_ids = [
                m["ref"]
                for m in rel.get("members", [])
                if m["type"] == "way" and m.get("role", "") in ("", "forward", "backward")
            ]

            # Pair stop & platform members in declared order (handling platform-only entries)
            stop_entries: list[dict[str, Any]] = []
            pending_stop: dict[str, Any] | None = None
            for m in rel.get("members", []):
                role = m.get("role", "")
                if "stop" in role and m["type"] == "node":
                    if pending_stop is not None:
                        stop_entries.append({"stop": pending_stop, "platform": None})
                    pending_stop = m
                elif "platform" in role and m["type"] == "way":
                    if pending_stop is not None:
                        stop_entries.append({"stop": pending_stop, "platform": m})
                        pending_stop = None
                    else:
                        # Platform without preceding stop node (e.g., 614P rel 5955256 final way 160262047)
                        stop_entries.append({"stop": None, "platform": m})
            if pending_stop is not None:
                stop_entries.append({"stop": pending_stop, "platform": None})

            first_stop_nid = stop_entries[0]["stop"]["ref"] if (stop_entries and stop_entries[0]["stop"]) else None
            first_stop_xy = None
            if first_stop_nid is not None and first_stop_nid in nodes_by_id:
                fn = nodes_by_id[first_stop_nid]
                first_stop_xy = latlon_to_enu(fn["lat"], fn["lon"])
            elif stop_entries and stop_entries[0]["platform"]:
                pw = ways_by_id.get(stop_entries[0]["platform"]["ref"])
                if pw:
                    first_stop_xy = _way_centroid_enu(pw, nodes_by_id)

            seq, breaks = _stitch_ways_sequential(way_ids, ways_by_id, first_stop_nid)
            stitch_method = "sequential"
            if breaks > 0:
                seq_g, breaks_g = _stitch_ways_graph_fallback(way_ids, ways_by_id, nodes_by_id, first_stop_xy)
                if breaks_g < breaks:
                    seq, breaks = seq_g, breaks_g
                    stitch_method = "graph_fallback"

            if not seq:
                raise RuntimeError(f"Route {ref} rel {rel['id']} stitched to empty polyline")

            # Circular routes: rotate closed loop so index 0 is the first stop node (Tin Shui Wai)
            if is_circular:
                if seq[0][0] != seq[-1][0]:
                    # Check if close in ENU
                    n0 = nodes_by_id[seq[0][0]]
                    n1 = nodes_by_id[seq[-1][0]]
                    p0 = latlon_to_enu(n0["lat"], n0["lon"])
                    p1 = latlon_to_enu(n1["lat"], n1["lon"])
                    gap = math.hypot(p0[0] - p1[0], p0[1] - p1[1])
                    if gap < 5.0:
                        seq.append(seq[0])
                if seq[0][0] == seq[-1][0]:
                    core = seq[:-1]
                    rot_idx = None
                    if first_stop_nid is not None:
                        for i, (nid, _) in enumerate(core):
                            if nid == first_stop_nid:
                                rot_idx = i
                                break
                    if rot_idx is None and first_stop_xy is not None:
                        best_d = float("inf")
                        for i, (nid, _) in enumerate(core):
                            n = nodes_by_id.get(nid)
                            if n is None:
                                continue
                            nx, nz = latlon_to_enu(n["lat"], n["lon"])
                            d = math.hypot(nx - first_stop_xy[0], nz - first_stop_xy[1])
                            if d < best_d:
                                best_d = d
                                rot_idx = i
                    if rot_idx is not None:
                        core = core[rot_idx:] + core[:rot_idx]
                        seq = core + [core[0]]

            pts, nids = _build_polyline_points(seq, nodes_by_id)

            # Resolve each stop entry to a canonical station + raw coordinate
            resolved_entries: list[dict[str, Any]] = []
            for entry in stop_entries:
                sm = entry["stop"]
                pm = entry["platform"]
                s_nid = sm["ref"] if sm else None
                sn = nodes_by_id.get(s_nid) if s_nid is not None else None
                pw = ways_by_id.get(pm["ref"]) if pm else None
                plat_xy = _way_centroid_enu(pw, nodes_by_id) if pw else None

                if sn is not None:
                    sx, sz = latlon_to_enu(sn["lat"], sn["lon"])
                    hint_tags = dict(sn.get("tags", {}))
                elif plat_xy is not None:
                    sx, sz = plat_xy
                    hint_tags = dict(pw.get("tags", {})) if pw else {}
                else:
                    continue

                if not hint_tags.get("name:en") and pw:
                    ptags = pw.get("tags", {})
                    if ptags.get("name:en"):
                        hint_tags["name:en"] = ptags["name:en"]
                    if ptags.get("name:zh"):
                        hint_tags["name:zh"] = ptags["name:zh"]

                canon, match_d = _match_canonical_station(stations_list, sx, sz, hint_tags)
                if match_d > 250.0:
                    raise RuntimeError(
                        f"Route {ref} rel {rel['id']} stop ({sx:.1f}, {sz:.1f}) "
                        f"too far from nearest station {canon['ref']} {canon['nameEn']} ({match_d:.1f}m)"
                    )

                # If this was a platform-only entry duplicating the previous stop's station, attach platform and skip dup
                if sn is None and resolved_entries and resolved_entries[-1]["canon"]["ref"] == canon["ref"]:
                    if resolved_entries[-1]["platXY"] is None and plat_xy is not None:
                        resolved_entries[-1]["platXY"] = plat_xy
                    continue

                resolved_entries.append({
                    "canon": canon,
                    "stopNid": s_nid,
                    "sx": sx,
                    "sz": sz,
                    "platXY": plat_xy,
                })

            # Detect reversed polyline orientation using unrestricted projections along route
            raw_dists: list[float] = []
            for idx_e, re_item in enumerate(resolved_entries):
                if is_circular and idx_e == 0:
                    raw_dists.append(0.0)
                    continue
                if is_circular and idx_e == len(resolved_entries) - 1 and re_item["canon"]["ref"] == resolved_entries[0]["canon"]["ref"]:
                    raw_dists.append(pts[-1]["dist"])
                    continue
                found = _find_best_node_dist(nids, pts, re_item["stopNid"], 0.0) if re_item["stopNid"] is not None else None
                if found is not None:
                    raw_dists.append(found[1])
                else:
                    pd, _, _, _, _ = _project_point_onto_polyline(pts, re_item["sx"], re_item["sz"], 0.0)
                    raw_dists.append(pd)

            inc = sum(1 for i in range(len(raw_dists) - 1) if raw_dists[i + 1] > raw_dists[i])
            dec = sum(1 for i in range(len(raw_dists) - 1) if raw_dists[i + 1] < raw_dists[i])
            if dec > inc:
                seq = list(reversed(seq))
                pts, nids = _build_polyline_points(seq, nodes_by_id)

            # Final monotonic forward projection of stops
            stops_out: list[dict[str, Any]] = []
            prev_dist = 0.0
            total_len = pts[-1]["dist"]
            for idx_e, re_item in enumerate(resolved_entries):
                canon = re_item["canon"]
                if is_circular and idx_e == 0:
                    d_along = 0.0
                    qx, qz = pts[0]["x"], pts[0]["z"]
                    is_elev = bool(pts[0]["isBridge"])
                elif is_circular and idx_e == len(resolved_entries) - 1 and canon["ref"] == resolved_entries[0]["canon"]["ref"]:
                    d_along = total_len
                    qx, qz = pts[-1]["x"], pts[-1]["z"]
                    is_elev = bool(pts[-1]["isBridge"])
                else:
                    search_from = max(0.0, prev_dist - 15.0)
                    found = (
                        _find_best_node_dist(nids, pts, re_item["stopNid"], search_from)
                        if re_item["stopNid"] is not None
                        else None
                    )
                    if found is not None:
                        vidx, d_along = found
                        qx, qz = pts[vidx]["x"], pts[vidx]["z"]
                        is_elev = bool(pts[vidx]["isBridge"])
                    else:
                        d_along, _, qx, qz, is_elev = _project_point_onto_polyline(
                            pts, re_item["sx"], re_item["sz"], search_from
                        )

                angle = _tangent_angle_at_dist(pts, d_along)
                tx, tz = math.cos(angle), math.sin(angle)
                plat_side = "left"
                plat_xy = re_item["platXY"]
                if plat_xy is not None:
                    vx = plat_xy[0] - qx
                    vz = plat_xy[1] - qz
                    # In Three.js Y-up (X=East, Z=South), forward=(tx, 0, tz), left=(-tz, 0, tx)?
                    # cross((tx,0,tz), (vx,0,vz)).y = tz*vx - tx*vz = -(tx*vz - tz*vx)
                    # Let's define screen-right in (x,z) as (-tz, tx):
                    right_dot = (-tz) * vx + tx * vz
                    plat_side = "right" if right_dot >= 0.0 else "left"

                stop_obj = {
                    "stationRef": canon["ref"],
                    "nameZh": canon["nameZh"],
                    "nameEn": canon["nameEn"],
                    "dist": round(d_along, 2),
                    "x": round(qx, 2),
                    "z": round(qz, 2),
                    "angle": round(angle, 5),
                    "platformSide": plat_side,
                    "isElevated": is_elev,
                }
                stops_out.append(stop_obj)
                prev_dist = d_along

                # Aggregate station metadata
                sref = canon["ref"]
                station_routes[sref].add(ref)
                station_angles[sref].append(angle)
                if is_elev:
                    station_elevated[sref] = True

                px_store, pz_store = plat_xy if plat_xy is not None else (qx, qz)
                existing_plats = station_platforms[sref]
                if not any(math.hypot(p["x"] - px_store, p["z"] - pz_store) < 10.0 for p in existing_plats):
                    existing_plats.append({
                        "x": round(px_store, 2),
                        "z": round(pz_store, 2),
                        "angle": round(angle, 5),
                        "isElevated": is_elev,
                        "side": plat_side,
                    })

            # Collect crossings along this direction (direct nodes + within 6m, deduped within 12m along dist)
            dir_crossings: list[dict[str, Any]] = []
            nid_seen: set[int] = set()
            for idx_v, nid in enumerate(nids):
                if nid in crossing_nodes and nid not in nid_seen:
                    nid_seen.add(nid)
                    p = pts[idx_v]
                    ang = _tangent_angle_at_dist(pts, p["dist"])
                    dir_crossings.append({
                        "id": nid,
                        "x": round(p["x"], 2),
                        "z": round(p["z"], 2),
                        "dist": round(p["dist"], 2),
                        "angle": round(ang, 5),
                    })
            # Check remaining crossing nodes within 6m of path (skipping duplicates)
            for cid, (cx, cz) in crossing_nodes.items():
                if cid in nid_seen:
                    continue
                d_along, perp, _, _, _ = _project_point_onto_polyline(pts, cx, cz, 0.0)
                if perp <= 6.0:
                    nid_seen.add(cid)
                    ang = _tangent_angle_at_dist(pts, d_along)
                    dir_crossings.append({
                        "id": cid,
                        "x": round(cx, 2),
                        "z": round(cz, 2),
                        "dist": round(d_along, 2),
                        "angle": round(ang, 5),
                    })
            dir_crossings.sort(key=lambda c: c["dist"])
            dedup_crossings: list[dict[str, Any]] = []
            for c in dir_crossings:
                if not dedup_crossings or abs(c["dist"] - dedup_crossings[-1]["dist"]) >= 12.0:
                    dedup_crossings.append(c)

            for c in dedup_crossings:
                if not any(math.hypot(gc["x"] - c["x"], gc["z"] - c["z"]) < 10.0 for gc in global_crossings):
                    global_crossings.append({
                        "id": c["id"],
                        "x": c["x"],
                        "z": c["z"],
                        "angle": c["angle"],
                    })

            # Compute raw route stats prior to densification
            raw_max_seg_jump = 0.0
            for i in range(1, len(pts)):
                seg = pts[i]["dist"] - pts[i - 1]["dist"]
                if seg > raw_max_seg_jump:
                    raw_max_seg_jump = seg

            # Densify long straight OSM segments (e.g., 457m section between Tuen Mun Hospital & Affluence)
            dense_pts = _densify_polyline(pts, max_step=25.0)
            max_seg_jump = 0.0
            bridge_verts = 0
            for i in range(len(dense_pts)):
                if dense_pts[i]["isBridge"]:
                    bridge_verts += 1
                if i > 0:
                    seg = dense_pts[i]["dist"] - dense_pts[i - 1]["dist"]
                    if seg > max_seg_jump:
                        max_seg_jump = seg

            from_raw = rt.get("from") or (stops_out[0]["nameZh"] + " " + stops_out[0]["nameEn"])
            to_raw = rt.get("to") or (stops_out[-1]["nameZh"] + " " + stops_out[-1]["nameEn"])
            from_zh, from_en = _split_bilingual_name(from_raw)
            to_zh, to_en = _split_bilingual_name(to_raw)

            rounded_pts = [
                {"x": round(p["x"], 2), "z": round(p["z"], 2), "dist": round(p["dist"], 2), "isBridge": bool(p["isBridge"])}
                for p in dense_pts
            ]

            directions_out.append({
                "relationId": rel["id"],
                "from": from_raw,
                "to": to_raw,
                "fromZh": from_zh,
                "fromEn": from_en,
                "toZh": to_zh,
                "toEn": to_en,
                "isCircular": is_circular,
                "totalLength": round(total_len, 2),
                "stitchMethod": stitch_method,
                "stitchBreaks": breaks,
                "rawMaxSegmentJump": round(raw_max_seg_jump, 2),
                "maxSegmentJump": round(max_seg_jump, 2),
                "bridgeVertexCount": bridge_verts,
                "points": rounded_pts,
                "stops": stops_out,
                "crossings": dedup_crossings,
            })

        routes_out.append({
            "ref": ref,
            "name": f"輕鐵 {ref} 綫 Light Rail {ref}",
            "color": ROUTE_COLORS.get(ref, "#888888"),
            "isCircular": is_circular,
            "directions": directions_out,
        })

    # Finalize canonical station metadata
    for st in stations_list:
        sref = st["ref"]
        st["routes"] = sorted(station_routes.get(sref, set()))
        angs = station_angles.get(sref, [])
        if angs:
            # Circular mean of doubled angle (line orientation mod pi) or primary angle
            st["angle"] = round(angs[0], 5)
        if station_elevated.get(sref):
            st["isElevated"] = True
            if st["archType"] != "podium_terminus":
                st["archType"] = "elevated"
        st["platforms"] = station_platforms.get(sref, [])

    # Export all unique railway=light_rail ways for terrain flattening & intersecting tracks
    all_tracks: list[dict[str, Any]] = []
    for wid, w in sorted(ways_by_id.items()):
        t = w.get("tags", {})
        if t.get("railway") != "light_rail":
            continue
        tpts: list[list[float]] = []
        for nid in w.get("nodes", []):
            n = nodes_by_id.get(nid)
            if n is None:
                continue
            x, z = latlon_to_enu(n["lat"], n["lon"])
            tpts.append([round(x, 2), round(z, 2)])
        if len(tpts) >= 2:
            all_tracks.append({
                "id": wid,
                "isBridge": _is_bridge_way(t),
                "layer": _parse_layer(t),
                "pts": _densify_track_pts(tpts, max_step=25.0),
            })

    payload: dict[str, Any] = {
        "origin": {"lat": ORIGIN_LAT, "lon": ORIGIN_LON, "name": "Siu Hong Station"},
        "angleConvention": "atan2(dz, dx); unit tangent = (cos(angle), sin(angle))",
        "routeCount": len(routes_out),
        "directionCount": sum(len(r["directions"]) for r in routes_out),
        "stationCount": len(stations_list),
        "crossingCount": len(global_crossings),
        "trackWayCount": len(all_tracks),
        "routes": routes_out,
        "stations": stations_list,
        "crossings": global_crossings,
        "allTracks": all_tracks,
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = OUT_PATH.with_suffix(".tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_path, OUT_PATH)

    print(
        f"  Wrote {OUT_PATH.name} ({OUT_PATH.stat().st_size / 1024:.1f} KB): "
        f"{payload['routeCount']} routes, {payload['directionCount']} directions, "
        f"{payload['stationCount']} stations, {payload['trackWayCount']} track ways, "
        f"{payload['crossingCount']} unique crossings"
    )
    return payload


if __name__ == "__main__":
    build_lrt_routes()
