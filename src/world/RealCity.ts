import * as THREE from 'three';
import type { RailElevationModel } from '../rail/RailElevationModel';
import type { StationClearanceZone } from '../rail/StationFactory';
import { resolveDataUrl } from '../utils/assetUrl';

export interface CityIndex {
  source: string;
  pages: { name: string; x: number; z: number; r: number; n: number; tris: number }[];
  /** Outline-map buildings that a surveyed model stands in for. */
  replaced: number[];
}

/** first vertex, vertices, first index, indices, centre x, centre z, foot, top, radius, distance to the track */
type Item = [number, number, number, number, number, number, number, number, number, number];

interface PageHeader {
  origin: [number, number, number];
  /** Metres per step of the packed positions. */
  unit: number;
  vertices: number;
  indices: number;
  items: Item[];
}

interface Page {
  name: string;
  x: number;
  z: number;
  r: number;
  n: number;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  /** Width of the picture on show; 0 when the page is not loaded. */
  shown: number;
  busy: boolean;
  retryAt: number;
}

export interface CityRadii {
  /** Pages closer than this carry the full picture. */
  sharp: number;
  load: number;
  unload: number;
  sharpWidth: number;
  farWidth: number;
}

const TRAM_HALF_WIDTH = 1.75;
const TRAM_CLEAR_HEIGHT = 5.6;

/** Lands Department models of the actual buildings along the line, streamed in pages. */
export class RealCity {
  public readonly group = new THREE.Group();
  private readonly pages: Page[];
  private readonly night = { value: 0 };
  private disposed = false;
  private activeBuildings = 0;

  constructor(
    index: CityIndex,
    private readonly heightAt: (x: number, z: number) => number,
    private readonly rails: RailElevationModel,
    private readonly zones: StationClearanceZone[],
    private readonly radii: CityRadii,
  ) {
    this.group.name = 'RealCity';
    this.pages = index.pages.map((p) => ({ ...p, mesh: null, shown: 0, busy: false, retryAt: 0 }));
  }

  public update(x: number, z: number): void {
    const now = performance.now();
    let busy = 0;
    for (const p of this.pages) if (p.busy) busy++;
    const wanted: { p: Page; d: number; width: number }[] = [];
    for (const p of this.pages) {
      const d = Math.max(0, Math.hypot(p.x - x, p.z - z) - p.r);
      if (p.mesh && d > this.radii.unload) {
        this.drop(p);
        continue;
      }
      if (p.busy || d > this.radii.load || now < p.retryAt) continue;
      const width = d < this.radii.sharp ? this.radii.sharpWidth : this.radii.farWidth;
      // Going from sharp to coarse waits a while, so the picture does not flicker at the limit
      const enough = p.shown === width || (p.shown > width && d < this.radii.sharp * 1.6);
      if (!enough) wanted.push({ p, d: p.shown ? d + 150 : d, width });
    }
    wanted.sort((a, b) => a.d - b.d);
    for (const w of wanted.slice(0, Math.max(0, 5 - busy))) void this.load(w.p, w.width);
  }

  public get stats(): { pages: number; pending: number; buildings: number } {
    return {
      pages: this.pages.filter((p) => p.mesh).length,
      pending: this.pages.filter((p) => p.busy).length,
      buildings: this.activeBuildings,
    };
  }

  private async load(p: Page, width: number): Promise<void> {
    p.busy = true;
    try {
      const [bitmap, geometry] = await Promise.all([
        fetchPicture(resolveDataUrl(`data/city/${p.name}.webp`), width),
        p.mesh ? null : fetchPage(resolveDataUrl(`data/city/${p.name}.city`)).then(([h, b]) => this.buildGeometry(h, b)),
      ]);
      if (this.disposed) {
        bitmap.close();
        geometry?.dispose();
        return;
      }
      const map = new THREE.Texture(bitmap);
      map.flipY = false;
      map.colorSpace = THREE.SRGBColorSpace;
      map.anisotropy = 4;
      map.needsUpdate = true;
      if (p.mesh) {
        disposeMap(p.mesh.material);
        p.mesh.material.map = map;
      } else if (geometry) {
        const mesh = new THREE.Mesh(geometry, this.createMaterial(map));
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.name = p.name;
        p.mesh = mesh;
        this.group.add(mesh);
        this.activeBuildings += p.n;
      }
      p.shown = width;
    } catch (err) {
      p.retryAt = performance.now() + 6000;
      console.warn(`[RealCity] ${p.name} did not load:`, err);
    } finally {
      p.busy = false;
    }
  }

  private buildGeometry(head: PageHeader, body: ArrayBuffer): THREE.BufferGeometry {
    const nv = head.vertices;
    const packed = new Uint16Array(body, 0, nv * 4);
    const uv = new Uint16Array(body, nv * 8, nv * 2);
    const index = new Uint32Array(body, nv * 12, head.indices);
    const pos = new Float32Array(nv * 3);
    const [ox, oy, oz] = head.origin;
    const keep: Uint32Array[] = [];
    for (const it of head.items) {
      const [v0, vn, i0, inum, cx, cz, foot, top, rad, dist] = it;
      if (this.isStationShelter(cx, cz, top - foot)) continue;
      const drop = this.gapUnder(cx, cz, foot, rad);
      for (let v = v0; v < v0 + vn; v++) {
        pos[v * 3] = packed[v * 4] * head.unit;
        pos[v * 3 + 1] = packed[v * 4 + 1] * head.unit - drop;
        pos[v * 3 + 2] = packed[v * 4 + 2] * head.unit;
      }
      const part = index.subarray(i0, i0 + inum);
      keep.push(dist < 4 ? this.clearOfTrack(part, pos, ox, oy, oz) : part);
    }
    const all = new Uint32Array(keep.reduce((n, a) => n + a.length, 0));
    let k = 0;
    for (const a of keep) {
      all.set(a, k);
      k += a.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv.slice(), 2, true));
    g.setIndex(new THREE.BufferAttribute(all, 1));
    g.translate(ox, oy, oz);
    g.computeBoundingSphere();
    return g;
  }

  /** The game builds its own platforms, so the surveyed shelters on them are left out. */
  private isStationShelter(x: number, z: number, height: number): boolean {
    if (height > 9) return false;
    for (const c of this.zones) {
      const vx = x - c.x;
      const vz = z - c.z;
      const along = vx * c.tx + vz * c.tz;
      const across = vx * c.tz - vz * c.tx;
      if (Math.abs(along) <= c.halfLen + 3 && across >= c.lMin - 1.5 && across <= c.lMax + 1.5) return true;
    }
    return false;
  }

  /** Ground beside the line is levelled for the trackbed; a building there is set down to meet it. */
  private gapUnder(x: number, z: number, foot: number, rad: number): number {
    const r = rad * 0.55;
    let low = this.heightAt(x, z);
    for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r]]) low = Math.min(low, this.heightAt(x + dx, z + dz));
    const gap = foot - low;
    return gap > 0.05 && gap < 2.6 ? gap : 0;
  }

  /** Leaves out every face that would stand in the way of a tram. */
  private clearOfTrack(part: Uint32Array, pos: Float32Array, ox: number, oy: number, oz: number): Uint32Array {
    const out: number[] = [];
    const inTheWay = (x: number, y: number, z: number): boolean => {
      if (this.rails.getTrackClearance(x, z) > TRAM_HALF_WIDTH) return false;
      const rail = this.rails.sampleRailTopAt(x, z).y;
      return y > rail - 0.6 && y < rail + TRAM_CLEAR_HEIGHT;
    };
    const at = (i: number, k: number) => pos[part[i] * 3 + k];
    for (let i = 0; i < part.length; i += 3) {
      const ax = at(i, 0) + ox, ay = at(i, 1) + oy, az = at(i, 2) + oz;
      const bx = at(i + 1, 0) + ox, by = at(i + 1, 1) + oy, bz = at(i + 1, 2) + oz;
      const cx = at(i + 2, 0) + ox, cy = at(i + 2, 1) + oy, cz = at(i + 2, 2) + oz;
      const long = Math.max(Math.hypot(bx - ax, bz - az, by - ay), Math.hypot(cx - ax, cz - az, cy - ay), Math.hypot(cx - bx, cz - bz, cy - by));
      const n = Math.min(14, Math.max(1, Math.ceil(long / 1.6)));
      let hit = false;
      for (let u = 0; u <= n && !hit; u++) {
        for (let v = 0; v <= n - u && !hit; v++) {
          const s = u / n;
          const t = v / n;
          hit = inTheWay(ax + (bx - ax) * s + (cx - ax) * t, ay + (by - ay) * s + (cy - ay) * t, az + (bz - az) * s + (cz - az) * t);
        }
      }
      if (!hit) out.push(part[i], part[i + 1], part[i + 2]);
    }
    return Uint32Array.from(out);
  }

  private createMaterial(map: THREE.Texture): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({ map, roughness: 0.86, metalness: 0, flatShading: true, side: THREE.DoubleSide });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uNight = this.night;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vCity;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvCity = transformed;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vCity;\nuniform float uNight;')
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
          {
            // The photographs hold shadows of their own; lift them, as the game casts its own
            float lum = dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11));
            diffuseColor.rgb *= mix(2.1, 1.0, smoothstep(0.0, 0.2, lum));
            // No camera ever saw these from below: decks and ceilings overhead are plain concrete
            float under = smoothstep(0.55, 0.85, -(vec4(normal, 0.0) * viewMatrix).y);
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.3, 0.3, 0.29), under);
          }`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          if (uNight > 0.01) {
            // Lit rooms, one to a bay, on every upright wall. The wall's bearing is rounded so that it
            // does not waver from pixel to pixel.
            vec3 wn = (vec4(normal, 0.0) * viewMatrix).xyz;
            if (abs(wn.y) < 0.35) {
              float bearing = mod(floor(atan(wn.z, wn.x) / 0.2618 + 0.5), 12.0);
              vec2 along = vec2(-sin(bearing * 0.2618), cos(bearing * 0.2618));
              vec2 wall = vec2(dot(vCity.xz, along) / 3.1, vCity.y / 2.85);
              vec2 id = floor(wall);
              vec2 f = fract(wall);
              float h = fract(sin(dot(mod(id, 289.0), vec2(127.1, 311.7)) + bearing * 74.7) * 43758.5453);
              vec2 edge = clamp(fwidth(wall), 0.001, 0.5);
              vec2 inside = smoothstep(vec2(0.2, 0.3) - edge, vec2(0.24, 0.34) + edge, f) * smoothstep(vec2(0.8, 0.82) + edge, vec2(0.76, 0.78) - edge, f);
              vec3 tone = mix(vec3(1.0, 0.72, 0.4), vec3(0.86, 0.93, 1.0), step(0.55, fract(h * 17.0)));
              totalEmissiveRadiance += tone * inside.x * inside.y * step(0.62, h) * (0.3 + 0.7 * fract(h * 7.0)) * uNight * 0.6 * (0.4 + 1.6 * diffuseColor.rgb);
            }
          }`,
        );
    };
    mat.customProgramCacheKey = () => 'real-city';
    return mat;
  }

  /** 0 = daylight, 1 = full night. */
  public setNightMode(level: number): void {
    this.night.value = level;
  }

  private drop(p: Page): void {
    if (!p.mesh) return;
    this.group.remove(p.mesh);
    p.mesh.geometry.dispose();
    disposeMap(p.mesh.material);
    p.mesh.material.dispose();
    p.mesh = null;
    p.shown = 0;
    this.activeBuildings -= p.n;
  }

  public dispose(): void {
    this.disposed = true;
    for (const p of this.pages) this.drop(p);
  }
}

function disposeMap(mat: THREE.MeshStandardMaterial): void {
  if (!mat.map) return;
  (mat.map.image as ImageBitmap).close?.();
  mat.map.dispose();
}

async function fetchPicture(url: string, width: number): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return createImageBitmap(await res.blob(), {
    imageOrientation: 'flipY', premultiplyAlpha: 'none', resizeWidth: width, resizeQuality: 'high',
  });
}

async function fetchPage(url: string): Promise<[PageHeader, ArrayBuffer]> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const raw = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const len = new DataView(raw).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, len))) as PageHeader;
  return [head, raw.slice(4 + len)];
}
