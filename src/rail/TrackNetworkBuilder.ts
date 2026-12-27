import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { applyWorldDetail } from '../world/SurfaceDetail';
import type { TerrainSystem } from '../world/TerrainSystem';
import type { LrtCrossing, LrtData, LrtRoute } from '../world/types';
import {
  createColorBuffers,
  createUvBuffers,
  finalizeColorGeometry,
  finalizeUvGeometry,
  pushHorizontalTexturedQuad,
  pushLocalBox,
  pushQuadColor,
  srgbHexToLinear,
} from './geometryUtils';
import type { EvaluatedRailPoint, RailElevationModel } from './RailElevationModel';
import { SharedRailTextures } from './StationSignTextures';

const SECTOR_SIZE = 1000;
const LOAD_RADIUS = 1650;
const UNLOAD_RADIUS = 1900;
const TELEPORT_UNLOAD_RADIUS = 1700;

const HALF_GAUGE = 1.435 * 0.5; // Standard 1435mm HK Light Rail gauge
const RAIL_HEAD_W = 0.08;
const RAIL_H = 0.14;
const TRACKBED_HALF_W = 1.425; // 2.85m wide
const OHLE_CONTACT_H = 5.2;
const OHLE_MESSENGER_H = 5.85;
const OHLE_SPACING = 32.0;
const MAST_OFFSET = 1.98;
const PIER_SPACING = 25.0;
const SLEEPER_SPACING = 0.72;

interface TrackSegment {
  a: EvaluatedRailPoint;
  b: EvaluatedRailPoint;
  len: number;
  tx: number;
  tz: number;
}

interface SectorData {
  key: string;
  sx: number;
  sz: number;
  centerX: number;
  centerZ: number;
  segs: TrackSegment[];
  crossings: LrtCrossing[];
}

interface LoadedSector {
  key: string;
  centerX: number;
  centerZ: number;
  group: THREE.Group;
  crossingIds: number[];
}

export interface TrackNetworkStats {
  loadedSectors: number;
  totalSectors: number;
  totalCrossings: number;
  activeRouteRef: string;
  activeRouteDir: number;
}

function createOhleMastGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // Main vertical steel H-mast positioned at origin (0, 0..6.2, 0), cantilever reaches +X to track center
  const mast = new THREE.BoxGeometry(0.18, 6.4, 0.18).toNonIndexed();
  mast.translate(0, 3.0, 0);
  parts.push(mast);

  // Base flange plate
  const base = new THREE.BoxGeometry(0.46, 0.16, 0.46).toNonIndexed();
  base.translate(0, -0.1, 0);
  parts.push(base);

  // Upper diagonal bracket reaching inward (-X toward track center at -1.95m)
  const stayArm = new THREE.BoxGeometry(2.18, 0.065, 0.065).toNonIndexed();
  stayArm.rotateZ(0.29);
  stayArm.translate(-1.02, 5.56, 0);
  parts.push(stayArm);

  // Lower horizontal registration arm
  const regArm = new THREE.BoxGeometry(2.12, 0.06, 0.06).toNonIndexed();
  regArm.translate(-1.04, OHLE_CONTACT_H + 0.06, 0);
  parts.push(regArm);

  // Ceramic insulator knob near mast
  const ins = new THREE.CylinderGeometry(0.075, 0.075, 0.24, 6).toNonIndexed();
  ins.rotateZ(Math.PI / 2);
  ins.translate(-0.32, OHLE_CONTACT_H + 0.06, 0);
  parts.push(ins);

  const merged = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return merged;
}

function createPierTemplate(): THREE.BufferGeometry {
  // Unit-height column (y in [0, 1]) scaled dynamically per instance to groundY - 2.0m
  const g = new THREE.CylinderGeometry(0.68, 0.82, 1.0, 8).toNonIndexed();
  g.translate(0, 0.5, 0);
  return g;
}

function pushTrackRibbon(
  buf: ReturnType<typeof createColorBuffers>,
  a: EvaluatedRailPoint,
  b: EvaluatedRailPoint,
  tx: number,
  tz: number,
  halfW: number,
  yTopOff: number,
  yBotOff: number,
  r: number,
  g: number,
  bb: number,
  withSkirts: boolean,
): void {
  const lx = tz;
  const lz = -tx;

  const aTop = a.y + yTopOff;
  const bTop = b.y + yTopOff;
  const aBot = a.y + yBotOff;
  const bBot = b.y + yBotOff;

  const aLx = a.x + lx * halfW;
  const aLz = a.z + lz * halfW;
  const aRx = a.x - lx * halfW;
  const aRz = a.z - lz * halfW;
  const bLx = b.x + lx * halfW;
  const bLz = b.z + lz * halfW;
  const bRx = b.x - lx * halfW;
  const bRz = b.z - lz * halfW;

  pushQuadColor(
    buf,
    aLx, aTop, aLz,
    aRx, aTop, aRz,
    bRx, bTop, bRz,
    bLx, bTop, bLz,
    0, 1, 0,
    r, g, bb,
  );

  if (withSkirts) {
    // Left face (+L)
    pushQuadColor(
      buf,
      aLx, aBot, aLz,
      aLx, aTop, aLz,
      bLx, bTop, bLz,
      bLx, bBot, bLz,
      lx, 0.2, lz,
      r * 0.82, g * 0.82, bb * 0.82,
    );
    // Right face (-L)
    pushQuadColor(
      buf,
      aRx, aBot, aRz,
      bRx, bBot, bRz,
      bRx, bTop, bRz,
      aRx, aTop, aRz,
      -lx, 0.2, -lz,
      r * 0.82, g * 0.82, bb * 0.82,
    );
  }
}

export class TrackNetworkBuilder {
  public readonly group = new THREE.Group();

  private readonly terrain: TerrainSystem;
  private readonly elevation: RailElevationModel;
  private readonly lrtData: LrtData;
  private readonly textures: SharedRailTextures;

  private readonly sectors = new Map<string, SectorData>();
  private readonly loaded = new Map<string, LoadedSector>();
  private readonly crossingLensSlots = new Map<
    number,
    {
      proceedInst: THREE.InstancedMesh;
      stopInst: THREE.InstancedMesh;
      index: number;
      baseMatrix: THREE.Matrix4;
    }
  >();
  private readonly crossingAspects = new Map<number, 'proceed' | 'stop' | 'off'>();
  private readonly _zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  // Shared global templates & materials (disposed only on TrackNetworkBuilder.dispose())
  private readonly railMat: THREE.MeshStandardMaterial;
  private readonly bedMat: THREE.MeshStandardMaterial;
  private readonly viaductMat: THREE.MeshStandardMaterial;
  private readonly pierMat: THREE.MeshStandardMaterial;
  private readonly ohleMat: THREE.MeshStandardMaterial;
  private readonly wireMat: THREE.MeshBasicMaterial;
  private readonly sleeperMat: THREE.MeshStandardMaterial;
  private readonly crossingPoleMat: THREE.MeshStandardMaterial;
  private readonly yellowBoxMat: THREE.MeshBasicMaterial;
  private readonly signalProceedMat: THREE.MeshBasicMaterial;
  private readonly signalStopMat: THREE.MeshBasicMaterial;

  private readonly mastTemplate: THREE.BufferGeometry;
  private readonly pierTemplate: THREE.BufferGeometry;
  private readonly lensGeo: THREE.PlaneGeometry;

  private routeHighlightMesh: THREE.Mesh | null = null;
  private routeHighlightVisible = false;
  private activeRouteRef = '505';
  private activeRouteDir = 0;
  private readonly _tmpColor = new THREE.Color();
  private readonly _tmpMatrix = new THREE.Matrix4();
  private readonly _tmpPos = new THREE.Vector3();
  private readonly _tmpQuat = new THREE.Quaternion();
  private readonly _tmpScale = new THREE.Vector3();
  private readonly loadRadius: number;
  private readonly unloadRadius: number;
  private readonly teleportUnloadRadius: number;
  private readonly _upAxis = new THREE.Vector3(0, 1, 0);

  constructor(
    terrain: TerrainSystem,
    elevation: RailElevationModel,
    lrtData: LrtData,
    textures: SharedRailTextures,
    radiusOptions?: { loadRadius?: number; unloadRadius?: number; teleportUnloadRadius?: number },
  ) {
    this.group.name = 'TrackNetworkBuilder';
    this.loadRadius = radiusOptions?.loadRadius ?? LOAD_RADIUS;
    this.unloadRadius = radiusOptions?.unloadRadius ?? UNLOAD_RADIUS;
    this.teleportUnloadRadius = radiusOptions?.teleportUnloadRadius ?? TELEPORT_UNLOAD_RADIUS;
    this.terrain = terrain;
    this.elevation = elevation;
    this.lrtData = lrtData;
    this.textures = textures;

    this.railMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.34,
      metalness: 0.72,
    });
    this.bedMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.viaductMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.05,
    });
    this.pierMat = new THREE.MeshStandardMaterial({
      color: 0xc2c6ca,
      roughness: 0.9,
      metalness: 0.04,
    });
    // The real masts are painted a rusty orange-brown
    this.ohleMat = new THREE.MeshStandardMaterial({
      color: 0xa0592c,
      roughness: 0.6,
      metalness: 0.15,
    });
    this.wireMat = new THREE.MeshBasicMaterial({
      color: 0x262c32,
      side: THREE.DoubleSide,
    });
    this.sleeperMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.02,
    });
    this.crossingPoleMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.65,
      metalness: 0.4,
    });
    this.yellowBoxMat = new THREE.MeshBasicMaterial({
      map: this.textures.yellowBoxTexture,
      transparent: true,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      depthWrite: false,
    });
    this.signalProceedMat = new THREE.MeshBasicMaterial({
      map: this.textures.signalProceedTexture,
    });
    this.signalStopMat = new THREE.MeshBasicMaterial({
      map: this.textures.signalStopTexture,
    });

    applyWorldDetail(this.bedMat, 'ballast', { metres: 2.6, strength: 0.95 });
    applyWorldDetail(this.sleeperMat, 'concrete', { metres: 1.7, strength: 0.7 });
    applyWorldDetail(this.viaductMat, 'concrete', { metres: 6, strength: 0.7 });
    applyWorldDetail(this.pierMat, 'concrete', { metres: 6, strength: 0.7 });

    this.mastTemplate = createOhleMastGeometry();
    this.pierTemplate = createPierTemplate();
    this.lensGeo = new THREE.PlaneGeometry(0.46, 0.46);

    this.partitionSectors();
    // Initialize crossing aspects (mix proceed/stop slightly for visual verification)
    for (let i = 0; i < lrtData.crossings.length; i++) {
      const c = lrtData.crossings[i];
      this.crossingAspects.set(c.id, i % 5 === 2 ? 'stop' : 'proceed');
    }

    this.setSelectedRoute('505', 0);
  }

  private partitionSectors(): void {
    const getOrCreate = (mx: number, mz: number): SectorData => {
      const sx = Math.floor(mx / SECTOR_SIZE);
      const sz = Math.floor(mz / SECTOR_SIZE);
      const key = `${sx},${sz}`;
      let s = this.sectors.get(key);
      if (!s) {
        s = {
          key,
          sx,
          sz,
          centerX: (sx + 0.5) * SECTOR_SIZE,
          centerZ: (sz + 0.5) * SECTOR_SIZE,
          segs: [],
          crossings: [],
        };
        this.sectors.set(key, s);
      }
      return s;
    };

    for (const tr of this.elevation.tracks) {
      const pts = tr.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.08) continue;
        const s = getOrCreate((a.x + b.x) * 0.5, (a.z + b.z) * 0.5);
        s.segs.push({ a, b, len, tx: dx / len, tz: dz / len });
      }
    }

    for (const c of this.lrtData.crossings) {
      const s = getOrCreate(c.x, c.z);
      s.crossings.push(c);
    }
  }

  public update(focusX: number, focusZ: number, aggressiveUnload = false): void {
    const unloadR = aggressiveUnload ? this.teleportUnloadRadius : this.unloadRadius;

    for (const [key, ls] of this.loaded) {
      if (Math.hypot(ls.centerX - focusX, ls.centerZ - focusZ) > unloadR) {
        this.unloadSector(key, ls);
      }
    }

    for (const [key, sd] of this.sectors) {
      if (this.loaded.has(key)) continue;
      if (Math.hypot(sd.centerX - focusX, sd.centerZ - focusZ) <= this.loadRadius) {
        this.loadSector(sd);
      }
    }
  }

  /** 1 = right of travel, -1 = left, 0 = no safe place here. */
  private pickMastSide(x: number, z: number, tx: number, tz: number): number {
    for (const side of [1, -1]) {
      const px = x - tz * side * MAST_OFFSET;
      const pz = z + tx * side * MAST_OFFSET;
      if (this.elevation.getTrackClearance(px, pz) < MAST_OFFSET - 0.12) continue;
      const nearStation = this.lrtData.stations.some((s) => Math.hypot(s.x - px, s.z - pz) < 75);
      if (side === -1 && nearStation) continue;
      return side;
    }
    return 0;
  }

  private unloadSector(key: string, ls: LoadedSector): void {
    this.group.remove(ls.group);
    for (const cid of ls.crossingIds) {
      this.crossingLensSlots.delete(cid);
    }
    ls.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
        // Dispose sector-owned geometries only (shared templates are disposed in dispose())
        if (obj.geometry !== this.mastTemplate && obj.geometry !== this.pierTemplate && obj.geometry !== this.lensGeo) {
          obj.geometry.dispose();
        }
      }
    });
    this.loaded.delete(key);
  }

  private loadSector(sd: SectorData): void {
    const group = new THREE.Group();
    group.name = `rail_sector_${sd.key}`;

    const bedBuf = createColorBuffers();
    const railBuf = createColorBuffers();
    const sleeperBuf = createColorBuffers();
    const viaductBuf = createColorBuffers();
    const wireBuf = createColorBuffers();
    const crossingBuf = createColorBuffers();

    const mastMatrices: THREE.Matrix4[] = [];
    const pierMatrices: THREE.Matrix4[] = [];

    const [ballastR, ballastG, ballastB] = srgbHexToLinear(0x786859, this._tmpColor);
    const [slabR, slabG, slabB] = srgbHexToLinear(0x7c8288, this._tmpColor);
    const [sleeperR, sleeperG, sleeperB] = srgbHexToLinear(0x93908a, this._tmpColor);
    const [concR, concG, concB] = srgbHexToLinear(0xc5c9ce, this._tmpColor);
    const [parapetR, parapetG, parapetB] = srgbHexToLinear(0xadb4bc, this._tmpColor);
    const [railGuardR, railGuardG, railGuardB] = srgbHexToLinear(0x636d78, this._tmpColor);
    const [poleR, poleG, poleB] = srgbHexToLinear(0x363d45, this._tmpColor);
    const [hoodR, hoodG, hoodB] = srgbHexToLinear(0x16191d, this._tmpColor);

    let ohleAcc = 0;
    let pierAcc = 0;
    let sleeperAcc = 0;

    for (let si = 0; si < sd.segs.length; si++) {
      const seg = sd.segs[si];
      const { a, b, len, tx, tz } = seg;
      const mx = (a.x + b.x) * 0.5;
      const mz = (a.z + b.z) * 0.5;
      const avgBf = (a.bridgeFactor + b.bridgeFactor) * 0.5;
      const isViaduct = avgBf > 0.08;
      const isWaterBr = !isViaduct && (a.isWaterBridge || b.isWaterBridge);

      // Authentic regional trackbed styling
      const isEmbeddedStreet = !isViaduct && !isWaterBr && mx > 3600 && mz > -4250;

      if (isEmbeddedStreet) {
        // Paved track: concrete up to the rail head, with a dark flange groove along each rail
        pushTrackRibbon(viaductBuf, a, b, tx, tz, TRACKBED_HALF_W + 0.35, -0.035, -0.4, slabR, slabG, slabB, true);
        for (const side of [-1, 1]) {
          const off = (HALF_GAUGE - 0.075) * side;
          const ga: EvaluatedRailPoint = { ...a, x: a.x + tz * off, z: a.z - tx * off };
          const gb: EvaluatedRailPoint = { ...b, x: b.x + tz * off, z: b.z - tx * off };
          pushTrackRibbon(railBuf, ga, gb, tx, tz, 0.045, -0.02, -0.03, 0.02, 0.02, 0.02, true);
        }
      } else {
        pushTrackRibbon(bedBuf, a, b, tx, tz, TRACKBED_HALF_W, -0.13, -0.5, ballastR, ballastG, ballastB, true);
      }

      // Dual 1435mm steel rails
      for (const side of [-1, 1]) {
        const lx = tz * side;
        const lz = -tx * side;
        const ra: EvaluatedRailPoint = { ...a, x: a.x + lx * HALF_GAUGE, z: a.z + lz * HALF_GAUGE };
        const rb: EvaluatedRailPoint = { ...b, x: b.x + lx * HALF_GAUGE, z: b.z + lz * HALF_GAUGE };
        // Bright running surface over a rusty web
        pushTrackRibbon(railBuf, ra, rb, tx, tz, RAIL_HEAD_W * 0.5, 0.0, -0.03, 0.42, 0.44, 0.47, true);
        pushTrackRibbon(railBuf, ra, rb, tx, tz, RAIL_HEAD_W * 0.36, -0.028, -RAIL_H, 0.13, 0.075, 0.045, true);
        pushTrackRibbon(railBuf, ra, rb, tx, tz, RAIL_HEAD_W * 0.85, -RAIL_H + 0.03, -RAIL_H, 0.12, 0.07, 0.045, true);
      }

      // Concrete sleepers on ballasted track
      if (!isEmbeddedStreet) {
        sleeperAcc += len;
        while (sleeperAcc >= SLEEPER_SPACING) {
          sleeperAcc -= SLEEPER_SPACING;
          const t = Math.max(0, Math.min(1, 1 - sleeperAcc / len));
          const px = a.x + (b.x - a.x) * t;
          const py = a.y + (b.y - a.y) * t;
          const pz = a.z + (b.z - a.z) * t;
          pushLocalBox(
            sleeperBuf,
            px, py, pz,
            tx, tz,
            -0.11, 0.11,
            -0.17, -0.07,
            -1.08, 1.08,
            sleeperR, sleeperG, sleeperB,
          );
        }
      }

      // Elevated viaduct box girder + acoustic parapets OR waterway bridge deck + guardrails
      if (isViaduct) {
        pushTrackRibbon(viaductBuf, a, b, tx, tz, 2.1, -0.2, -1.25, concR, concG, concB, true);
        for (const side of [-1, 1]) {
          const lx = tz * side;
          const lz = -tx * side;
          const off = 2.02;
          const pa: EvaluatedRailPoint = { ...a, x: a.x + lx * off, z: a.z + lz * off };
          const pb: EvaluatedRailPoint = { ...b, x: b.x + lx * off, z: b.z + lz * off };
          pushTrackRibbon(viaductBuf, pa, pb, tx, tz, 0.13, 0.92, -0.25, parapetR, parapetG, parapetB, true);
        }
      } else if (isWaterBr) {
        pushTrackRibbon(viaductBuf, a, b, tx, tz, 1.82, -0.18, -0.72, concR, concG, concB, true);
        for (const side of [-1, 1]) {
          const lx = tz * side;
          const lz = -tx * side;
          const off = 1.74;
          const pa: EvaluatedRailPoint = { ...a, x: a.x + lx * off, z: a.z + lz * off };
          const pb: EvaluatedRailPoint = { ...b, x: b.x + lx * off, z: b.z + lz * off };
          pushTrackRibbon(viaductBuf, pa, pb, tx, tz, 0.08, 0.85, -0.18, railGuardR, railGuardG, railGuardB, true);
        }
      }

      // Viaduct concrete piers every ~25m extending strictly down to groundY - 2.0m
      if (avgBf > 0.32) {
        pierAcc += len;
        if (pierAcc >= PIER_SPACING) {
          pierAcc %= PIER_SPACING;
          const px = mx;
          const pz = mz;
          const topY = (a.y + b.y) * 0.5 - 1.15;
          const gY = this.terrain.getGroundHeight(px, pz) - 2.0;
          const h = topY - gY;
          if (h > 1.2) {
            this._tmpPos.set(px, gY, pz);
            this._tmpQuat.identity();
            this._tmpScale.set(1, h, 1);
            this._tmpMatrix.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
            pierMatrices.push(this._tmpMatrix.clone());
          }
        }
      }

      // OHLE contact wire (+5.2m) & catenary messenger wire (+5.85m)
      pushTrackRibbon(wireBuf, a, b, tx, tz, 0.025, OHLE_CONTACT_H, OHLE_CONTACT_H - 0.02, 0.15, 0.17, 0.2, false);
      pushTrackRibbon(wireBuf, a, b, tx, tz, 0.02, OHLE_MESSENGER_H, OHLE_MESSENGER_H - 0.02, 0.15, 0.17, 0.2, false);

      // OHLE steel masts every ~32m placed on RIGHT (outer) side of track (away from left-hand platforms)
      ohleAcc += len;
      if (ohleAcc >= OHLE_SPACING) {
        ohleAcc %= OHLE_SPACING;
        // Prefer the right-hand side; never stand a mast inside another track's clearance
        const side = this.pickMastSide(mx, mz, tx, tz);
        if (side !== 0) {
          const rx = -tz * side;
          const rz = tx * side;
          const baseY = (a.y + b.y) * 0.5 - 0.18;
          // Mast local -X points back to the track centre
          this._tmpPos.set(mx + rx * MAST_OFFSET, baseY, mz + rz * MAST_OFFSET);
          this._tmpQuat.setFromAxisAngle(this._upAxis, Math.atan2(-rz, rx));
          this._tmpScale.set(1, 1, 1);
          this._tmpMatrix.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
          mastMatrices.push(this._tmpMatrix.clone());
        }
      }
    }

    // 120 Level Crossings: 1 merged yellow-box mesh + 2 instanced signal lens meshes per sector
    const loadedCrossingIds: number[] = [];
    const yellowBoxBuf = createUvBuffers();
    const lensEntries: { id: number; matrix: THREE.Matrix4; aspect: 'proceed' | 'stop' | 'off' }[] = [];

    for (let ci = 0; ci < sd.crossings.length; ci++) {
      const c = sd.crossings[ci];
      const sample = this.elevation.sampleRailTopAt(c.x, c.z);
      const yBox = sample.y - 0.08;
      const tx = Math.cos(c.angle);
      const tz = Math.sin(c.angle);

      pushHorizontalTexturedQuad(yellowBoxBuf, c.x, yBox, c.z, tx, tz, 10.0, 8.0);

      // Signal pole placed 2.35m right of track, 4.0m before crossing
      const rx = -tz;
      const rz = tx;
      const sx = c.x - tx * 4.0 + rx * 2.35;
      const sz = c.z - tz * 4.0 + rz * 2.35;
      const gY = Math.min(sample.y, this.terrain.getGroundHeight(sx, sz)) - 0.6;

      pushLocalBox(
        crossingBuf,
        sx, 0, sz,
        tx, tz,
        -0.07, 0.07,
        gY, sample.y + 3.65,
        -0.07, 0.07,
        poleR, poleG, poleB,
      );
      pushLocalBox(
        crossingBuf,
        sx, sample.y + 3.45, sz,
        tx, tz,
        -0.18, 0.14,
        -0.38, 0.38,
        -0.3, 0.3,
        hoodR, hoodG, hoodB,
      );

      this._tmpPos.set(sx - tx * 0.195, sample.y + 3.45, sz - tz * 0.195);
      this._tmpQuat.setFromAxisAngle(this._upAxis, Math.atan2(-tx, -tz));
      this._tmpScale.set(1, 1, 1);
      const baseMat = new THREE.Matrix4().compose(this._tmpPos, this._tmpQuat, this._tmpScale);
      const aspect = this.crossingAspects.get(c.id) ?? 'proceed';
      lensEntries.push({ id: c.id, matrix: baseMat, aspect });
      loadedCrossingIds.push(c.id);
    }

    const yellowBoxGeo = finalizeUvGeometry(yellowBoxBuf);
    if (yellowBoxGeo) {
      group.add(new THREE.Mesh(yellowBoxGeo, this.yellowBoxMat));
    }

    if (lensEntries.length > 0) {
      const proceedInst = new THREE.InstancedMesh(this.lensGeo, this.signalProceedMat, lensEntries.length);
      const stopInst = new THREE.InstancedMesh(this.lensGeo, this.signalStopMat, lensEntries.length);
      for (let i = 0; i < lensEntries.length; i++) {
        const e = lensEntries[i];
        proceedInst.setMatrixAt(i, e.aspect === 'proceed' ? e.matrix : this._zeroMatrix);
        stopInst.setMatrixAt(i, e.aspect === 'stop' ? e.matrix : this._zeroMatrix);
        this.crossingLensSlots.set(e.id, {
          proceedInst,
          stopInst,
          index: i,
          baseMatrix: e.matrix,
        });
      }
      proceedInst.instanceMatrix.needsUpdate = true;
      stopInst.instanceMatrix.needsUpdate = true;
      group.add(proceedInst);
      group.add(stopInst);
    }

    const bedGeo = finalizeColorGeometry(bedBuf);
    if (bedGeo) {
      const m = new THREE.Mesh(bedGeo, this.bedMat);
      m.receiveShadow = true;
      group.add(m);
    }

    const railGeo = finalizeColorGeometry(railBuf);
    if (railGeo) {
      const m = new THREE.Mesh(railGeo, this.railMat);
      m.receiveShadow = true;
      group.add(m);
    }

    const sleeperGeo = finalizeColorGeometry(sleeperBuf);
    if (sleeperGeo) {
      const m = new THREE.Mesh(sleeperGeo, this.sleeperMat);
      m.receiveShadow = true;
      group.add(m);
    }

    const viaductGeo = finalizeColorGeometry(viaductBuf);
    if (viaductGeo) {
      const m = new THREE.Mesh(viaductGeo, this.viaductMat);
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
    }

    const wireGeo = finalizeColorGeometry(wireBuf);
    if (wireGeo) {
      group.add(new THREE.Mesh(wireGeo, this.wireMat));
    }

    const crossingPoleGeo = finalizeColorGeometry(crossingBuf);
    if (crossingPoleGeo) {
      group.add(new THREE.Mesh(crossingPoleGeo, this.crossingPoleMat));
    }

    if (mastMatrices.length > 0) {
      const inst = new THREE.InstancedMesh(this.mastTemplate, this.ohleMat, mastMatrices.length);
      for (let i = 0; i < mastMatrices.length; i++) inst.setMatrixAt(i, mastMatrices[i]);
      inst.instanceMatrix.needsUpdate = true;
      inst.castShadow = true;
      group.add(inst);
    }

    if (pierMatrices.length > 0) {
      const inst = new THREE.InstancedMesh(this.pierTemplate, this.pierMat, pierMatrices.length);
      for (let i = 0; i < pierMatrices.length; i++) inst.setMatrixAt(i, pierMatrices[i]);
      inst.instanceMatrix.needsUpdate = true;
      inst.castShadow = true;
      inst.receiveShadow = true;
      group.add(inst);
    }

    this.group.add(group);
    this.loaded.set(sd.key, {
      key: sd.key,
      centerX: sd.centerX,
      centerZ: sd.centerZ,
      group,
      crossingIds: loadedCrossingIds,
    });
  }

  /**
   * Milestone 4 traffic signal interface: switches HK Light Rail white vertical/horizontal lens.
   */
  public setCrossingAspect(crossingId: number, aspect: 'proceed' | 'stop' | 'off'): void {
    this.crossingAspects.set(crossingId, aspect);
    const slot = this.crossingLensSlots.get(crossingId);
    if (!slot) return;
    slot.proceedInst.setMatrixAt(slot.index, aspect === 'proceed' ? slot.baseMatrix : this._zeroMatrix);
    slot.stopInst.setMatrixAt(slot.index, aspect === 'stop' ? slot.baseMatrix : this._zeroMatrix);
    slot.proceedInst.instanceMatrix.needsUpdate = true;
    slot.stopInst.instanceMatrix.needsUpdate = true;
  }

  public setRouteHighlightVisible(visible: boolean): void {
    this.routeHighlightVisible = visible;
    if (this.routeHighlightMesh) {
      this.routeHighlightMesh.visible = visible;
    }
  }

  public setWetRails(wet: boolean): void {
    this.railMat.roughness = wet ? 0.14 : 0.34;
    this.railMat.metalness = wet ? 0.85 : 0.72;
    this.bedMat.roughness = wet ? 0.56 : 0.94;
  }

  public setSelectedRoute(routeRef: string, dirIdx = 0): LrtRoute | null {
    const route = this.lrtData.routes.find((r) => r.ref === routeRef);
    if (!route) return null;
    const clampedDir = Math.max(0, Math.min(route.directions.length - 1, dirIdx));
    this.activeRouteRef = route.ref;
    this.activeRouteDir = clampedDir;

    if (this.routeHighlightMesh) {
      this.group.remove(this.routeHighlightMesh);
      this.routeHighlightMesh.geometry.dispose();
      (this.routeHighlightMesh.material as THREE.Material).dispose();
      this.routeHighlightMesh = null;
    }

    const dir = route.directions[clampedDir];
    const evalPts = this.elevation.evaluateRouteDirection(dir);
    const pos: number[] = [];
    const norm: number[] = [];
    const halfW = 1.05;

    for (let i = 0; i < evalPts.length - 1; i++) {
      const a = evalPts[i];
      const b = evalPts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.08) continue;
      const lx = (dz / len) * halfW;
      const lz = (-dx / len) * halfW;
      const ya = a.y + 0.14;
      const yb = b.y + 0.14;

      const aLx = a.x + lx;
      const aLz = a.z + lz;
      const aRx = a.x - lx;
      const aRz = a.z - lz;
      const bLx = b.x + lx;
      const bLz = b.z + lz;
      const bRx = b.x - lx;
      const bRz = b.z - lz;

      pos.push(
        aLx, ya, aLz, aRx, ya, aRz, bRx, yb, bRz,
        aLx, ya, aLz, bRx, yb, bRz, bLx, yb, bLz,
      );
      norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    }

    if (pos.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(route.color),
        transparent: true,
        opacity: 0.62,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -5,
        polygonOffsetUnits: -5,
        depthWrite: false,
      });
      this.routeHighlightMesh = new THREE.Mesh(geo, mat);
      this.routeHighlightMesh.name = `RouteHighlight_${route.ref}`;
      this.routeHighlightMesh.visible = this.routeHighlightVisible;
      this.group.add(this.routeHighlightMesh);
    }

    return route;
  }

  public getStats(): TrackNetworkStats {
    return {
      loadedSectors: this.loaded.size,
      totalSectors: this.sectors.size,
      totalCrossings: this.lrtData.crossings.length,
      activeRouteRef: this.activeRouteRef,
      activeRouteDir: this.activeRouteDir,
    };
  }

  public dispose(): void {
    for (const [key, ls] of Array.from(this.loaded.entries())) {
      this.unloadSector(key, ls);
    }
    if (this.routeHighlightMesh) {
      this.group.remove(this.routeHighlightMesh);
      this.routeHighlightMesh.geometry.dispose();
      (this.routeHighlightMesh.material as THREE.Material).dispose();
      this.routeHighlightMesh = null;
    }
    this.mastTemplate.dispose();
    this.pierTemplate.dispose();
    this.lensGeo.dispose();
    this.railMat.dispose();
    this.bedMat.dispose();
    this.viaductMat.dispose();
    this.pierMat.dispose();
    this.ohleMat.dispose();
    this.wireMat.dispose();
    this.sleeperMat.dispose();
    this.crossingPoleMat.dispose();
    this.yellowBoxMat.dispose();
    this.signalProceedMat.dispose();
    this.signalStopMat.dispose();
  }
}
