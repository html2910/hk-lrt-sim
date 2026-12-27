import * as THREE from 'three';
import { applyWorldDetail } from '../world/SurfaceDetail';
import type { TerrainSystem } from '../world/TerrainSystem';
import type { LrtData, LrtStation } from '../world/types';
import {
  createColorBuffers,
  createUvBuffers,
  finalizeColorGeometry,
  finalizeUvGeometry,
  pushLocalBox,
  pushOrientedTexturedQuad,
  pushQuadColor,
  pushRampBox,
  srgbHexToLinear,
  type ColorBuffers,
} from './geometryUtils';
import type { RailElevationModel } from './RailElevationModel';
import { createStationLightboxTexture, SharedRailTextures } from './StationSignTextures';

const LOAD_RADIUS = 1500;
const UNLOAD_RADIUS = 1750;
const TELEPORT_UNLOAD_RADIUS = 1550;

export const PLATFORM_LENGTH = 45.0; // Accommodates coupled 2-car LRV
export const PLATFORM_HALF_LEN = PLATFORM_LENGTH * 0.5;
export const PLATFORM_INNER_OFFSET = 1.48; // 2.65m car width -> realistic ~15.5cm gap
export const PLATFORM_HEIGHT_ABOVE_RAIL = 0.91;

export interface StationClearanceZone {
  x: number;
  z: number;
  tx: number;
  tz: number;
  halfLen: number;
  lMin: number;
  lMax: number;
  isPodium: boolean;
  podiumDeckTopY: number;
  boundRadius: number;
}

export interface StationStopTarget {
  stationRef: string;
  nameZh: string;
  nameEn: string;
  platformIndex: number;
  routes: string[];
  archType: LrtStation['archType'];
  angle: number;
  railTopY: number;
  platformTopY: number;
  singleCarStop: { x: number; y: number; z: number };
  coupledCarStop: { x: number; y: number; z: number };
  platformBounds: { startDistOffset: number; endDistOffset: number };
}

interface PlatformDef {
  x: number;
  z: number;
  angle: number;
  tx: number;
  tz: number;
  isElevated: boolean;
  railTopY: number;
  platformTopY: number;
  groundY: number;
  width: number;
  routes: string[];
}

interface StationDef {
  station: LrtStation;
  platforms: PlatformDef[];
  targets: StationStopTarget[];
}

interface LoadedStation {
  ref: string;
  x: number;
  z: number;
  group: THREE.Group;
  lightboxTex: THREE.CanvasTexture;
  lightboxMat: THREE.MeshBasicMaterial;
}

export interface StationInfoSummary {
  ref: string;
  nameZh: string;
  nameEn: string;
  archType: LrtStation['archType'];
  routes: string[];
  platformCount: number;
  railTopY: number;
  platformTopY: number;
  isElevated: boolean;
}

/**
 * The shelter found at most stops: mint steel posts along the back whose tops curve over into
 * brackets, a ribbed roof that rises towards the track, and orange beams front and back.
 */
function pushStopCanopy(
  buf: ColorBuffers, p: { x: number; z: number; tx: number; tz: number }, floorY: number,
  lInner: number, lOuter: number, span: number, roof: number, tmp: THREE.Color,
): void {
  const { x: ox, z: oz, tx, tz } = p;
  const mint = srgbHexToLinear(0x7fc4ae, tmp);
  const orange = srgbHexToLinear(0xe9702a, tmp);
  const top = srgbHexToLinear(roof, tmp);
  const under = srgbHexToLinear(0xd9d8cf, tmp);
  const rib = srgbHexToLinear(0xa9a79d, tmp);
  const post = lOuter - 0.3;
  // Roof section from the back edge, round the curve and up to the front edge: [across, height]
  const section: [number, number][] = [];
  for (let k = 0; k <= 5; k++) {
    const a = (k / 5) * (Math.PI / 2);
    section.push([lOuter + 0.12 - (1 - Math.cos(a)) * 0.95, 2.42 + Math.sin(a) * 0.72]);
  }
  section.push([(lInner + lOuter) / 2 - 0.2, 3.26], [lInner + 0.1, 3.42]);

  const at = (s: number, l: number): [number, number] => [ox + tx * s + tz * l, oz + tz * s - tx * l];
  for (let k = 0; k < section.length - 1; k++) {
    const [l0, y0] = section[k];
    const [l1, y1] = section[k + 1];
    const len = Math.hypot(l1 - l0, y1 - y0);
    const nl = (y1 - y0) / len;
    const ny = (l0 - l1) / len;
    const [ax, az] = at(-span, l0);
    const [bx, bz] = at(span, l0);
    const [cx, cz] = at(span, l1);
    const [dx, dz] = at(-span, l1);
    for (const [sign, lift, col] of [[1, 0.05, top], [-1, 0, under]] as const) {
      pushQuadColor(
        buf,
        ax, floorY + y0 + lift, az, bx, floorY + y0 + lift, bz, cx, floorY + y1 + lift, cz, dx, floorY + y1 + lift, dz,
        tz * nl * sign, ny * sign, -tx * nl * sign, col[0], col[1], col[2],
      );
    }
    // Ribs of the sheeting, and the brackets that carry it
    const lm = (l0 + l1) / 2;
    const ym = (y0 + y1) / 2;
    const w = Math.abs(l1 - l0) / 2 + 0.02;
    const h = Math.abs(y1 - y0) / 2;
    for (let s = -span + 0.6; s < span; s += 1.2) {
      pushLocalBox(buf, ox, floorY, oz, tx, tz, s - 0.03, s + 0.03, ym - h * 0.6 - 0.05, ym + h * 0.6 - 0.005, lm - w, lm + w, rib[0], rib[1], rib[2]);
    }
    const thick = k < 5 ? 0.12 : 0.1;
    for (let s = -span + 1.5; s <= span - 1.4; s += (2 * span - 3) / Math.round((2 * span - 3) / 5)) {
      pushLocalBox(buf, ox, floorY, oz, tx, tz, s - 0.07, s + 0.07, ym - h - thick - 0.03, ym + h - 0.03, lm - w, lm + w, mint[0], mint[1], mint[2]);
    }
  }
  for (let s = -span + 1.5; s <= span - 1.4; s += (2 * span - 3) / Math.round((2 * span - 3) / 5)) {
    pushLocalBox(buf, ox, floorY, oz, tx, tz, s - 0.11, s + 0.11, 0, 2.5, post - 0.02, post + 0.24, mint[0], mint[1], mint[2]);
  }
  // Orange beams along both edges
  pushLocalBox(buf, ox, floorY, oz, tx, tz, -span, span, 3.3, 3.5, lInner + 0.04, lInner + 0.14, orange[0], orange[1], orange[2]);
  pushLocalBox(buf, ox, floorY, oz, tx, tz, -span, span, 2.12, 2.4, post + 0.02, post + 0.12, orange[0], orange[1], orange[2]);
  // Mint railings at the back
  for (const y of [0.12, 1.02]) {
    pushLocalBox(buf, ox, floorY, oz, tx, tz, -21, 21, y, y + 0.06, lOuter - 0.1, lOuter - 0.04, mint[0], mint[1], mint[2]);
  }
  for (let s = -21; s <= 21; s += 0.42) {
    pushLocalBox(buf, ox, floorY, oz, tx, tz, s - 0.012, s + 0.012, 0.12, 1.02, lOuter - 0.085, lOuter - 0.055, mint[0], mint[1], mint[2]);
  }
}

export class StationFactory {
  public readonly group = new THREE.Group();

  private readonly terrain: TerrainSystem;
  private readonly elevation: RailElevationModel;
  private readonly textures: SharedRailTextures;
  private readonly routeColorMap = new Map<string, string>();
  private readonly defs = new Map<string, StationDef>();
  private readonly defsList: StationDef[] = [];
  private readonly clearanceZones: StationClearanceZone[] = [];
  private readonly loaded = new Map<string, LoadedStation>();

  // Shared materials across all stations (disposed only in StationFactory.dispose())
  private readonly solidMat: THREE.MeshStandardMaterial;
  private readonly glassMat: THREE.MeshStandardMaterial;
  private readonly vaultRoofMat: THREE.MeshStandardMaterial;
  private readonly emissiveWhiteMat: THREE.MeshBasicMaterial;
  private readonly stationSignsMat: THREE.MeshBasicMaterial;
  private readonly loadRadius: number;
  private readonly unloadRadius: number;
  private readonly teleportUnloadRadius: number;
  private readonly _tmpColor = new THREE.Color();

  constructor(
    terrain: TerrainSystem,
    elevation: RailElevationModel,
    lrtData: LrtData,
    textures: SharedRailTextures,
    radiusOptions?: { loadRadius?: number; unloadRadius?: number; teleportUnloadRadius?: number },
  ) {
    this.group.name = 'StationFactory';
    this.terrain = terrain;
    this.elevation = elevation;
    this.textures = textures;
    this.loadRadius = radiusOptions?.loadRadius ?? LOAD_RADIUS;
    this.unloadRadius = radiusOptions?.unloadRadius ?? UNLOAD_RADIUS;
    this.teleportUnloadRadius = radiusOptions?.teleportUnloadRadius ?? TELEPORT_UNLOAD_RADIUS;

    for (const r of lrtData.routes) {
      this.routeColorMap.set(r.ref, r.color);
    }

    this.solidMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.78,
      metalness: 0.14,
    });
    applyWorldDetail(this.solidMat, 'concrete', { metres: 2.4, strength: 0.55 });
    this.glassMat = new THREE.MeshStandardMaterial({
      color: 0xcbe4f5,
      transparent: true,
      opacity: 0.42,
      roughness: 0.18,
      metalness: 0.2,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.vaultRoofMat = new THREE.MeshStandardMaterial({
      color: 0xdff2f8,
      transparent: true,
      opacity: 0.72,
      roughness: 0.28,
      metalness: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.emissiveWhiteMat = new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
    });
    this.stationSignsMat = new THREE.MeshBasicMaterial({
      map: this.textures.stationSignsAtlas,
    });

    this.buildStationDefs(lrtData);
  }

  private buildStationDefs(lrtData: LrtData): void {
    const rawStopsByRef = new Map<
      string,
      { x: number; z: number; angle: number; isElevated: boolean; routes: string[] }[]
    >();

    for (const route of lrtData.routes) {
      for (const dir of route.directions) {
        for (const st of dir.stops) {
          let list = rawStopsByRef.get(st.stationRef);
          if (!list) {
            list = [];
            rawStopsByRef.set(st.stationRef, list);
          }
          let matched = null;
          for (let i = 0; i < list.length; i++) {
            const p = list[i];
            const dist = Math.hypot(p.x - st.x, p.z - st.z);
            const da = Math.abs(Math.atan2(Math.sin(p.angle - st.angle), Math.cos(p.angle - st.angle)));
            if (dist < 10.0 && da < 0.7) {
              matched = p;
              break;
            }
          }
          if (matched) {
            if (!matched.routes.includes(route.ref)) {
              matched.routes.push(route.ref);
            }
            if (st.isElevated) matched.isElevated = true;
          } else {
            list.push({
              x: st.x,
              z: st.z,
              angle: st.angle,
              isElevated: st.isElevated,
              routes: [route.ref],
            });
          }
        }
      }
    }

    for (const station of lrtData.stations) {
      const stopList = rawStopsByRef.get(station.ref) ?? [
        {
          x: station.x,
          z: station.z,
          angle: station.angle,
          isElevated: station.isElevated,
          routes: [...station.routes],
        },
      ];

      const defaultWidth = station.archType === 'compact_rural' ? 2.6 : 3.6;
      const isPodium = station.archType === 'podium_terminus';
      const platforms: PlatformDef[] = [];
      const targets: StationStopTarget[] = [];

      for (let pi = 0; pi < stopList.length; pi++) {
        const sp = stopList[pi];
        const tx = Math.cos(sp.angle);
        const tz = Math.sin(sp.angle);
        const lx = tz;
        const lz = -tx;

        let width = defaultWidth;
        for (let oj = 0; oj < stopList.length; oj++) {
          if (oj === pi) continue;
          const other = stopList[oj];
          const vx = other.x - sp.x;
          const vz = other.z - sp.z;
          const projS = vx * tx + vz * tz;
          const projL = vx * lx + vz * lz;
          if (Math.abs(projS) < 28 && projL > 0.5 && projL < 12.0) {
            const maxClear = projL - 2.96;
            if (maxClear < width) {
              width = Math.max(1.8, maxClear);
            }
          }
        }

        const railSample = this.elevation.sampleRailTopAt(sp.x, sp.z, sp.isElevated);
        const platformTopY = railSample.y + PLATFORM_HEIGHT_ABOVE_RAIL;

        const pDef: PlatformDef = {
          x: sp.x,
          z: sp.z,
          angle: sp.angle,
          tx,
          tz,
          isElevated: sp.isElevated || station.archType === 'elevated',
          railTopY: railSample.y,
          platformTopY,
          groundY: railSample.groundY,
          width,
          routes: sp.routes,
        };
        platforms.push(pDef);

        const halfLen = isPodium ? 29.0 : 25.0;
        const lMin = isPodium ? -3.0 : -1.8;
        const lMax = PLATFORM_INNER_OFFSET + width + (isPodium ? 1.8 : 1.0);
        this.clearanceZones.push({
          x: sp.x,
          z: sp.z,
          tx,
          tz,
          halfLen,
          lMin,
          lMax,
          isPodium,
          podiumDeckTopY: railSample.y + 6.75,
          boundRadius: Math.hypot(halfLen, Math.max(Math.abs(lMin), Math.abs(lMax))) + 2.0,
        });

        targets.push({
          stationRef: station.ref,
          nameZh: station.nameZh,
          nameEn: station.nameEn,
          platformIndex: pi,
          routes: sp.routes,
          archType: station.archType,
          angle: sp.angle,
          railTopY: railSample.y,
          platformTopY,
          singleCarStop: {
            x: sp.x + tx * 10.5,
            y: railSample.y,
            z: sp.z + tz * 10.5,
          },
          coupledCarStop: {
            x: sp.x + tx * 20.5,
            y: railSample.y,
            z: sp.z + tz * 20.5,
          },
          platformBounds: {
            startDistOffset: -PLATFORM_HALF_LEN,
            endDistOffset: PLATFORM_HALF_LEN,
          },
        });
      }

      const def: StationDef = { station, platforms, targets };
      this.defs.set(station.ref, def);
      this.defsList.push(def);
    }
  }

  public getClearanceZones(): StationClearanceZone[] {
    return this.clearanceZones;
  }

  public update(focusX: number, focusZ: number, aggressiveUnload = false): void {
    const unloadR = aggressiveUnload ? this.teleportUnloadRadius : this.unloadRadius;

    for (const [ref, ls] of this.loaded) {
      if (Math.hypot(ls.x - focusX, ls.z - focusZ) > unloadR) {
        this.unloadStation(ref, ls);
      }
    }

    for (let i = 0; i < this.defsList.length; i++) {
      const def = this.defsList[i];
      if (this.loaded.has(def.station.ref)) continue;
      if (Math.hypot(def.station.x - focusX, def.station.z - focusZ) <= this.loadRadius) {
        this.loadStation(def);
      }
    }
  }

  private unloadStation(ref: string, ls: LoadedStation): void {
    this.group.remove(ls.group);
    ls.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
      }
    });
    ls.lightboxTex.dispose();
    ls.lightboxMat.dispose();
    this.loaded.delete(ref);
  }

  private loadStation(def: StationDef): void {
    const { station, platforms } = def;
    const arch = station.archType;
    const group = new THREE.Group();
    group.name = `station_${station.ref}`;

    const solidBuf = createColorBuffers();
    const glassBuf = createColorBuffers();
    const vaultBuf = createColorBuffers();
    const lightStripBuf = createColorBuffers();
    // Batched textured sign buffers: at most 2 extra Draw Calls per station (instead of ~16–40!)
    const lightboxBuf = createUvBuffers();
    const signsBuf = createUvBuffers();

    const lightboxTex = createStationLightboxTexture(station, this.routeColorMap);
    const lightboxMat = new THREE.MeshBasicMaterial({ map: lightboxTex });

    const [deckR, deckG, deckB] = srgbHexToLinear(0xbec3c9, this._tmpColor);
    const [skirtR, skirtG, skirtB] = srgbHexToLinear(0x8a9199, this._tmpColor);
    const [yellowR, yellowG, yellowB] = srgbHexToLinear(0xfacc15, this._tmpColor);
    const [tactileR, tactileG, tactileB] = srgbHexToLinear(0xd6be54, this._tmpColor);
    const [darkSteelR, darkSteelG, darkSteelB] = srgbHexToLinear(0x3f4752, this._tmpColor);
    const [podiumR, podiumG, podiumB] = srgbHexToLinear(0xcfd4da, this._tmpColor);
    const [podiumTrimR, podiumTrimG, podiumTrimB] = srgbHexToLinear(0x64748b, this._tmpColor);
    const [orangeR, orangeG, orangeB] = srgbHexToLinear(0xf97316, this._tmpColor);
    const [greenR, greenG, greenB] = srgbHexToLinear(0x16a34a, this._tmpColor);
    const [benchR, benchG, benchB] = srgbHexToLinear(0x6e7b8b, this._tmpColor);
    const [boxBodyR, boxBodyG, boxBodyB] = srgbHexToLinear(0x1e293b, this._tmpColor);
    const [towerR, towerG, towerB] = srgbHexToLinear(0x94a3b8, this._tmpColor);

    for (let pi = 0; pi < platforms.length; pi++) {
      const p = platforms[pi];
      const { x: ox, z: oz, tx, tz, railTopY, platformTopY, width: W } = p;
      const lx = tz;
      const lz = -tx;
      const lInner = PLATFORM_INNER_OFFSET;
      const lOuter = PLATFORM_INNER_OFFSET + W;
      const lMid = 0.5 * (lInner + lOuter);
      const isElev = arch === 'elevated' || p.isElevated;

      const minEdgeGround = Math.min(
        this.terrain.getGroundHeight(ox + tx * 20 + lx * lOuter, oz + tz * 20 + lz * lOuter),
        this.terrain.getGroundHeight(ox - tx * 20 + lx * lOuter, oz - tz * 20 + lz * lOuter),
        p.groundY,
      );
      const deckBaseY = isElev ? platformTopY - 1.1 : minEdgeGround - 2.0;

      // 1. Concrete Platform Deck (45m)
      pushLocalBox(
        solidBuf, ox, 0, oz, tx, tz,
        -PLATFORM_HALF_LEN, PLATFORM_HALF_LEN,
        deckBaseY, platformTopY - 0.08,
        lInner, lOuter,
        skirtR, skirtG, skirtB,
      );
      pushLocalBox(
        solidBuf, ox, 0, oz, tx, tz,
        -PLATFORM_HALF_LEN, PLATFORM_HALF_LEN,
        platformTopY - 0.08, platformTopY,
        lInner - 0.02, lOuter,
        deckR, deckG, deckB,
      );

      // 2. Yellow safety line & tactile paving strip
      pushLocalBox(
        solidBuf, ox, platformTopY, oz, tx, tz,
        -PLATFORM_HALF_LEN + 0.1, PLATFORM_HALF_LEN - 0.1,
        0.005, 0.022,
        lInner + 0.25, lInner + 0.42,
        yellowR, yellowG, yellowB,
      );
      pushLocalBox(
        solidBuf, ox, platformTopY, oz, tx, tz,
        -PLATFORM_HALF_LEN + 0.1, PLATFORM_HALF_LEN - 0.1,
        0.004, 0.02,
        lInner + 0.48, lInner + 0.72,
        tactileR, tactileG, tactileB,
      );

      // 3. End access ramps on non-elevated stations
      if (!isElev) {
        const rampBaseS = platformTopY - 0.92;
        pushRampBox(
          solidBuf, ox, oz, tx, tz,
          -PLATFORM_HALF_LEN - 4.5, minEdgeGround - 1.2, Math.max(minEdgeGround, rampBaseS),
          -PLATFORM_HALF_LEN, minEdgeGround - 1.2, platformTopY,
          lInner + 0.25, lOuter - 0.15,
          deckR, deckG, deckB,
        );
        pushRampBox(
          solidBuf, ox, oz, tx, tz,
          PLATFORM_HALF_LEN, minEdgeGround - 1.2, platformTopY,
          PLATFORM_HALF_LEN + 4.5, minEdgeGround - 1.2, Math.max(minEdgeGround, rampBaseS),
          lInner + 0.25, lOuter - 0.15,
          deckR, deckG, deckB,
        );
      }

      // 4. Architecture-specific canopy / enclosure / podium / lift tower
      let signHangY = platformTopY + 2.55;
      if (arch !== 'podium_terminus') {
        const roof = station.nameZh === '屯門' ? 0x5fa6d8 : 0xcf8f62;
        pushStopCanopy(solidBuf, p, platformTopY, lInner, lOuter, isElev ? 20 : 18.5, roof, this._tmpColor);
      }
      if (arch === 'elevated') {
        // Full vertical Lift Tower + Staircase Shaft descending strictly to groundY - 2.0m
        if (pi === 0 || platforms.length === 1 || pi === 1) {
          const towerBaseY = Math.min(p.groundY, railTopY - 6.5) - 2.0;
          pushLocalBox(
            solidBuf, ox, 0, oz, tx, tz,
            -2.4, 1.4, towerBaseY, platformTopY + 3.85,
            lOuter + 0.15, lOuter + 2.85,
            towerR, towerG, towerB,
          );
          pushLocalBox(
            glassBuf, ox, 0, oz, tx, tz,
            -1.2, 0.2, towerBaseY + 2.2, platformTopY + 3.0,
            lOuter + 2.86, lOuter + 2.94,
            1, 1, 1,
          );
          pushRampBox(
            solidBuf, ox, oz, tx, tz,
            1.4, towerBaseY, Math.max(p.groundY + 1.2, platformTopY - 5.2),
            12.8, towerBaseY, platformTopY + 0.6,
            lOuter + 0.3, lOuter + 2.35,
            darkSteelR, darkSteelG, darkSteelB,
          );
        }
        signHangY = platformTopY + 2.6;
      } else if (arch === 'podium_terminus') {
        const ceilY = railTopY + 5.5;
        const slabThick = 1.25;
        pushLocalBox(
          solidBuf, ox, ceilY, oz, tx, tz,
          -PLATFORM_HALF_LEN - 1.5, PLATFORM_HALF_LEN + 1.5,
          0.0, slabThick,
          -2.0, lOuter + 0.85,
          podiumR, podiumG, podiumB,
        );
        pushLocalBox(
          solidBuf, ox, ceilY, oz, tx, tz,
          -PLATFORM_HALF_LEN - 1.55, PLATFORM_HALF_LEN + 1.55,
          -0.08, 0.32,
          -2.05, -1.85,
          podiumTrimR, podiumTrimG, podiumTrimB,
        );
        // Heavy structural columns shifted outward behind platform back edge (clear of deck & bench!)
        for (let s = -20; s <= 20; s += 10) {
          pushLocalBox(
            solidBuf, ox, 0, oz, tx, tz,
            s - 0.42, s + 0.42,
            minEdgeGround - 2.0, ceilY,
            lOuter - 0.15, lOuter + 0.68,
            podiumR * 0.9, podiumG * 0.9, podiumB * 0.9,
          );
        }
        for (let s = -18; s <= 18; s += 6) {
          pushLocalBox(
            lightStripBuf, ox, ceilY - 0.06, oz, tx, tz,
            s - 1.8, s + 1.8,
            -0.06, 0.02,
            lMid - 0.16, lMid + 0.16,
            1, 1, 1,
          );
        }
        signHangY = platformTopY + 2.6;
      }

      // 5. Waiting bench shifted cleanly between columns (s = +3.2..+7.6, clear of s=0 column!)
      pushLocalBox(
        solidBuf, ox, platformTopY, oz, tx, tz,
        3.2, 7.6, 0.42, 0.52,
        lOuter - 0.88, lOuter - 0.42,
        benchR, benchG, benchB,
      );

      // 6. Orange Entry & Green Exit Octopus Card Readers at BOTH ramp entrances
      for (const endSign of [-1, 1]) {
        const sPos = endSign * (PLATFORM_HALF_LEN - 1.3);
        pushLocalBox(
          solidBuf, ox, platformTopY, oz, tx, tz,
          sPos - 0.14, sPos + 0.14, 0.0, 1.15,
          lInner + 0.82, lInner + 1.06,
          orangeR, orangeG, orangeB,
        );
        pushLocalBox(
          solidBuf, ox, platformTopY, oz, tx, tz,
          sPos - 0.14, sPos + 0.14, 0.0, 1.15,
          lOuter - 0.72, lOuter - 0.48,
          greenR, greenG, greenB,
        );
      }

      // 7. Double-sided Dynamic Bilingual Station Name Lightboxes (merged into 1 mesh per station!)
      for (const sLb of [-9.0, 9.0]) {
        pushLocalBox(
          solidBuf, ox, signHangY, oz, tx, tz,
          sLb - 1.44, sLb + 1.44, -0.37, 0.37,
          lMid - 0.08, lMid + 0.08,
          boxBodyR, boxBodyG, boxBodyB,
        );
        // Track-facing (-L)
        pushOrientedTexturedQuad(
          lightboxBuf,
          ox + tx * sLb + lx * (lMid - 0.095),
          signHangY,
          oz + tz * sLb + lz * (lMid - 0.095),
          -lx, -lz,
          2.8, 0.7,
          0, 0, 1, 1,
        );
        // Rear-facing (+L)
        pushOrientedTexturedQuad(
          lightboxBuf,
          ox + tx * sLb + lx * (lMid + 0.095),
          signHangY,
          oz + tz * sLb + lz * (lMid + 0.095),
          lx, lz,
          2.8, 0.7,
          0, 0, 1, 1,
        );
      }

      // 8. Hanging PIS Amber LED Arrival Display (atlas top half: u=[0,1], v=[0.5,1])
      const pisY = signHangY + 0.05;
      pushLocalBox(
        solidBuf, ox, pisY, oz, tx, tz,
        -0.82, 0.82, -0.23, 0.23,
        lMid - 0.08, lMid + 0.08,
        boxBodyR, boxBodyG, boxBodyB,
      );
      pushOrientedTexturedQuad(
        signsBuf,
        ox + lx * (lMid - 0.095), pisY, oz + lz * (lMid - 0.095),
        -lx, -lz,
        1.56, 0.39,
        0, 0.5, 1, 1,
      );
      pushOrientedTexturedQuad(
        signsBuf,
        ox + lx * (lMid + 0.095), pisY, oz + lz * (lMid + 0.095),
        lx, lz,
        1.56, 0.39,
        0, 0.5, 1, 1,
      );

      // 9. 1-Car (s=+10.5m) & 2-Car (s=+20.5m) Stop Signs aligned beside cab window (clear of front windshield!)
      for (const item of [
        { s: 10.5, u0: 0.0, u1: 0.5 },
        { s: 20.5, u0: 0.5, u1: 1.0 },
      ]) {
        const sSign = item.s - 1.6;
        const lSign = lInner + 0.65;
        pushLocalBox(
          solidBuf, ox, platformTopY, oz, tx, tz,
          sSign - 0.035, sSign + 0.035, 0.0, 2.12,
          lSign - 0.035, lSign + 0.035,
          darkSteelR, darkSteelG, darkSteelB,
        );
        pushOrientedTexturedQuad(
          signsBuf,
          ox + tx * (sSign - 0.048) + lx * lSign,
          platformTopY + 1.88,
          oz + tz * (sSign - 0.048) + lz * lSign,
          -tx, -tz,
          0.48, 0.48,
          item.u0, 0.0, item.u1, 0.5,
        );
      }
    }

    const solidGeo = finalizeColorGeometry(solidBuf);
    if (solidGeo) {
      const m = new THREE.Mesh(solidGeo, this.solidMat);
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
    }

    const glassGeo = finalizeColorGeometry(glassBuf);
    if (glassGeo) {
      group.add(new THREE.Mesh(glassGeo, this.glassMat));
    }

    const vaultGeo = finalizeColorGeometry(vaultBuf);
    if (vaultGeo) {
      group.add(new THREE.Mesh(vaultGeo, this.vaultRoofMat));
    }

    const lightGeo = finalizeColorGeometry(lightStripBuf);
    if (lightGeo) {
      group.add(new THREE.Mesh(lightGeo, this.emissiveWhiteMat));
    }

    const lightboxGeo = finalizeUvGeometry(lightboxBuf);
    if (lightboxGeo) {
      group.add(new THREE.Mesh(lightboxGeo, lightboxMat));
    }

    const signsGeo = finalizeUvGeometry(signsBuf);
    if (signsGeo) {
      group.add(new THREE.Mesh(signsGeo, this.stationSignsMat));
    }

    this.group.add(group);
    this.loaded.set(station.ref, {
      ref: station.ref,
      x: station.x,
      z: station.z,
      group,
      lightboxTex,
      lightboxMat,
    });
  }

  public getStopTargets(stationRef: string): StationStopTarget[] {
    return this.defs.get(stationRef)?.targets ?? [];
  }

  public getAllStopTargets(): StationStopTarget[] {
    const out: StationStopTarget[] = [];
    for (const def of this.defsList) {
      for (const t of def.targets) out.push(t);
    }
    return out;
  }

  public getStationInfo(stationRef: string): StationInfoSummary | null {
    const def = this.defs.get(stationRef);
    if (!def) return null;
    const p0 = def.platforms[0];
    return {
      ref: def.station.ref,
      nameZh: def.station.nameZh,
      nameEn: def.station.nameEn,
      archType: def.station.archType,
      routes: def.station.routes,
      platformCount: def.platforms.length,
      railTopY: Number(p0.railTopY.toFixed(2)),
      platformTopY: Number(p0.platformTopY.toFixed(2)),
      isElevated: p0.isElevated,
    };
  }

  public getInspectionCameraPose(stationRef: string): {
    camPos: [number, number, number];
    targetPos: [number, number, number];
  } | null {
    const def = this.defs.get(stationRef);
    if (!def || def.platforms.length === 0) return null;
    const p = def.platforms[0];
    const lx = p.tz;
    const lz = -p.tx;

    const isPodium = def.station.archType === 'podium_terminus';
    const isElev = def.station.archType === 'elevated';
    const back = isPodium ? 18.0 : isElev ? 26.0 : 21.0;
    const sideL = isElev ? -12.5 : -6.2;
    const heightAbovePlat = isPodium ? 2.4 : isElev ? 5.2 : 3.4;

    const cx = p.x - p.tx * back + lx * sideL;
    const cz = p.z - p.tz * back + lz * sideL;
    const camGround = this.terrain.getGroundHeight(cx, cz);
    const cy = Math.max(camGround + 3.0, p.platformTopY + heightAbovePlat);

    const tx = p.x + p.tx * 2.0 + lx * (PLATFORM_INNER_OFFSET + p.width * 0.45);
    const tz = p.z + p.tz * 2.0 + lz * (PLATFORM_INNER_OFFSET + p.width * 0.45);
    const ty = p.platformTopY + (isElev ? 0.5 : 1.4);

    return {
      camPos: [cx, cy, cz],
      targetPos: [tx, ty, tz],
    };
  }

  public getLoadedCount(): number {
    return this.loaded.size;
  }

  public getTotalCount(): number {
    return this.defsList.length;
  }

  public dispose(): void {
    for (const [ref, ls] of Array.from(this.loaded.entries())) {
      this.unloadStation(ref, ls);
    }
    this.solidMat.dispose();
    this.glassMat.dispose();
    this.vaultRoofMat.dispose();
    this.emissiveWhiteMat.dispose();
    this.stationSignsMat.dispose();
  }
}
