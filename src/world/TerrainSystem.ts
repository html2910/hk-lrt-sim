import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { PhotoGround } from './PhotoGround';
import { applyWorldDetail } from './SurfaceDetail';
import type { LrtData, MajorRoadsGlobalData, TerrainMeta, WaterGlobalData } from './types';

export const SEA_LEVEL = 0.0;
export const RIVER_WATER_LEVEL = 0.35;

const NEAR_PATCH_SIZE = 1600;
const NEAR_SEGS = 128;
const NEAR_SNAP = 64;

const FAR_SEGS_X = 300;
const FAR_SEGS_Z = 375;

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function pointToSegDist(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { dist: number; t: number } {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq < 1e-8) {
    return { dist: Math.hypot(px - ax, pz - az), t: 0 };
  }
  let t = ((px - ax) * abx + (pz - az) * abz) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return {
    dist: Math.hypot(px - (ax + t * abx), pz - (az + t * abz)),
    t,
  };
}

function pointInPolygon(px: number, pz: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function createWaterNormalTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  // Seamless periodic multi-octave ripple normal map
  for (let y = 0; y < size; y++) {
    const v = (y / size) * Math.PI * 2;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const dx =
        Math.cos(u * 3 + v * 2) * 0.25 +
        Math.cos(u * 7 - v * 4) * 0.14 +
        Math.sin(u * 11 + v * 9) * 0.08;
      const dy =
        Math.sin(u * 2 - v * 4) * 0.22 +
        Math.cos(u * 5 + v * 8) * 0.13 +
        Math.sin(u * 13 - v * 7) * 0.08;
      const len = Math.hypot(dx, dy, 1.0);
      const off = (y * size + x) * 4;
      d[off] = Math.round(((dx / len) * 0.5 + 0.5) * 255);
      d[off + 1] = Math.round(((dy / len) * 0.5 + 0.5) * 255);
      d[off + 2] = Math.round(((1.0 / len) * 0.5 + 0.5) * 255);
      d[off + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(80, 80);
  tex.needsUpdate = true;
  return tex;
}

function createRiverNormalTexture(base: THREE.CanvasTexture): THREE.CanvasTexture {
  const tex = base.clone();
  tex.needsUpdate = true;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 1);
  return tex;
}

function terrainNoise(x: number, z: number): number {
  return (
    Math.sin(x * 0.0081 + z * 0.0047) * 0.5 +
    Math.cos(x * 0.0173 - z * 0.0139) * 0.3 +
    Math.sin(x * 0.041 + z * 0.037) * 0.2
  );
}

function pushUpwardTri(
  pos: number[],
  norm: number[],
  uv: number[],
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  y: number,
): void {
  // In Y-up (X East, Z South), (b-a) x (c-a) has y = (bz-az)*(cx-ax) - (bx-ax)*(cz-az)
  // Ensure normal points +Y (y > 0)
  const crossY = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
  if (Math.abs(crossY) < 1e-6) return;
  let x1 = bx;
  let z1 = bz;
  let x2 = cx;
  let z2 = cz;
  if (crossY < 0) {
    x1 = cx;
    z1 = cz;
    x2 = bx;
    z2 = bz;
  }
  pos.push(ax, y, az, x1, y, z1, x2, y, z2);
  norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  uv.push(ax * 0.018, az * 0.018, x1 * 0.018, z1 * 0.018, x2 * 0.018, z2 * 0.018);
}

/** Heights are stored as whole centimetres above a fixed offset. */
function decodeHeights(meta: TerrainMeta, buffer: ArrayBuffer): Float32Array {
  const src = new Uint16Array(buffer);
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] * 0.01 - meta.heightOffset;
  return out;
}

export interface TerrainStats {
  peakHeight: number;
  rawMaxHeight: number;
  siuHongHeight: number;
  siuHongRawHeight: number;
  yuenLongHeight: number;
  yuenLongRawHeight: number;
  tmPierHeight: number;
  tswHeight: number;
  seaCells: number;
  carvedRiverCells: number;
}

export class TerrainSystem {
  public readonly group = new THREE.Group();
  public readonly meta: TerrainMeta;

  private readonly cols: number;
  private readonly rows: number;
  private readonly rawHeights: Float32Array;
  private readonly heights: Float32Array;
  private readonly isSea: Uint8Array;
  private readonly lrtFlatMask: Uint8Array;
  private carvedMask!: Uint8Array;

  private farMesh!: THREE.Mesh;
  private nearMesh!: THREE.Mesh;
  private seaMesh!: THREE.Mesh;
  private riverMesh!: THREE.Mesh;

  private seaNormalTex!: THREE.CanvasTexture;
  private riverNormalTex!: THREE.CanvasTexture;

  private lastSnapX = Number.NaN;
  private lastSnapZ = Number.NaN;
  private photo: PhotoGround | null = null;
  private carvedRiverCells = 0;
  private seaCells = 0;

  // Pre-allocated scratch vectors for zero-allocation update/normal queries
  private readonly _tmpColor = new THREE.Color();

  constructor(
    meta: TerrainMeta,
    rawBuffer: ArrayBuffer,
    lrtData: LrtData,
    waterGlobal: WaterGlobalData,
    majorRoadsGlobal: MajorRoadsGlobalData,
  ) {
    this.group.name = 'TerrainSystem';
    this.meta = meta;
    this.cols = meta.cols;
    this.rows = meta.rows;

    const count = this.cols * this.rows;
    this.rawHeights = decodeHeights(meta, rawBuffer);
    this.heights = new Float32Array(count);
    this.isSea = new Uint8Array(count);
    this.lrtFlatMask = new Uint8Array(count);

    this.preprocessHeights(lrtData, waterGlobal, majorRoadsGlobal);
    this.buildTerrainMeshes();
    this.buildWaterMeshes(waterGlobal);
  }

  private sampleGrid(arr: Float32Array, x: number, z: number): number {
    const { minX, minZ, cellSizeX, cellSizeZ } = this.meta;
    let fx = (x - minX) / cellSizeX;
    let fz = (z - minZ) / cellSizeZ;
    if (fx < 0) fx = 0;
    else if (fx > this.cols - 1.0001) fx = this.cols - 1.0001;
    if (fz < 0) fz = 0;
    else if (fz > this.rows - 1.0001) fz = this.rows - 1.0001;

    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const dx = fx - ix;
    const dz = fz - iz;
    const i00 = iz * this.cols + ix;
    const h0 = arr[i00] + (arr[i00 + 1] - arr[i00]) * dx;
    const i01 = i00 + this.cols;
    const h1 = arr[i01] + (arr[i01 + 1] - arr[i01]) * dx;
    return h0 + (h1 - h0) * dz;
  }

  public getGroundHeight(x: number, z: number): number {
    return this.sampleGrid(this.heights, x, z);
  }

  public getRawHeight(x: number, z: number): number {
    return this.sampleGrid(this.rawHeights, x, z);
  }

  public getGroundNormal(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const eps = 8.0;
    const hL = this.getGroundHeight(x - eps, z);
    const hR = this.getGroundHeight(x + eps, z);
    const hD = this.getGroundHeight(x, z - eps);
    const hU = this.getGroundHeight(x, z + eps);
    out.set(hL - hR, 2 * eps, hD - hU).normalize();
    return out;
  }

  private preprocessHeights(
    lrtData: LrtData,
    waterGlobal: WaterGlobalData,
    majorRoadsGlobal: MajorRoadsGlobalData,
  ): void {
    const { cols, rows, minX, minZ, cellSizeX, cellSizeZ } = this.meta;
    const count = cols * rows;

    // 1. Ocean flood-fill mask (strictly seeded from coastal map edges, blocking inland station radar dips)
    const blocked = new Uint8Array(count);
    for (const s of lrtData.stations) {
      // Allow sea adjacent to Tuen Mun Ferry Pier coast only on its sea side
      const rad = s.ref === '001' ? 50 : 140;
      const c0 = Math.max(0, Math.floor((s.x - rad - minX) / cellSizeX));
      const c1 = Math.min(cols - 1, Math.ceil((s.x + rad - minX) / cellSizeX));
      const r0 = Math.max(0, Math.floor((s.z - rad - minZ) / cellSizeZ));
      const r1 = Math.min(rows - 1, Math.ceil((s.z + rad - minZ) / cellSizeZ));
      for (let r = r0; r <= r1; r++) {
        const cz = minZ + r * cellSizeZ;
        for (let c = c0; c <= c1; c++) {
          const cx = minX + c * cellSizeX;
          if (Math.hypot(cx - s.x, cz - s.z) <= rad) {
            blocked[r * cols + c] = 1;
          }
        }
      }
    }

    const queue = new Int32Array(count);
    let qHead = 0;
    let qTail = 0;
    const trySeed = (r: number, c: number) => {
      const idx = r * cols + c;
      if (this.isSea[idx] || blocked[idx]) return;
      if (this.rawHeights[idx] <= 0.15) {
        this.isSea[idx] = 1;
        queue[qTail++] = idx;
      }
    };

    // South border (Castle Peak Bay)
    for (let r = rows - 4; r < rows; r++) {
      for (let c = 0; c < cols; c++) trySeed(r, c);
    }
    // NW border (Deep Bay edge only)
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < Math.min(150, cols); c++) trySeed(r, c);
    }

    while (qHead < qTail) {
      const idx = queue[qHead++];
      const r = Math.floor(idx / cols);
      const c = idx - r * cols;
      const neighbors = [
        r > 0 ? idx - cols : -1,
        r < rows - 1 ? idx + cols : -1,
        c > 0 ? idx - 1 : -1,
        c < cols - 1 ? idx + 1 : -1,
      ];
      for (let k = 0; k < 4; k++) {
        const ni = neighbors[k];
        if (ni < 0 || this.isSea[ni] || blocked[ni]) continue;
        if (this.rawHeights[ni] <= 0.35) {
          this.isSea[ni] = 1;
          queue[qTail++] = ni;
        }
      }
    }
    this.seaCells = qTail;

    // 2. The survey already leaves out buildings; only low wet ground is lifted clear of the water plane
    for (let i = 0; i < count; i++) this.heights[i] = this.isSea[i] ? 0 : Math.max(1.5, this.rawHeights[i]);

    // 3. Bidirectional smooth roadbed & LRT track corridor flattening
    const corridorSum = new Float32Array(count);
    const corridorWeight = new Float32Array(count);
    const corridorMaxFalloff = new Float32Array(count);

    const smoothPolylineHeights = (pts: [number, number][], clampMax: number, passes: number): Float32Array => {
      const n = pts.length;
      const arr = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const h = this.sampleGrid(this.heights, pts[i][0], pts[i][1]);
        arr[i] = Math.max(2.8, Math.min(clampMax, h));
      }
      const alpha = 0.28;
      for (let p = 0; p < passes; p++) {
        for (let i = 1; i < n; i++) {
          arr[i] = arr[i - 1] * (1 - alpha) + arr[i] * alpha;
        }
        for (let i = n - 2; i >= 0; i--) {
          arr[i] = arr[i + 1] * (1 - alpha) + arr[i] * alpha;
        }
      }
      return arr;
    };

    const stampPolyline = (
      pts: [number, number][],
      smoothedH: Float32Array,
      flatHalf: number,
      shoulder: number,
      weight: number,
      markLrtMask: boolean,
    ) => {
      for (let i = 0; i < pts.length - 1; i++) {
        const ax = pts[i][0];
        const az = pts[i][1];
        const bx = pts[i + 1][0];
        const bz = pts[i + 1][1];
        const ha = smoothedH[i];
        const hb = smoothedH[i + 1];

        const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - shoulder - minX) / cellSizeX));
        const c1 = Math.min(cols - 1, Math.ceil((Math.max(ax, bx) + shoulder - minX) / cellSizeX));
        const r0 = Math.max(0, Math.floor((Math.min(az, bz) - shoulder - minZ) / cellSizeZ));
        const r1 = Math.min(rows - 1, Math.ceil((Math.max(az, bz) + shoulder - minZ) / cellSizeZ));

        for (let r = r0; r <= r1; r++) {
          const cz = minZ + r * cellSizeZ;
          const rowOff = r * cols;
          for (let c = c0; c <= c1; c++) {
            const idx = rowOff + c;
            if (this.isSea[idx]) continue;
            const cx = minX + c * cellSizeX;
            const { dist, t } = pointToSegDist(cx, cz, ax, az, bx, bz);
            if (dist >= shoulder) continue;
            if (markLrtMask && dist < 10.0) {
              this.lrtFlatMask[idx] = 1;
            }
            const falloff = 1.0 - smoothstep(flatHalf, shoulder, dist);
            const w = weight * falloff;
            const targetH = ha + (hb - ha) * t;
            corridorSum[idx] += targetH * w;
            corridorWeight[idx] += w;
            if (falloff > corridorMaxFalloff[idx]) {
              corridorMaxFalloff[idx] = falloff;
            }
          }
        }
      }
    };

    // Stamp non-bridge major roads
    for (const r of majorRoadsGlobal.roads) {
      if (r.pts.length < 2) continue;
      const flatHalf = Math.max(6, r.w * 0.6);
      const shoulder = flatHalf + 12;
      const sh = smoothPolylineHeights(r.pts, 120, 2);
      stampPolyline(r.pts, sh, flatHalf, shoulder, 0.6, false);
    }

    // Stamp non-bridge LRT tracks (higher priority weight)
    for (const tr of lrtData.allTracks) {
      if (tr.isBridge || tr.pts.length < 2) continue;
      const sh = smoothPolylineHeights(tr.pts, 60, 4);
      stampPolyline(tr.pts, sh, 12, 28, 2.5, true);
    }

    // Stamp flat pads around non-elevated LRT stations
    for (const s of lrtData.stations) {
      if (s.isElevated) continue;
      const targetH = Math.max(2.8, this.sampleGrid(this.heights, s.x, s.z));
      const flatR = 24;
      const shR = 48;
      const c0 = Math.max(0, Math.floor((s.x - shR - minX) / cellSizeX));
      const c1 = Math.min(cols - 1, Math.ceil((s.x + shR - minX) / cellSizeX));
      const r0 = Math.max(0, Math.floor((s.z - shR - minZ) / cellSizeZ));
      const r1 = Math.min(rows - 1, Math.ceil((s.z + shR - minZ) / cellSizeZ));
      for (let r = r0; r <= r1; r++) {
        const cz = minZ + r * cellSizeZ;
        const rowOff = r * cols;
        for (let c = c0; c <= c1; c++) {
          const idx = rowOff + c;
          if (this.isSea[idx]) continue;
          const cx = minX + c * cellSizeX;
          const d = Math.hypot(cx - s.x, cz - s.z);
          if (d >= shR) continue;
          if (d < 16) this.lrtFlatMask[idx] = 1;
          const falloff = 1.0 - smoothstep(flatR, shR, d);
          const w = 3.5 * falloff;
          corridorSum[idx] += targetH * w;
          corridorWeight[idx] += w;
          if (falloff > corridorMaxFalloff[idx]) {
            corridorMaxFalloff[idx] = falloff;
          }
        }
      }
    }

    // Blend smoothed roadbed corridors back onto terrain (tapering off on real steep mountains)
    for (let i = 0; i < count; i++) {
      if (this.isSea[i] || corridorWeight[i] <= 1e-5) continue;
      const mTaper = 1.0 - smoothstep(50, 75, this.rawHeights[i]);
      const blend = corridorMaxFalloff[i] * mTaper;
      if (blend <= 0) continue;
      const target = corridorSum[i] / corridorWeight[i];
      this.heights[i] = this.heights[i] * (1 - blend) + target * blend;
    }

    // 4. Water channel & seabed carving (zero Z-fighting)
    for (let i = 0; i < count; i++) {
      if (this.isSea[i]) {
        this.heights[i] = -2.2;
      }
    }

    const carvedMask = new Uint8Array(count);
    const carveToTarget = (idx: number, bedY: number, falloff: number) => {
      if (this.isSea[idx] || this.lrtFlatMask[idx]) return;
      const target = this.heights[idx] * (1 - falloff) + bedY * falloff;
      if (target < this.heights[idx]) {
        this.heights[idx] = target;
        carvedMask[idx] = 1;
      }
    };

    // Linear lowland waterways (Tuen Mun River, TSW Nullah, Yuen Long Nullah, drains)
    const lowlandBedY = RIVER_WATER_LEVEL - 1.6;
    for (const ww of waterGlobal.waterways) {
      if (ww.kind === 'stream' || ww.pts.length < 2) continue;
      const midPt = ww.pts[Math.floor(ww.pts.length / 2)];
      const bankH = this.sampleGrid(this.heights, midPt[0], midPt[1]);
      if (bankH >= 18.0) continue;

      const halfW = Math.max(ww.w * 0.55, 10.0);
      const bankW = halfW + 16.0;
      for (let i = 0; i < ww.pts.length - 1; i++) {
        const ax = ww.pts[i][0];
        const az = ww.pts[i][1];
        const bx = ww.pts[i + 1][0];
        const bz = ww.pts[i + 1][1];
        const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - bankW - minX) / cellSizeX));
        const c1 = Math.min(cols - 1, Math.ceil((Math.max(ax, bx) + bankW - minX) / cellSizeX));
        const r0 = Math.max(0, Math.floor((Math.min(az, bz) - bankW - minZ) / cellSizeZ));
        const r1 = Math.min(rows - 1, Math.ceil((Math.max(az, bz) + bankW - minZ) / cellSizeZ));

        for (let r = r0; r <= r1; r++) {
          const cz = minZ + r * cellSizeZ;
          const rowOff = r * cols;
          for (let c = c0; c <= c1; c++) {
            const idx = rowOff + c;
            const cx = minX + c * cellSizeX;
            const { dist } = pointToSegDist(cx, cz, ax, az, bx, bz);
            if (dist >= bankW) continue;
            const falloff = 1.0 - smoothstep(halfW, bankW, dist);
            carveToTarget(idx, lowlandBedY, falloff);
          }
        }
      }
    }

    // Water area polygons (lowland rivers/ponds/Wetland Park vs highland reservoirs)
    for (const wa of waterGlobal.waterAreas) {
      if (wa.pts.length < 3) continue;
      let minPx = Infinity;
      let maxPx = -Infinity;
      let minPz = Infinity;
      let maxPz = -Infinity;
      let sumX = 0;
      let sumZ = 0;
      let minVertH = Infinity;
      for (const p of wa.pts) {
        if (p[0] < minPx) minPx = p[0];
        if (p[0] > maxPx) maxPx = p[0];
        if (p[1] < minPz) minPz = p[1];
        if (p[1] > maxPz) maxPz = p[1];
        sumX += p[0];
        sumZ += p[1];
        const vh = this.sampleGrid(this.heights, p[0], p[1]);
        if (vh < minVertH) minVertH = vh;
      }
      const cX = sumX / wa.pts.length;
      const cZ = sumZ / wa.pts.length;
      const cBare = this.sampleGrid(this.heights, cX, cZ);
      const isHighland = cBare >= 18.0;
      const bedY = isHighland ? minVertH - 2.0 : lowlandBedY;

      const pad = 8.0;
      const c0 = Math.max(0, Math.floor((minPx - pad - minX) / cellSizeX));
      const c1 = Math.min(cols - 1, Math.ceil((maxPx + pad - minX) / cellSizeX));
      const r0 = Math.max(0, Math.floor((minPz - pad - minZ) / cellSizeZ));
      const r1 = Math.min(rows - 1, Math.ceil((maxPz + pad - minZ) / cellSizeZ));

      for (let r = r0; r <= r1; r++) {
        const cz = minZ + r * cellSizeZ;
        const rowOff = r * cols;
        for (let c = c0; c <= c1; c++) {
          const idx = rowOff + c;
          const cx = minX + c * cellSizeX;
          if (pointInPolygon(cx, cz, wa.pts)) {
            carveToTarget(idx, bedY, 1.0);
          } else {
            // Check edge pad
            let nearEdge = false;
            for (let k = 0; k < wa.pts.length; k++) {
              const a = wa.pts[k];
              const b = wa.pts[(k + 1) % wa.pts.length];
              if (pointToSegDist(cx, cz, a[0], a[1], b[0], b[1]).dist < pad) {
                nearEdge = true;
                break;
              }
            }
            if (nearEdge) carveToTarget(idx, bedY, 0.5);
          }
        }
      }
    }

    let carved = 0;
    for (let i = 0; i < count; i++) carved += carvedMask[i];
    this.carvedRiverCells = carved;
    this.carvedMask = carvedMask;
  }

  /**
   * Shapes the ground to the finished track profile: level with the trackbed on surface track,
   * and never above the rails where a ramp cuts into higher ground.
   */
  public conformToRails(
    tracks: { pts: { x: number; y: number; z: number; bridgeFactor: number; isWaterBridge: boolean }[] }[],
  ): void {
    const { cols, rows, minX, minZ, cellSizeX, cellSizeZ } = this.meta;
    const FLAT = 13;
    const SHOULDER = 28;
    const count = cols * rows;
    const sum = new Float32Array(count);
    const weight = new Float32Array(count);
    const reach = new Float32Array(count);
    const ceiling = new Float32Array(count).fill(Infinity);

    for (const tr of tracks) {
      for (let i = 0; i < tr.pts.length - 1; i++) {
        const a = tr.pts[i];
        const b = tr.pts[i + 1];
        const onGround = a.bridgeFactor < 0.03 && b.bridgeFactor < 0.03 && !a.isWaterBridge && !b.isWaterBridge;
        const c0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - SHOULDER - minX) / cellSizeX));
        const c1 = Math.min(cols - 1, Math.ceil((Math.max(a.x, b.x) + SHOULDER - minX) / cellSizeX));
        const r0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - SHOULDER - minZ) / cellSizeZ));
        const r1 = Math.min(rows - 1, Math.ceil((Math.max(a.z, b.z) + SHOULDER - minZ) / cellSizeZ));
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const idx = r * cols + c;
            if (this.isSea[idx]) continue;
            const { dist, t } = pointToSegDist(minX + c * cellSizeX, minZ + r * cellSizeZ, a.x, a.z, b.x, b.z);
            if (dist >= SHOULDER) continue;
            const railGround = a.y + (b.y - a.y) * t - 0.26;
            if (dist < FLAT) ceiling[idx] = Math.min(ceiling[idx], railGround);
            if (!onGround || this.carvedMask[idx]) continue;
            const f = 1.0 - smoothstep(FLAT, SHOULDER, dist);
            // Squared so the closest track wins where several run side by side
            const w = f * f + 1e-4;
            sum[idx] += railGround * w;
            weight[idx] += w;
            if (f > reach[idx]) reach[idx] = f;
          }
        }
      }
    }

    for (let i = 0; i < count; i++) {
      if (weight[i] > 0) {
        this.heights[i] = this.heights[i] * (1 - reach[i]) + (sum[i] / weight[i]) * reach[i];
      }
      if (this.heights[i] > ceiling[i]) this.heights[i] = ceiling[i];
    }
    this.fillFarTerrain();
    this.lastSnapX = Number.NaN;
  }

  private fillFarTerrain(): void {
    const farGeo = this.farMesh.geometry;
    const farPos = farGeo.attributes.position as THREE.BufferAttribute;
    const colors = farGeo.attributes.color as THREE.BufferAttribute;
    for (let i = 0; i < farPos.count; i++) {
      farPos.setY(i, this.getGroundHeight(farPos.getX(i), farPos.getZ(i)));
    }
    farPos.needsUpdate = true;
    farGeo.computeVertexNormals();
    const farNorm = farGeo.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < farPos.count; i++) {
      this.writeVertexColor(
        colors.array as Float32Array,
        i,
        farPos.getX(i),
        farPos.getZ(i),
        farPos.getY(i),
        farNorm.getX(i),
        farNorm.getY(i),
        farNorm.getZ(i),
      );
    }
    colors.needsUpdate = true;
    farGeo.computeBoundingSphere();
  }

  private writeVertexColor(
    colors: Float32Array,
    vIdx: number,
    x: number,
    z: number,
    h: number,
    nx: number,
    ny: number,
    nz: number,
  ): void {
    void nx;
    void nz;
    const slope = 1.0 - Math.max(0, Math.min(1, ny));
    const n = terrainNoise(x, z);

    let r = 0.55;
    let g = 0.59;
    let b = 0.50;

    if (h < -0.15) {
      // Submerged riverbed / seabed silt
      r = 0.19;
      g = 0.25;
      b = 0.26;
    } else if (h < 2.0) {
      // Coastal concrete embankment / sand edge
      r = 0.56 + n * 0.04;
      g = 0.56 + n * 0.04;
      b = 0.50 + n * 0.03;
    } else if (h < 14.0) {
      // Flat ground: grass verges with worn, dusty patches
      const grassMix = 0.62 + n * 0.34;
      r = 0.52 * (1 - grassMix) + 0.33 * grassMix;
      g = 0.5 * (1 - grassMix) + 0.42 * grassMix;
      b = 0.42 * (1 - grassMix) + 0.21 * grassMix;
    } else if (h < 200.0) {
      // Woodland on the lower slopes
      const k = smoothstep(14, 200, h);
      r = 0.2 + k * 0.05 + n * 0.035;
      g = 0.28 + k * 0.03 + n * 0.04;
      b = 0.14 + k * 0.03 + n * 0.02;
    } else {
      // Scrub and rough grass, thinning towards the bare granite of the Castle Peak ridges
      const k = smoothstep(200, 580, h);
      r = 0.25 + k * 0.18 + n * 0.05;
      g = 0.31 + k * 0.1 + n * 0.04;
      b = 0.17 + k * 0.12 + n * 0.03;
    }

    // Exposed steep granite slope outcrops
    if (h > 30 && slope > 0.18) {
      const rockMix = smoothstep(0.18, 0.55, slope) * (0.25 + 0.5 * smoothstep(-0.2, 0.7, n));
      r = r * (1 - rockMix) + (0.55 + n * 0.04) * rockMix;
      g = g * (1 - rockMix) + (0.52 + n * 0.03) * rockMix;
      b = b * (1 - rockMix) + (0.47 + n * 0.03) * rockMix;
    }

    // Convert sRGB-authored color into linear working space for Three.js PBR
    this._tmpColor.setRGB(
      Math.max(0, Math.min(1, r)),
      Math.max(0, Math.min(1, g)),
      Math.max(0, Math.min(1, b)),
      THREE.SRGBColorSpace,
    );
    const off = vIdx * 3;
    colors[off] = this._tmpColor.r;
    colors[off + 1] = this._tmpColor.g;
    colors[off + 2] = this._tmpColor.b;
  }

  private buildTerrainMeshes(): void {
    const { minX, minZ, widthMeters, depthMeters } = this.meta;

    // 1. Far full-region terrain mesh (Castle Peak / Tai Lam / Kau Keng Shan silhouettes)
    const farGeo = new THREE.PlaneGeometry(widthMeters, depthMeters, FAR_SEGS_X, FAR_SEGS_Z);
    farGeo.rotateX(-Math.PI / 2);
    farGeo.translate(minX + widthMeters * 0.5, 0, minZ + depthMeters * 0.5);

    farGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(new Float32Array(farGeo.attributes.position.count * 3), 3),
    );

    const farMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    applyWorldDetail(farMat, 'grass', { metres: 9, strength: 0.6 });
    this.farMesh = new THREE.Mesh(farGeo, farMat);
    this.farMesh.name = 'FarTerrain';
    this.farMesh.receiveShadow = true;
    this.group.add(this.farMesh);
    this.fillFarTerrain();

    // 2. Near high-resolution dynamic terrain patch (1.6km x 1.6km, snapped to 64m)
    const nearGeo = new THREE.PlaneGeometry(NEAR_PATCH_SIZE, NEAR_PATCH_SIZE, NEAR_SEGS, NEAR_SEGS);
    nearGeo.rotateX(-Math.PI / 2);
    const nearColors = new Float32Array(nearGeo.attributes.position.count * 3);
    nearGeo.setAttribute('color', new THREE.BufferAttribute(nearColors, 3));

    const nearMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.0,
    });
    applyWorldDetail(nearMat, 'grass', { metres: 9, strength: 0.6 });
    this.nearMesh = new THREE.Mesh(nearGeo, nearMat);
    this.nearMesh.name = 'NearTerrain';
    this.nearMesh.receiveShadow = true;
    this.group.add(this.nearMesh);
  }

  private updateNearPatch(snapX: number, snapZ: number): void {
    const geo = this.nearMesh.geometry as THREE.BufferGeometry;
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const col = geo.attributes.color as THREE.BufferAttribute;
    const step = NEAR_PATCH_SIZE / NEAR_SEGS;
    const half = NEAR_PATCH_SIZE * 0.5;

    for (let iz = 0; iz <= NEAR_SEGS; iz++) {
      const localZ = -half + iz * step;
      const worldZ = snapZ + localZ;
      const onBorderZ = iz === 0 || iz === NEAR_SEGS;
      for (let ix = 0; ix <= NEAR_SEGS; ix++) {
        const idx = iz * (NEAR_SEGS + 1) + ix;
        const localX = -half + ix * step;
        const worldX = snapX + localX;
        const onBorder = onBorderZ || ix === 0 || ix === NEAR_SEGS;
        const h = this.getGroundHeight(worldX, worldZ) - (onBorder ? 0.65 : 0.0);
        pos.setXYZ(idx, localX, h, localZ);
      }
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
    const norm = geo.attributes.normal as THREE.BufferAttribute;
    const colArr = col.array as Float32Array;
    for (let i = 0; i < pos.count; i++) {
      const wx = snapX + pos.getX(i);
      const wz = snapZ + pos.getZ(i);
      this.writeVertexColor(colArr, i, wx, wz, pos.getY(i), norm.getX(i), norm.getY(i), norm.getZ(i));
    }
    col.needsUpdate = true;
    geo.computeBoundingSphere();
    this.nearMesh.position.set(snapX, 0, snapZ);
  }

  private buildWaterMeshes(waterGlobal: WaterGlobalData): void {
    this.seaNormalTex = createWaterNormalTexture();
    this.riverNormalTex = createRiverNormalTexture(this.seaNormalTex);

    // 1. Castle Peak Bay / Deep Bay horizon sea plane
    const seaGeo = new THREE.PlaneGeometry(28000, 28000);
    seaGeo.rotateX(-Math.PI / 2);
    const seaMat = new THREE.MeshStandardMaterial({
      color: 0x1d3f45,
      roughness: 0.16,
      metalness: 0.0,
      normalMap: this.seaNormalTex,
      normalScale: new THREE.Vector2(0.18, 0.18),
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.seaMesh = new THREE.Mesh(seaGeo, seaMat);
    this.seaMesh.name = 'CastlePeakBaySea';
    this.seaMesh.position.set(1800, SEA_LEVEL, -1000);
    this.group.add(this.seaMesh);

    // 2. Merged river / nullah / wetland water geometry
    const parts: THREE.BufferGeometry[] = [];
    const pos: number[] = [];
    const norm: number[] = [];
    const uv: number[] = [];

    // Linear waterway ribbons (widened by +3m so embankments overlap neatly)
    for (const ww of waterGlobal.waterways) {
      if (ww.kind === 'stream' || ww.pts.length < 2) continue;
      const midPt = ww.pts[Math.floor(ww.pts.length / 2)];
      if (this.getGroundHeight(midPt[0], midPt[1]) >= 18.0) continue;

      const halfW = ww.w * 0.5 + 1.5;
      for (let i = 0; i < ww.pts.length - 1; i++) {
        const ax = ww.pts[i][0];
        const az = ww.pts[i][1];
        const bx = ww.pts[i + 1][0];
        const bz = ww.pts[i + 1][1];
        const dx = bx - ax;
        const dz = bz - az;
        const len = Math.hypot(dx, dz);
        if (len < 0.2) continue;
        const nx = (-dz / len) * halfW;
        const nz = (dx / len) * halfW;

        const p0x = ax + nx;
        const p0z = az + nz;
        const p1x = ax - nx;
        const p1z = az - nz;
        const p2x = bx - nx;
        const p2z = bz - nz;
        const p3x = bx + nx;
        const p3z = bz + nz;

        pushUpwardTri(pos, norm, uv, p0x, p0z, p1x, p1z, p2x, p2z, RIVER_WATER_LEVEL);
        pushUpwardTri(pos, norm, uv, p0x, p0z, p2x, p2z, p3x, p3z, RIVER_WATER_LEVEL);
      }
    }

    // Water area polygons (triangulated)
    for (const wa of waterGlobal.waterAreas) {
      if (wa.pts.length < 3) continue;
      const contour: THREE.Vector2[] = [];
      let sumX = 0;
      let sumZ = 0;
      let minVertH = Infinity;
      for (const p of wa.pts) {
        if (contour.length > 0) {
          const prev = contour[contour.length - 1];
          if (Math.hypot(p[0] - prev.x, p[1] - prev.y) < 0.15) continue;
        }
        contour.push(new THREE.Vector2(p[0], p[1]));
        sumX += p[0];
        sumZ += p[1];
        const vh = this.getGroundHeight(p[0], p[1]);
        if (vh < minVertH) minVertH = vh;
      }
      if (contour.length < 3) continue;
      if (contour[0].distanceTo(contour[contour.length - 1]) < 0.15) {
        contour.pop();
      }
      if (contour.length < 3) continue;

      const cX = sumX / wa.pts.length;
      const cZ = sumZ / wa.pts.length;
      const isHighland = this.getGroundHeight(cX, cZ) >= 16.0;
      const waterY = isHighland ? minVertH + 0.2 : RIVER_WATER_LEVEL;

      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      for (const [ia, ib, ic] of tris) {
        const a = contour[ia];
        const b = contour[ib];
        const c = contour[ic];
        pushUpwardTri(pos, norm, uv, a.x, a.y, b.x, b.y, c.x, c.y, waterY);
      }
    }

    if (pos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      parts.push(g);
    }

    const merged = parts.length > 0 ? mergeGeometries(parts, false) : null;
    for (const p of parts) p.dispose();

    if (merged) {
      const riverMat = new THREE.MeshStandardMaterial({
        color: 0x35483f,
        roughness: 0.14,
        metalness: 0.0,
        normalMap: this.riverNormalTex,
        normalScale: new THREE.Vector2(0.14, 0.14),
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
      });
      this.riverMesh = new THREE.Mesh(merged, riverMat);
      this.riverMesh.name = 'RiversAndNullahs';
      this.group.add(this.riverMesh);
    }
  }

  /** Lays aerial photographs over the ground along the line. */
  public attachPhotoGround(photo: PhotoGround): void {
    this.photo = photo;
    for (const m of [this.farMesh, this.nearMesh]) photo.maskMaterial(m.material as THREE.Material);
    this.group.add(photo.group);
  }

  public get photoGround(): PhotoGround | null {
    return this.photo;
  }

  public update(focusX: number, focusZ: number, dt: number): void {
    this.photo?.update(focusX, focusZ);
    const snapX = Math.round(focusX / NEAR_SNAP) * NEAR_SNAP;
    const snapZ = Math.round(focusZ / NEAR_SNAP) * NEAR_SNAP;
    if (snapX !== this.lastSnapX || snapZ !== this.lastSnapZ) {
      this.lastSnapX = snapX;
      this.lastSnapZ = snapZ;
      this.updateNearPatch(snapX, snapZ);
    }

    // Subtle animated water ripples
    this.seaNormalTex.offset.x = (this.seaNormalTex.offset.x + dt * 0.012) % 1;
    this.seaNormalTex.offset.y = (this.seaNormalTex.offset.y + dt * 0.008) % 1;
    this.riverNormalTex.offset.x = (this.riverNormalTex.offset.x + dt * 0.03) % 1;
    this.riverNormalTex.offset.y = (this.riverNormalTex.offset.y + dt * 0.018) % 1;
  }

  public getTerrainStats(): TerrainStats {
    let peak = 0;
    let rawMax = 0;
    for (let i = 0; i < this.heights.length; i++) {
      if (this.heights[i] > peak) peak = this.heights[i];
      if (this.rawHeights[i] > rawMax) rawMax = this.rawHeights[i];
    }
    return {
      peakHeight: peak,
      rawMaxHeight: rawMax,
      siuHongHeight: this.getGroundHeight(0, 0),
      siuHongRawHeight: this.getRawHeight(0, 0),
      yuenLongHeight: this.getGroundHeight(5770, -3815),
      yuenLongRawHeight: this.getRawHeight(5770, -3815),
      tmPierHeight: this.getGroundHeight(-1248, 4279),
      tswHeight: this.getGroundHeight(2825, -4230),
      seaCells: this.seaCells,
      carvedRiverCells: this.carvedRiverCells,
    };
  }

  public dispose(): void {
    this.photo?.dispose();
    this.farMesh?.geometry.dispose();
    (this.farMesh?.material as THREE.Material | undefined)?.dispose();
    this.nearMesh?.geometry.dispose();
    (this.nearMesh?.material as THREE.Material | undefined)?.dispose();
    this.seaMesh?.geometry.dispose();
    (this.seaMesh?.material as THREE.Material | undefined)?.dispose();
    this.riverMesh?.geometry.dispose();
    (this.riverMesh?.material as THREE.Material | undefined)?.dispose();
    this.seaNormalTex?.dispose();
    this.riverNormalTex?.dispose();
  }
}
