"""Validate all Milestone 1 static data outputs and print a structured verification report."""

from __future__ import annotations

import array
import json
import math
import pathlib
import sys
from collections import Counter

from geo_utils import BBOX_ENU, latlon_to_enu

PIPELINE_DIR = pathlib.Path(__file__).resolve().parent
PROJECT_DIR = PIPELINE_DIR.parent
DATA_DIR = PROJECT_DIR / "public" / "data"

EXPECTED_ROUTES = {"505", "507", "610", "614", "614P", "615", "615P", "705", "706", "751", "761P"}
CIRCULAR_ROUTES = {"705", "706"}
VALID_ARCH_TYPES = {"ground_classic", "tsw_modern", "elevated", "podium_terminus", "compact_rural"}
VALID_BUILDING_CATS = {"village", "industrial", "commercial_estate", "public_housing"}


def _sample_height(heights: array.array, meta: dict, x: float, z: float) -> float:
    cols = meta["cols"]
    rows = meta["rows"]
    min_x = meta["minX"]
    min_z = meta["minZ"]
    cell_x = meta["cellSizeX"]
    cell_z = meta["cellSizeZ"]
    fx = min(max((x - min_x) / cell_x, 0.0), cols - 1.0001)
    fz = min(max((z - min_z) / cell_z, 0.0), rows - 1.0001)
    ix = int(fx)
    iz = int(fz)
    dx = fx - ix
    dz = fz - iz
    h00 = heights[iz * cols + ix]
    h10 = heights[iz * cols + ix + 1]
    h01 = heights[(iz + 1) * cols + ix]
    h11 = heights[(iz + 1) * cols + ix + 1]
    h0 = h00 + (h10 - h00) * dx
    h1 = h01 + (h11 - h01) * dx
    return h0 + (h1 - h0) * dz


def _dir_size_bytes(path: pathlib.Path) -> int:
    total = 0
    for p in path.rglob("*"):
        if p.is_file():
            total += p.stat().st_size
    return total


def verify_all() -> int:
    errors: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            errors.append(msg)
            print(f"  [FAIL] {msg}")

    print("\n================ MILESTONE 1 VERIFICATION REPORT ================")

    # --- 1. Terrain ---
    print("\n[1] Terrain Heightmap (terrain_heightmap.bin + terrain_meta.json)")
    meta_path = DATA_DIR / "terrain_meta.json"
    bin_path = DATA_DIR / "terrain_heightmap.bin"
    check(meta_path.is_file(), f"Missing {meta_path}")
    check(bin_path.is_file(), f"Missing {bin_path}")
    if meta_path.is_file() and bin_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        cols, rows = meta["cols"], meta["rows"]
        packed = meta.get("encoding") == "uint16le-cm"  # written by build_landsd_terrain.py
        expected_bytes = cols * rows * (2 if packed else 4)
        actual_bytes = bin_path.stat().st_size
        check(actual_bytes == expected_bytes, f"Heightmap byte size mismatch: {actual_bytes} != {expected_bytes}")

        heights = array.array("H" if packed else "f")
        with bin_path.open("rb") as f:
            heights.frombytes(f.read())
        if sys.byteorder != "little":
            heights.byteswap()
        if packed:
            heights = array.array("f", (h / 100 - meta["heightOffset"] for h in heights))

        bad_vals = sum(1 for h in heights if not math.isfinite(h))
        min_h = min(heights)
        max_h = max(heights)
        check(bad_vals == 0, f"Heightmap contains {bad_vals} NaN/Inf values")
        check(-20.0 <= min_h <= 0.5, f"Heightmap minHeight expected near sea level, got {min_h}")
        check(540.0 <= max_h <= 600.0, f"Heightmap maxHeight expected in [540, 600]m (Castle Peak), got {max_h:.2f}m")
        peak = meta["peakLocation"]
        check(peak["x"] < 0.0, f"Peak expected west of Siu Hong (Castle Peak, x < 0), got x={peak['x']}")

        print(f"  Grid: {cols} x {rows} ({meta['cellSizeX']}m x {meta['cellSizeZ']}m), size: {actual_bytes / 1024:.1f} KB")
        print(f"  Elevation range: {min_h:.2f}m .. {max_h:.2f}m")
        print(f"  Peak (Castle Peak / 青山): {peak['height']:.2f}m ENU=({peak['x']}, {peak['z']})")
        samples = [
            ("Siu Hong (Origin)", 0.0, 0.0),
            ("Tuen Mun Ferry Pier", *latlon_to_enu(22.37256, 113.96648)),
            ("Tin Shui Wai", *latlon_to_enu(22.44940, 114.00604)),
            ("Yuen Long", *latlon_to_enu(22.44565, 114.03464)),
        ]
        for label, sx, sz in samples:
            sh = _sample_height(heights, meta, sx, sz)
            print(f"  Sample [{label}]: ENU=({sx:.1f}, {sz:.1f}) -> {sh:.2f}m")
            check(0.0 <= sh <= 35.0, f"Sample elevation at {label} unrealistic: {sh:.2f}m")

    # --- 2. LRT Network ---
    print("\n[2] HK Light Rail Network (lrt_all_routes.json)")
    lrt_path = DATA_DIR / "lrt_all_routes.json"
    check(lrt_path.is_file(), f"Missing {lrt_path}")
    if lrt_path.is_file():
        lrt = json.loads(lrt_path.read_text(encoding="utf-8"))
        routes = lrt["routes"]
        stations = lrt["stations"]

        found_refs = {r["ref"] for r in routes}
        check(found_refs == EXPECTED_ROUTES, f"Route refs mismatch: got {sorted(found_refs)}, expected {sorted(EXPECTED_ROUTES)}")
        check(len(routes) == 11, f"Expected 11 routes, got {len(routes)}")
        total_dirs = sum(len(r["directions"]) for r in routes)
        check(total_dirs == 20, f"Expected 20 directions, got {total_dirs}")
        check(len(stations) == 68, f"Expected 68 stations, got {len(stations)}")

        print(f"  Routes: {len(routes)}, Directions: {total_dirs}, Stations: {len(stations)}, Track ways: {lrt.get('trackWayCount', 0)}, Unique crossings: {lrt.get('crossingCount', 0)}")
        print(f"  {'Ref':<5} {'Dir':<3} {'Length':>7} {'Stops':>5} {'BridgeV':>7} {'Cross':>5} {'MaxJump':>7} {'Breaks':>6}  From -> To")
        print("  " + "-" * 96)

        for r in routes:
            ref = r["ref"]
            exp_dirs = 1 if ref in CIRCULAR_ROUTES else 2
            check(len(r["directions"]) == exp_dirs, f"Route {ref} expected {exp_dirs} dir(s), got {len(r['directions'])}")
            for di, d in enumerate(r["directions"], start=1):
                breaks = d["stitchBreaks"]
                max_jump = d["maxSegmentJump"]
                length = d["totalLength"]
                stops = d["stops"]
                pts = d["points"]

                check(breaks == 0, f"Route {ref} dir {di} ({d['relationId']}) has {breaks} stitchBreaks")
                check(max_jump <= 30.0, f"Route {ref} dir {di} has abnormal maxSegmentJump={max_jump:.1f}m (> 30m)")
                check(length > 3000.0, f"Route {ref} dir {di} length too short: {length:.1f}m")
                check(len(stops) >= 2, f"Route {ref} dir {di} has < 2 stops")

                for i in range(len(stops) - 1):
                    check(
                        stops[i + 1]["dist"] > stops[i]["dist"],
                        f"Route {ref} dir {di} non-monotonic stop dist: {stops[i]['stationRef']} ({stops[i]['dist']}) -> {stops[i + 1]['stationRef']} ({stops[i + 1]['dist']})",
                    )

                if ref in CIRCULAR_ROUTES:
                    check(stops[0]["stationRef"] == "430", f"Circular route {ref} must start at 430, got {stops[0]['stationRef']}")
                    check(stops[-1]["stationRef"] == "430", f"Circular route {ref} must end at 430, got {stops[-1]['stationRef']}")
                    gap = math.hypot(pts[0]["x"] - pts[-1]["x"], pts[0]["z"] - pts[-1]["z"])
                    check(gap < 1.0, f"Circular route {ref} closure gap too large: {gap:.3f}m")

                print(
                    f"  {ref:<5} {di:<3} {length / 1000.0:>6.2f}k {len(stops):>5} "
                    f"{d['bridgeVertexCount']:>7} {len(d['crossings']):>5} "
                    f"{max_jump:>6.1f}m {breaks:>6}  {d['fromZh']} -> {d['toZh']}"
                )

        arch_counts = Counter()
        for st in stations:
            sref = st["ref"]
            check(bool(st.get("nameZh")), f"Station {sref} missing nameZh")
            check(bool(st.get("nameEn")), f"Station {sref} missing nameEn")
            check(BBOX_ENU["minX"] <= st["x"] <= BBOX_ENU["maxX"], f"Station {sref} x={st['x']} out of bbox")
            check(BBOX_ENU["minZ"] <= st["z"] <= BBOX_ENU["maxZ"], f"Station {sref} z={st['z']} out of bbox")
            check(math.isfinite(st["angle"]), f"Station {sref} non-finite angle")
            check(st["archType"] in VALID_ARCH_TYPES, f"Station {sref} invalid archType={st['archType']}")
            check(len(st.get("routes", [])) >= 1, f"Station {sref} ({st.get('nameZh')}) is not served by any of the 11 main routes")
            arch_counts[st["archType"]] += 1

        print(f"  Station archType breakdown: {dict(sorted(arch_counts.items()))}")

    # --- 3. City Chunks & Water ---
    print("\n[3] City Chunks & Global Water (chunks/ + water_global.json)")
    idx_path = DATA_DIR / "chunks" / "chunks_index.json"
    wg_path = DATA_DIR / "water_global.json"
    check(idx_path.is_file(), f"Missing {idx_path}")
    check(wg_path.is_file(), f"Missing {wg_path}")

    if idx_path.is_file() and wg_path.is_file():
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        total_b = 0
        total_r = 0
        total_ww = 0
        total_wa = 0
        total_cl = 0
        cat_counts = Counter()
        bad_buildings = 0
        seen_building_ids: set[int] = set()
        dup_buildings = 0

        for entry in idx["chunks"]:
            cf = DATA_DIR / "chunks" / entry["file"]
            check(cf.is_file(), f"Missing chunk file {cf}")
            if not cf.is_file():
                continue
            cdata = json.loads(cf.read_text(encoding="utf-8"))
            for b in cdata["buildings"]:
                total_b += 1
                if b["id"] in seen_building_ids:
                    dup_buildings += 1
                seen_building_ids.add(b["id"])
                cat = b.get("cat")
                if cat not in VALID_BUILDING_CATS or len(b.get("pts", [])) < 3 or not (3.0 <= b.get("h", 0) <= 220.0):
                    bad_buildings += 1
                else:
                    cat_counts[cat] += 1
            total_r += len(cdata["roads"])
            total_ww += len(cdata["waterways"])
            total_wa += len(cdata["waterAreas"])
            total_cl += len(cdata["coastlines"])

        wg = json.loads(wg_path.read_text(encoding="utf-8"))
        check(bad_buildings == 0, f"Found {bad_buildings} invalid buildings across chunks")
        check(dup_buildings == 0, f"Found {dup_buildings} duplicate building IDs across chunks")
        check(total_b > 10000, f"Expected > 10,000 buildings, got {total_b}")
        check(set(cat_counts.keys()) == VALID_BUILDING_CATS, f"Missing building categories: {dict(cat_counts)}")
        check(idx["totals"]["roads"] > 3000, f"Expected > 3,000 unique roads, got {idx['totals']['roads']}")
        check(len(wg["waterways"]) > 0, "Expected > 0 global waterways")
        check(len(wg["waterAreas"]) > 0, "Expected > 0 global waterAreas")
        check(len(wg["coastlines"]) > 0, "Expected > 0 global coastlines")

        print(f"  Chunk grid: cx=[{idx['minCx']}..{idx['maxCx']}], cz=[{idx['minCz']}..{idx['maxCz']}] ({idx['chunkCount']} chunks, 500m x 500m)")
        print(f"  Buildings: {total_b} ({bad_buildings} invalid, {dup_buildings} dup) -> {dict(sorted(cat_counts.items()))}")
        print(f"  Unique roads: {idx['totals']['roads']} (chunk segments: {total_r})")
        print(f"  Global water: waterways={len(wg['waterways'])}, waterAreas={len(wg['waterAreas'])}, coastlines={len(wg['coastlines'])}")

    disk_bytes = _dir_size_bytes(DATA_DIR)
    print(f"\n  Total /public/data/ footprint: {disk_bytes / (1024 * 1024):.2f} MB")
    print("=================================================================")

    if errors:
        print(f"VERIFICATION FAILED ({len(errors)} error(s))!")
        return 1

    print("VERIFICATION PASSED — ALL CHECKS ZERO ERRORS!")
    return 0


if __name__ == "__main__":
    raise SystemExit(verify_all())
