import * as THREE from 'three';
import type { RailElevationModel } from '../rail/RailElevationModel';
import type { StationClearanceZone } from '../rail/StationFactory';
import { resolveDataUrl } from '../utils/assetUrl';
import { BuildingTextureSet, type FacadeKind } from './BuildingTextures';
import { buildRoadGeometry, createRoadMaterial, layOutRoads, type RoadPath } from './RoadMesh';
import { createRandom, StreetScenery, type LampSpot, type TreeSpot } from './StreetScenery';
import type { PhotoGround } from './PhotoGround';
import { TerrainSystem } from './TerrainSystem';
import type { BuildingCategory, ChunkData, ChunkIndexEntry, ChunksIndex } from './types';

export interface StreamRadiusOptions {
  loadRadius?: number;
  unloadRadius?: number;
  teleportUnloadRadius?: number;
}

const DEFAULT_LOAD_RADIUS = 1500;
const DEFAULT_UNLOAD_RADIUS = 1750;
const DEFAULT_TELEPORT_UNLOAD_RADIUS = 1550;
const MAX_CONCURRENT_FETCHES = 4;

const CATEGORIES: BuildingCategory[] = ['public_housing', 'commercial_estate', 'village', 'industrial'];
const WALL_KINDS: FacadeKind[] = [...CATEGORIES, 'shops'];
const SHOP_HEIGHT = 4.6;

/** Paint schemes seen on Hong Kong estates, multiplied over the wall texture (linear RGB). */
const WALL_TINTS: Record<BuildingCategory, [number, number, number][]> = {
  public_housing: [[1, 1, 1], [1, 0.9, 0.74], [0.8, 0.93, 0.95], [1, 0.82, 0.74], [0.86, 0.95, 0.8], [0.95, 0.93, 0.86]],
  commercial_estate: [[1, 1, 1], [1, 0.88, 0.76], [0.9, 0.85, 0.8], [0.84, 0.9, 0.98], [0.97, 0.82, 0.76]],
  village: [[1, 1, 1], [1, 0.93, 0.8], [0.95, 0.84, 0.78], [0.86, 0.94, 0.92], [0.8, 0.78, 0.74]],
  industrial: [[1, 1, 1], [0.88, 0.94, 0.9], [0.96, 0.9, 0.8], [0.8, 0.83, 0.88]],
};

/** Marks which 2 m squares of a chunk are taken, so trees keep off buildings and roads. */
class OccupancyMap {
  private readonly cells: Uint8Array;
  private readonly n: number;
  constructor(
    private readonly minX: number,
    private readonly minZ: number,
    size: number,
    private readonly cell = 2,
  ) {
    this.n = Math.ceil(size / cell);
    this.cells = new Uint8Array(this.n * this.n);
  }

  public blockDisc(x: number, z: number, r: number): void {
    const c = this.cell;
    const x0 = Math.max(0, Math.floor((x - r - this.minX) / c));
    const x1 = Math.min(this.n - 1, Math.floor((x + r - this.minX) / c));
    const z0 = Math.max(0, Math.floor((z - r - this.minZ) / c));
    const z1 = Math.min(this.n - 1, Math.floor((z + r - this.minZ) / c));
    for (let iz = z0; iz <= z1; iz++) for (let ix = x0; ix <= x1; ix++) this.cells[iz * this.n + ix] = 1;
  }

  public blockPolygon(poly: [number, number][], margin: number): void {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const len = Math.hypot(poly[i][0] - poly[j][0], poly[i][1] - poly[j][1]);
      const steps = Math.max(1, Math.ceil(len / this.cell));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        this.blockDisc(poly[j][0] + (poly[i][0] - poly[j][0]) * t, poly[j][1] + (poly[i][1] - poly[j][1]) * t, margin);
      }
    }
    // Fill the inside row by row
    const zs = poly.map((p) => p[1]);
    const z0 = Math.max(0, Math.floor((Math.min(...zs) - this.minZ) / this.cell));
    const z1 = Math.min(this.n - 1, Math.floor((Math.max(...zs) - this.minZ) / this.cell));
    for (let iz = z0; iz <= z1; iz++) {
      const z = this.minZ + (iz + 0.5) * this.cell;
      const cuts: number[] = [];
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i];
        const b = poly[j];
        if (a[1] > z !== b[1] > z) cuts.push(a[0] + ((z - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
      }
      cuts.sort((p, q) => p - q);
      for (let k = 0; k + 1 < cuts.length; k += 2) {
        const x0 = Math.max(0, Math.floor((cuts[k] - this.minX) / this.cell));
        const x1 = Math.min(this.n - 1, Math.floor((cuts[k + 1] - this.minX) / this.cell));
        for (let ix = x0; ix <= x1; ix++) this.cells[iz * this.n + ix] = 1;
      }
    }
  }

  public isFree(x: number, z: number): boolean {
    const ix = Math.floor((x - this.minX) / this.cell);
    const iz = Math.floor((z - this.minZ) / this.cell);
    return ix >= 0 && iz >= 0 && ix < this.n && iz < this.n && this.cells[iz * this.n + ix] === 0;
  }
}

interface LoadedChunk {
  key: string;
  cx: number;
  cz: number;
  centerX: number;
  centerZ: number;
  group: THREE.Group;
  buildingsCount: number;
  roadsCount: number;
}

interface PendingFetch {
  key: string;
  entry: ChunkIndexEntry;
  centerX: number;
  centerZ: number;
  controller: AbortController;
}

interface AttrBuffers {
  pos: number[];
  norm: number[];
  uv: number[];
  col: number[];
}

function hash01(id: number): number {
  let x = (id * 2654435761) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  return (x & 0xffffff) / 0x1000000;
}

/** Clear height over the rail under a building that spans the line. */
const PODIUM_CLEARANCE = 6.75;

function pushSoffitTri(
  pos: number[], norm: number[], col: number[], a: THREE.Vector2, b: THREE.Vector2, c: THREE.Vector2, y: number,
): void {
  // Wound so that it is seen from below
  const up = (b.y - a.y) * (c.x - a.x) - (b.x - a.x) * (c.y - a.y) > 0;
  const [q, r] = up ? [c, b] : [b, c];
  pos.push(a.x, y, a.y, q.x, y, q.y, r.x, y, r.y);
  for (let k = 0; k < 3; k++) {
    norm.push(0, -1, 0);
    col.push(0.55, 0.54, 0.51);
  }
}

function signedAreaXZ(pts: [number, number][]): number {
  let acc = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    acc += a[0] * b[1] - b[0] * a[1];
  }
  return 0.5 * acc;
}

function cleanPolygon(raw: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (out.length > 0) {
      const prev = out[out.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) < 0.15) continue;
    }
    out.push([p[0], p[1]]);
  }
  if (out.length >= 2) {
    const f = out[0];
    const l = out[out.length - 1];
    if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.15) out.pop();
  }
  if (out.length < 3) return out;
  // In Y-up (X=East, Z=South), signedAreaXZ < 0 corresponds to CCW viewed from +Y down
  // so edge AB=(dx, dz) has outward normal (-dz, 0, dx)
  if (signedAreaXZ(out) > 0) {
    out.reverse();
  }
  return out;
}

function pushUpwardColorTri(
  pos: number[],
  norm: number[],
  col: number[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  r: number,
  g: number,
  b: number,
): void {
  // Check horizontal cross product Y to guarantee +Y facing winding
  const crossY = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
  if (Math.abs(crossY) < 1e-6) return;
  if (crossY > 0) {
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  } else {
    pos.push(ax, ay, az, cx, cy, cz, bx, by, bz);
  }
  norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  col.push(r, g, b, r, g, b, r, g, b);
}

export interface ChunkStats {
  loadedChunks: number;
  loadingChunks: number;
  activeBuildings: number;
  activeRoads: number;
  totalIndexChunks: number;
}

export class ChunkManager {
  public readonly group = new THREE.Group();

  private readonly terrain: TerrainSystem;
  private readonly textures: BuildingTextureSet;
  private readonly stationClearances: StationClearanceZone[];
  private readonly chunkSize: number;
  private readonly indexEntries: { entry: ChunkIndexEntry; key: string; centerX: number; centerZ: number }[] = [];
  private readonly loaded = new Map<string, LoadedChunk>();
  private readonly pending = new Map<string, PendingFetch>();
  private readonly failedUntil = new Map<string, number>();
  private readonly _tmpColor = new THREE.Color();
  private disposed = false;
  private nightLevel = 0;
  private lastFocusX = 0;
  private lastFocusZ = 0;
  private readonly rails: RailElevationModel;
  private readonly scenery = new StreetScenery();
  private readonly treesPerChunk: number;
  private readonly wallMats = new Map<FacadeKind, THREE.MeshStandardMaterial>();
  private readonly roofMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 });
  private readonly roadMat = createRoadMaterial();

  private activeBuildings = 0;
  private activeRoads = 0;
  private idleResolvers: (() => void)[] = [];
  private readonly loadRadius: number;
  private readonly unloadRadius: number;
  private readonly teleportUnloadRadius: number;

  constructor(
    terrain: TerrainSystem,
    rails: RailElevationModel,
    index: ChunksIndex,
    stationClearances: StationClearanceZone[] = [],
    radiusOptions?: StreamRadiusOptions,
    treesPerChunk = 420,
    /** Buildings that a surveyed model stands in for. */
    private readonly replaced: ReadonlySet<number> = new Set(),
  ) {
    this.group.name = 'ChunkManager';
    this.terrain = terrain;
    this.rails = rails;
    this.treesPerChunk = treesPerChunk;
    this.textures = new BuildingTextureSet();
    for (const kind of WALL_KINDS) {
      const style = this.textures.styles[kind];
      this.wallMats.set(
        kind,
        new THREE.MeshStandardMaterial({
          map: style.texture,
          roughnessMap: style.roughnessTexture,
          metalnessMap: style.roughnessTexture,
          emissiveMap: style.emissiveTexture,
          emissive: 0x000000,
          vertexColors: true,
          roughness: 1,
          metalness: 1,
        }),
      );
    }
    this.stationClearances = stationClearances;
    this.chunkSize = index.chunkSize;
    this.loadRadius = radiusOptions?.loadRadius ?? DEFAULT_LOAD_RADIUS;
    this.unloadRadius = radiusOptions?.unloadRadius ?? DEFAULT_UNLOAD_RADIUS;
    this.teleportUnloadRadius = radiusOptions?.teleportUnloadRadius ?? DEFAULT_TELEPORT_UNLOAD_RADIUS;

    for (const entry of index.chunks) {
      if (entry.buildings === 0 && entry.roads === 0) continue;
      const key = `${entry.cx},${entry.cz}`;
      this.indexEntries.push({
        entry,
        key,
        centerX: (entry.cx + 0.5) * this.chunkSize,
        centerZ: (entry.cz + 0.5) * this.chunkSize,
      });
    }
  }

  public update(focusX: number, focusZ: number, aggressiveUnload = false): void {
    if (this.disposed) return;
    this.lastFocusX = focusX;
    this.lastFocusZ = focusZ;

    const unloadR = aggressiveUnload ? this.teleportUnloadRadius : this.unloadRadius;

    // 1. Unload distant chunks and thoroughly dispose geometries & materials
    for (const [key, chunk] of this.loaded) {
      const dist = Math.hypot(chunk.centerX - focusX, chunk.centerZ - focusZ);
      if (dist > unloadR) {
        this.unloadChunk(key, chunk);
      }
    }

    // 2. Abort inflight fetches that are now outside unload radius
    for (const [key, pf] of this.pending) {
      const dist = Math.hypot(pf.centerX - focusX, pf.centerZ - focusZ);
      if (dist > unloadR) {
        pf.controller.abort();
        this.pending.delete(key);
      }
    }

    // 3. Queue nearby chunks sorted nearest-first up to MAX_CONCURRENT_FETCHES
    const availableSlots = MAX_CONCURRENT_FETCHES - this.pending.size;
    if (availableSlots <= 0) {
      this.checkIdle();
      return;
    }

    const nowMs = performance.now();
    const candidates: { entry: ChunkIndexEntry; key: string; centerX: number; centerZ: number; dist: number }[] = [];
    for (let i = 0; i < this.indexEntries.length; i++) {
      const item = this.indexEntries[i];
      if (this.loaded.has(item.key) || this.pending.has(item.key)) continue;
      const retryAt = this.failedUntil.get(item.key);
      if (retryAt !== undefined && nowMs < retryAt) continue;
      const dist = Math.hypot(item.centerX - focusX, item.centerZ - focusZ);
      if (dist <= this.loadRadius) {
        candidates.push({ ...item, dist });
      }
    }

    candidates.sort((a, b) => a.dist - b.dist);
    const launchCount = Math.min(availableSlots, candidates.length);
    for (let i = 0; i < launchCount; i++) {
      const c = candidates[i];
      this.startFetch(c.key, c.entry, c.centerX, c.centerZ);
    }

    this.checkIdle();
  }

  private startFetch(key: string, entry: ChunkIndexEntry, centerX: number, centerZ: number): void {
    const controller = new AbortController();
    const pf: PendingFetch = { key, entry, centerX, centerZ, controller };
    this.pending.set(key, pf);

    fetch(resolveDataUrl(`data/chunks/${entry.file}`), { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${entry.file}`);
        return res.json() as Promise<ChunkData>;
      })
      .then((data) => {
        if (this.disposed || this.pending.get(key) !== pf) return;
        this.pending.delete(key);
        this.failedUntil.delete(key);
        const built = this.buildChunkGroup(data);
        const lc: LoadedChunk = {
          key,
          cx: entry.cx,
          cz: entry.cz,
          centerX,
          centerZ,
          group: built.group,
          buildingsCount: built.buildingsCount,
          roadsCount: built.roadsCount,
        };
        this.loaded.set(key, lc);
        this.activeBuildings += lc.buildingsCount;
        this.activeRoads += lc.roadsCount;
        this.group.add(lc.group);
        // Start the next fetch at once; only then can the queue really be called idle
        this.update(this.lastFocusX, this.lastFocusZ);
      })
      .catch((err: unknown) => {
        if (this.pending.get(key) === pf) {
          this.pending.delete(key);
        }
        if (err instanceof DOMException && err.name === 'AbortError') return;
        this.failedUntil.set(key, performance.now() + 5000);
        console.warn(`[ChunkManager] Failed loading ${entry.file}:`, err);
        this.checkIdle();
      });
  }

  private unloadChunk(key: string, chunk: LoadedChunk): void {
    this.group.remove(chunk.group);
    chunk.group.traverse((obj) => {
      // Materials and instanced shapes are shared by all chunks
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
      else if (obj instanceof THREE.Mesh) obj.geometry.dispose();
    });
    this.activeBuildings -= chunk.buildingsCount;
    this.activeRoads -= chunk.roadsCount;
    this.loaded.delete(key);
  }

  private buildChunkGroup(data: ChunkData): {
    group: THREE.Group;
    buildingsCount: number;
    roadsCount: number;
  } {
    const group = new THREE.Group();
    group.name = `chunk_${data.cx}_${data.cz}`;

    // Wall buckets per category
    const newBucket = (): AttrBuffers => ({ pos: [], norm: [], uv: [], col: [] });
    const wallBuckets: Record<FacadeKind, AttrBuffers> = {
      public_housing: newBucket(),
      commercial_estate: newBucket(),
      village: newBucket(),
      industrial: newBucket(),
      shops: newBucket(),
    };
    const taken = new OccupancyMap(data.minX, data.minZ, data.size);

    const roofPos: number[] = [];
    const roofNorm: number[] = [];
    const roofCol: number[] = [];

    let buildingsCount = 0;

    for (let bi = 0; bi < data.buildings.length; bi++) {
      const b = data.buildings[bi];
      if (this.replaced.has(b.id)) continue;
      const poly = cleanPolygon(b.pts);
      if (poly.length < 3) continue;
      if (b.h > 14) this.nudgeOffRailway(poly);
      taken.blockPolygon(poly, 2.4);

      const style = this.textures.styles[b.cat];
      const bucket = wallBuckets[b.cat];

      // Sample terrain at every footprint vertex AND centroid -> anti-floating foundation
      let minGroundY = Infinity;
      let maxGroundY = -Infinity;
      let sumGroundY = 0;
      let cx = 0;
      let cz = 0;
      for (let i = 0; i < poly.length; i++) {
        const px = poly[i][0];
        const pz = poly[i][1];
        cx += px;
        cz += pz;
        const gy = this.terrain.getGroundHeight(px, pz);
        if (gy < minGroundY) minGroundY = gy;
        if (gy > maxGroundY) maxGroundY = gy;
        sumGroundY += gy;
      }
      cx /= poly.length;
      cz /= poly.length;

      // Low sheds on the railway are left out; taller blocks stand on columns above it
      const deckY = this.railwayThrough(poly, cx, cz, maxGroundY + b.h);
      const skipBuilding = deckY !== null && b.h <= 14.0;
      const liftedBaseY = deckY ?? -Infinity;
      if (skipBuilding) continue;

      const cGround = this.terrain.getGroundHeight(cx, cz);
      if (cGround < minGroundY) minGroundY = cGround;
      if (cGround > maxGroundY) maxGroundY = cGround;
      const avgGroundY = (sumGroundY + cGround) / (poly.length + 1);

      // 4m underground foundation below lowest corner so hillside buildings never float;
      // upper podium towers sit cleanly on top of the podium ceiling deck.
      const baseY = liftedBaseY > -Infinity ? liftedBaseY : minGroundY - 4.0;
      const topY =
        liftedBaseY > -Infinity
          ? Math.max(liftedBaseY + 6.0, avgGroundY + b.h)
          : Math.max(avgGroundY + b.h, maxGroundY + Math.min(b.h, 3.5));
      const tints = WALL_TINTS[b.cat];
      const tint = tints[Math.floor(hash01(b.id) * tints.length)];
      const shade = 0.88 + hash01(b.id * 7 + 3) * 0.16;
      const wallCol = [tint[0] * shade, tint[1] * shade, tint[2] * shade];
      // Whole-window shifts, so neighbouring towers do not light up the same flats
      const shiftU = Math.floor(hash01(b.id * 13 + 1) * style.cols) / style.cols;
      const shiftV = Math.floor(hash01(b.id * 17 + 5) * style.floors) / style.floors;

      const isStreetBlock = (b.cat === 'commercial_estate' || b.cat === 'public_housing') && b.h > 12;
      const shopTop = isStreetBlock && liftedBaseY === -Infinity ? maxGroundY + SHOP_HEIGHT : -Infinity;
      const hasShops = shopTop > baseY && topY > shopTop + 3;

      const pushWall = (
        target: AttrBuffers, kind: FacadeKind, a: [number, number], c: [number, number],
        y0: number, y1: number, uA: number, uB: number, nx: number, nz: number, col: number[], du: number, dv: number,
      ): void => {
        const st = this.textures.styles[kind];
        const u0 = uA / st.tileWidthMeters + du;
        const u1 = uB / st.tileWidthMeters + du;
        // Measured down from the top, so the last storey is never cut through a window
        const v1 = dv + (kind === 'shops' ? 1 : 0);
        const v0 = v1 - (y1 - y0) / st.tileHeightMeters;
        target.pos.push(a[0], y0, a[1], c[0], y0, c[1], c[0], y1, c[1], a[0], y0, a[1], c[0], y1, c[1], a[0], y1, a[1]);
        for (let k = 0; k < 6; k++) {
          target.norm.push(nx, 0, nz);
          target.col.push(col[0], col[1], col[2]);
        }
        target.uv.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
      };

      let uAcc = 0;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const nxt = poly[(i + 1) % poly.length];
        const dx = nxt[0] - a[0];
        const dz = nxt[1] - a[1];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.05) continue;

        const nx = -dz / segLen;
        const nz = dx / segLen;
        const u0 = uAcc;
        const u1 = uAcc + segLen;
        uAcc += segLen;

        pushWall(bucket, b.cat, a, nxt, hasShops ? shopTop : baseY, topY, u0, u1, nx, nz, wallCol, shiftU, shiftV);
        if (hasShops) {
          // One storey of shops, on a plain plinth where the ground falls away
          const shopBase = Math.max(baseY, shopTop - SHOP_HEIGHT);
          pushWall(wallBuckets.shops, 'shops', a, nxt, shopBase, shopTop, u0, u1, nx, nz, [1, 1, 1], hash01(b.id), 0);
          if (shopBase > baseY) {
            roofPos.push(a[0], baseY, a[1], nxt[0], baseY, nxt[1], nxt[0], shopBase, nxt[1]);
            roofPos.push(a[0], baseY, a[1], nxt[0], shopBase, nxt[1], a[0], shopBase, a[1]);
            for (let k = 0; k < 6; k++) {
              roofNorm.push(nx, 0, nz);
              roofCol.push(0.36, 0.35, 0.33);
            }
          }
          // Canopy ledge over the pavement
          const lip = 0.7;
          const la: [number, number] = [a[0] + nx * lip, a[1] + nz * lip];
          const lb: [number, number] = [nxt[0] + nx * lip, nxt[1] + nz * lip];
          for (const [y, up] of [[shopTop + 0.12, true], [shopTop - 0.06, false]] as const) {
            const quad = [a, nxt, lb, la];
            const push = (p: number[], q: number[], r: number[]) => {
              roofPos.push(p[0], y, p[1], q[0], y, q[1], r[0], y, r[1]);
              for (let k = 0; k < 3; k++) {
                roofNorm.push(0, up ? 1 : -1, 0);
                roofCol.push(0.32, 0.31, 0.29);
              }
            };
            if (up) {
              push(quad[0], quad[1], quad[2]);
              push(quad[0], quad[2], quad[3]);
            } else {
              push(quad[0], quad[2], quad[1]);
              push(quad[0], quad[3], quad[2]);
            }
          }
          pushWall(wallBuckets.shops, 'shops', la, lb, shopTop - 0.06, shopTop + 0.12, 0, 0.02, nx, nz, [0.6, 0.58, 0.55], 0, 0);
        }
      }

      // Roof cap
      const contour = poly.map((p) => new THREE.Vector2(p[0], p[1]));
      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      if (liftedBaseY > -Infinity) {
        // Soffit over the tracks, and columns where they do not foul them
        for (const [ia, ib, ic] of tris) {
          pushSoffitTri(roofPos, roofNorm, roofCol, contour[ia], contour[ib], contour[ic], baseY);
        }
        this.pushColumns(poly, cx, cz, baseY, roofPos, roofNorm, roofCol);
      }
      if (tris.length > 0) {
        const jitter = 0.88 + hash01(b.id) * 0.22;
        this._tmpColor.setRGB(
          Math.min(1, style.roofColor[0] * jitter),
          Math.min(1, style.roofColor[1] * jitter),
          Math.min(1, style.roofColor[2] * jitter),
          THREE.SRGBColorSpace,
        );
        const rr = this._tmpColor.r;
        const rg = this._tmpColor.g;
        const rb = this._tmpColor.b;
        for (let t = 0; t < tris.length; t++) {
          const [ia, ib, ic] = tris[t];
          const pA = contour[ia];
          const pB = contour[ib];
          const pC = contour[ic];
          pushUpwardColorTri(
            roofPos, roofNorm, roofCol,
            pA.x, topY, pA.y,
            pB.x, topY, pB.y,
            pC.x, topY, pC.y,
            rr, rg, rb,
          );
        }
      }
      buildingsCount++;
    }

    // One merged wall mesh per kind of facade
    for (const kind of WALL_KINDS) {
      const bucket = wallBuckets[kind];
      if (bucket.pos.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.norm, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uv, 2));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(bucket.col, 3));
      const mesh = new THREE.Mesh(geo, this.wallMats.get(kind)!);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }

    // Create 1 merged roof mesh
    if (roofPos.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(roofNorm, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(roofCol, 3));
      const mesh = new THREE.Mesh(geo, this.roofMat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }

    const paths = layOutRoads(data.roads, {
      groundAt: (x, z) => this.terrain.getGroundHeight(x, z),
      railClearance: (x, z) => this.rails.getTrackClearance(x, z),
    });
    const roadGeo = buildRoadGeometry(paths);
    if (roadGeo) {
      const mesh = new THREE.Mesh(roadGeo, this.roadMat);
      mesh.receiveShadow = true;
      group.add(mesh);
    }

    this.addScenery(data, paths, taken, group);

    return {
      group,
      buildingsCount,
      roadsCount: data.roads.length,
    };
  }

  /**
   * Height a building must start at when tracks or platforms run through its footprint,
   * or null when it stands clear of the railway.
   */
  private railwayThrough(poly: [number, number][], cx: number, cz: number, roofY: number): number | null {
    let deck: number | null = null;
    const test = (x: number, z: number): void => {
      const onTrack = this.rails.getTrackClearance(x, z) < 2.3;
      if (!onTrack && !this.isNearPlatform(x, z, 0.3, 0)) return;
      const railY = this.rails.sampleRailTopAt(x, z).y;
      if (railY > roofY + 1) return; // the line passes overhead on a viaduct
      const y = railY + PODIUM_CLEARANCE;
      if (deck === null || y > deck) deck = y;
    };
    test(cx, cz);
    for (let i = 0; i < poly.length; i++) {
      const [ax, az] = poly[i];
      const [bx, bz] = poly[(i + 1) % poly.length];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 1.5));
      for (let k = 0; k < steps; k++) test(ax + ((bx - ax) * k) / steps, az + ((bz - az) * k) / steps);
    }
    return deck;
  }

  /** Moves a block that only just touches the line sideways, up to a few metres, until it stands clear. */
  private nudgeOffRailway(poly: [number, number][]): void {
    let cx = 0;
    let cz = 0;
    for (const p of poly) {
      cx += p[0] / poly.length;
      cz += p[1] / poly.length;
    }
    if (this.railwayThrough(poly, cx, cz, Infinity) === null) return;
    for (const dist of [1.5, 3, 4.5, 6.5]) {
      for (let k = 0; k < 12; k++) {
        const dx = Math.cos((k * Math.PI) / 6) * dist;
        const dz = Math.sin((k * Math.PI) / 6) * dist;
        const moved = poly.map(([x, z]): [number, number] => [x + dx, z + dz]);
        if (this.railwayThrough(moved, cx + dx, cz + dz, Infinity) !== null) continue;
        for (let i = 0; i < poly.length; i++) poly[i] = moved[i];
        return;
      }
    }
  }

  private pushColumns(
    poly: [number, number][], cx: number, cz: number, topY: number, pos: number[], norm: number[], col: number[],
  ): void {
    const r = 0.55;
    for (let i = 0; i < poly.length; i++) {
      const [ax, az] = poly[i];
      const [bx, bz] = poly[(i + 1) % poly.length];
      const steps = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / 9));
      for (let k = 0; k < steps; k++) {
        const ex = ax + ((bx - ax) * k) / steps;
        const ez = az + ((bz - az) * k) / steps;
        const inward = 1.2 / Math.max(1.2, Math.hypot(cx - ex, cz - ez));
        const x = ex + (cx - ex) * inward;
        const z = ez + (cz - ez) * inward;
        if (this.rails.getTrackClearance(x, z) < 3.2 || this.isNearPlatform(x, z, 1.0, 0)) continue;
        const y0 = this.terrain.getGroundHeight(x, z) - 0.5;
        const corners = [[x - r, z - r], [x + r, z - r], [x + r, z + r], [x - r, z + r]];
        for (let c = 0; c < 4; c++) {
          const p = corners[c];
          const q = corners[(c + 1) % 4];
          pos.push(p[0], y0, p[1], q[0], topY, q[1], q[0], y0, q[1], p[0], y0, p[1], p[0], topY, p[1], q[0], topY, q[1]);
          const nx = (p[0] + q[0]) / 2 - x;
          const nz = (p[1] + q[1]) / 2 - z;
          for (let v = 0; v < 6; v++) {
            norm.push(nx / r, 0, nz / r);
            col.push(0.5, 0.49, 0.46);
          }
        }
      }
    }
  }

  private isNearPlatform(x: number, z: number, margin: number, endMargin = 6): boolean {
    for (const c of this.stationClearances) {
      const vx = x - c.x;
      const vz = z - c.z;
      if (Math.abs(vx) > 60 || Math.abs(vz) > 60) continue;
      const s = vx * c.tx + vz * c.tz;
      const l = vx * c.tz - vz * c.tx;
      if (Math.abs(s) <= c.halfLen + endMargin && l >= c.lMin - margin && l <= c.lMax + margin) return true;
    }
    return false;
  }

  private addScenery(data: ChunkData, paths: RoadPath[], taken: OccupancyMap, group: THREE.Group): void {
    const rand = createRandom((Math.imul(data.cx + 97, 92837111) ^ Math.imul(data.cz + 41, 689287499)) >>> 0);
    const trees: TreeSpot[] = [];
    const lamps: LampSpot[] = [];
    const inChunk = (x: number, z: number) =>
      x >= data.minX && z >= data.minZ && x < data.minX + data.size && z < data.minZ + data.size;

    for (const p of paths) {
      const r = p.halfW + (p.road.cls === 'residential' ? 0.6 : 1.6);
      for (const n of p.nodes) {
        if (!n.elevated) for (let o = -r; o <= r; o += 2) taken.blockDisc(n.x + n.nx * o, n.z + n.nz * o, 1.4);
        else taken.blockDisc(n.x, n.z, p.halfW + 2);
      }
    }

    const tryTree = (x: number, z: number, height: number, kind: number): void => {
      if (!taken.isFree(x, z) || this.isNearPlatform(x, z, 1.6)) return;
      const y = this.terrain.getGroundHeight(x, z);
      if (y < 1.6 || this.rails.getTrackClearance(x, z) < 3.4 + height * (kind === 2 ? 0.45 : 0.3)) return;
      trees.push({ x, y, z, height, kind });
      taken.blockDisc(x, z, 1.6);
    };

    const photo = this.terrain.photoGround;
    if (photo) this.plantFromPhoto(data, photo, rand, tryTree);

    // Street trees and lamps follow the kerb
    for (const p of paths) {
      if (p.road.cls === 'motorway' || p.road.cls === 'trunk') continue;
      let nextTree = 5 + rand() * 8;
      let nextLamp = 14;
      let lampSide = 1;
      for (const n of p.nodes) {
        if (n.elevated) continue;
        if (n.dist >= nextTree) {
          nextTree = n.dist + 9 + rand() * 9;
          for (const side of [-1, 1]) {
            if (rand() > 0.62) continue;
            const o = (p.halfW + 3.4) * side;
            if (photo?.covers(n.x, n.z)) continue; // the photograph shows where the trees are
            tryTree(n.x + n.nx * o, n.z + n.nz * o, 5.5 + rand() * 4.5, rand() > 0.45 ? 0 : 1);
          }
        }
        if (p.road.cls !== 'residential' && n.dist >= nextLamp) {
          nextLamp = n.dist + 34;
          lampSide = -lampSide;
          const o = (p.halfW + 0.9) * lampSide;
          const x = n.x + n.nx * o;
          const z = n.z + n.nz * o;
          if (inChunk(x, z) && this.rails.getTrackClearance(x, z) > 2.6 && !this.isNearPlatform(x, z, 0.4)) {
            // The arm reaches back over the road
            lamps.push({ x, y: n.y - 0.05, z, yaw: Math.atan2(n.nz * lampSide, -n.nx * lampSide) });
          }
        }
      }
    }

    // Everything else fills open ground, thicker on the hills
    for (let i = 0; i < this.treesPerChunk * 2.2 && trees.length < this.treesPerChunk; i++) {
      const x = data.minX + rand() * data.size;
      const z = data.minZ + rand() * data.size;
      if (photo?.covers(x, z)) continue;
      const y = this.terrain.getGroundHeight(x, z);
      const patch = Math.sin(x * 0.021 + z * 0.013) + Math.cos(x * 0.011 - z * 0.027);
      if (y < 13 && patch < -0.35 && rand() > 0.25) continue;
      const roll = rand();
      if (roll < 0.34) tryTree(x, z, 1.3 + rand() * 1.6, 2);
      else tryTree(x, z, 5 + rand() * 6.5, roll < 0.75 ? 0 : 1);
    }

    this.scenery.plantTrees(trees, group);
    this.scenery.placeLamps(lamps, group);
  }

  /** Trees where the aerial photograph has them: a share of the wooded cells, spread evenly. */
  private plantFromPhoto(
    data: ChunkData, photo: PhotoGround, rand: () => number, tryTree: (x: number, z: number, h: number, kind: number) => void,
  ): void {
    const cell = 4;
    const spots: [number, number][] = [];
    for (let z = data.minZ + cell / 2; z < data.minZ + data.size; z += cell) {
      for (let x = data.minX + cell / 2; x < data.minX + data.size; x += cell) if (photo.hasTrees(x, z)) spots.push([x, z]);
    }
    const share = Math.min(1, (this.treesPerChunk * 1.5) / Math.max(1, spots.length));
    for (const [x, z] of spots) {
      if (rand() > share) continue;
      const roll = rand();
      // Where only some can be planted they are drawn larger, so woods still look closed
      const grow = 1 + (1 - share) * 0.45;
      tryTree(x + (rand() - 0.5) * 3, z + (rand() - 0.5) * 3, (5 + rand() * 5) * grow, roll < 0.6 ? 0 : 1);
    }
  }

  private checkIdle(): void {
    if (this.pending.size === 0 && this.idleResolvers.length > 0) {
      const list = this.idleResolvers;
      this.idleResolvers = [];
      for (let i = 0; i < list.length; i++) list[i]();
    }
  }

  public waitForIdle(): Promise<void> {
    if (this.pending.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  public getStats(): ChunkStats {
    return {
      loadedChunks: this.loaded.size,
      loadingChunks: this.pending.size,
      activeBuildings: this.activeBuildings,
      activeRoads: this.activeRoads,
      totalIndexChunks: this.indexEntries.length,
    };
  }

  /** 0 = daylight, 1 = full night; windows and street lamps come on in between. */
  public setNightMode(level: number): void {
    this.nightLevel = level;
    for (const [kind, mat] of this.wallMats) {
      mat.emissive.setHex(level > 0 ? 0xffffff : 0x000000);
      mat.emissiveIntensity = this.nightLevel * (kind === 'shops' ? 1.25 : kind === 'industrial' ? 0.5 : 0.8);
    }
    this.scenery.setLampLevel(level);
  }

  public setWetGround(wet: boolean): void {
    this.roadMat.roughness = wet ? 0.28 : 0.93;
    this.roadMat.envMapIntensity = wet ? 1.2 : 0.7;
  }

  public dispose(): void {
    this.disposed = true;
    for (const pf of this.pending.values()) {
      pf.controller.abort();
    }
    this.pending.clear();
    this.failedUntil.clear();
    for (const [key, chunk] of Array.from(this.loaded.entries())) {
      this.unloadChunk(key, chunk);
    }
    for (const m of this.wallMats.values()) m.dispose();
    this.roofMat.dispose();
    this.roadMat.dispose();
    this.scenery.dispose();
    this.textures.dispose();
    this.checkIdle();
  }
}
