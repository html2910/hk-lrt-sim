"""Run the complete data preprocessing and verification pipeline.

The surveyed buildings, ground and photographs come from the Lands Department and are built separately,
after this script (needs numpy; the first step downloads about 16 GB and can be stopped and resumed):

    python fetch_landsd_models.py CACHE terrain
    python fetch_landsd_models.py CACHE buildings
    python fetch_landsd_models.py CACHE infrastructure
    python build_landsd_terrain.py CACHE Whole_HK_DTM_5m.asc
    python build_landsd_city.py CACHE
"""

from __future__ import annotations

import time

from build_chunks import build_chunks
from build_lrt_routes import build_lrt_routes
from build_terrain import build_terrain
from verify_data import verify_all


def main() -> int:
    t0 = time.monotonic()
    build_terrain()
    build_lrt_routes()
    build_chunks()
    rc = verify_all()
    print(f"Total pipeline elapsed: {time.monotonic() - t0:.1f}s")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
