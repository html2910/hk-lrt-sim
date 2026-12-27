import * as THREE from 'three';
import { resolveDataUrl } from '../utils/assetUrl';
import { applyWorldDetail } from './SurfaceDetail';

export interface GroundIndex {
  source: string;
  sheetWidth: number;
  sheetHeight: number;
  /** Second-order polynomials between game metres and the Hong Kong 1980 grid. */
  toGrid: [number[], number[]];
  toGame: [number[], number[]];
  trees: { file: string; cols: number; rows: number; cell: number };
  sheets: { file: string; e: number; n: number }[];
}

interface Sheet {
  file: string;
  e: number;
  n: number;
  x: number;
  z: number;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  loading: boolean;
  retryAt: number;
}

const GRID_E = 816000;
const GRID_N = 830000;
const SEGS_X = 94;
const SEGS_Z = 75;
/** Sheets are numbered from this corner of the grid in the mask that hides the plain terrain. */
const MASK_E = 809750;
const MASK_N = 821600;
const MASK_COLS = 20;
const MASK_ROWS = 32;

function poly(c: number[], u: number, v: number): number {
  return c[0] + c[1] * u + c[2] * v + c[3] * u * u + c[4] * u * v + c[5] * v * v;
}

/** Aerial photographs laid over the real ground along the line, streamed sheet by sheet. */
export class PhotoGround {
  public readonly group = new THREE.Group();
  private readonly sheets: Sheet[];
  private readonly mask: THREE.DataTexture;
  private readonly loader = new THREE.ImageBitmapLoader();
  private readonly treeMap: THREE.DataTexture;
  private readonly treeArea: THREE.Vector4;
  private wet = false;

  constructor(
    private readonly index: GroundIndex,
    private readonly treeBits: Uint8Array,
    private readonly treeOrigin: { x: number; z: number },
    private readonly heightAt: (x: number, z: number) => number,
    private readonly radius: { load: number; unload: number },
    textureWidth: number,
  ) {
    this.group.name = 'PhotoGround';
    this.mask = new THREE.DataTexture(new Uint8Array(MASK_COLS * MASK_ROWS), MASK_COLS, MASK_ROWS, THREE.RedFormat);
    this.mask.needsUpdate = true;
    this.treeMap = this.drawTrees();
    const { cols, rows, cell } = index.trees;
    this.treeArea = new THREE.Vector4(treeOrigin.x, treeOrigin.z, 1 / (cols * cell), 1 / (rows * cell));
    this.loader.setOptions({ imageOrientation: 'flipY', premultiplyAlpha: 'none', resizeWidth: textureWidth, resizeQuality: 'high' });
    this.sheets = index.sheets.map((s) => {
      const [x, z] = this.toGame(s.e + index.sheetWidth / 2, s.n + index.sheetHeight / 2);
      return { ...s, x, z, mesh: null, loading: false, retryAt: 0 };
    });
  }

  /** The same tree cells as a soft-edged picture for the ground shader. */
  private drawTrees(): THREE.DataTexture {
    const { cols, rows } = this.index.trees;
    const px = new Uint8Array(cols * rows);
    for (let i = 0; i < px.length; i++) if (this.treeBits[i >> 3] & (128 >> (i & 7))) px[i] = 255;
    const tex = new THREE.DataTexture(px, cols, rows, THREE.RedFormat);
    tex.unpackAlignment = 1;
    tex.magFilter = tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  private toGame(e: number, n: number): [number, number] {
    const u = (e - GRID_E) / 1e4;
    const v = (n - GRID_N) / 1e4;
    return [poly(this.index.toGame[0], u, v), poly(this.index.toGame[1], u, v)];
  }

  private toGrid(x: number, z: number): [number, number] {
    const u = x / 1e4;
    const v = z / 1e4;
    return [poly(this.index.toGrid[0], u, v) + GRID_E, poly(this.index.toGrid[1], u, v) + GRID_N];
  }

  /** Whether a photograph shows this place, so what grows there is known. */
  public covers(x: number, z: number): boolean {
    const [e, n] = this.toGrid(x, z);
    return this.sheets.some(
      (s) => e >= s.e && e < s.e + this.index.sheetWidth && n >= s.n && n < s.n + this.index.sheetHeight,
    );
  }

  /** Whether trees or shrubs stand here in the photograph. */
  public hasTrees(x: number, z: number): boolean {
    const { cols, rows, cell } = this.index.trees;
    const c = Math.floor((x - this.treeOrigin.x) / cell);
    const r = Math.floor((z - this.treeOrigin.z) / cell);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
    const i = r * cols + c;
    return (this.treeBits[i >> 3] & (128 >> (i & 7))) !== 0;
  }

  /** Cuts holes in the plain terrain where a photograph is on show. */
  public maskMaterial(mat: THREE.Material): void {
    const before = mat.onBeforeCompile;
    const key = mat.customProgramCacheKey();
    const { toGrid, sheetWidth, sheetHeight } = this.index;
    const terms = 'vec3(1.0, p.x, p.y)';
    const glsl = (c: number[]) =>
      `(dot(vec3(${c.slice(0, 3).map((v) => v.toFixed(4)).join(',')}), ${terms}) + dot(vec3(${c.slice(3).map((v) => v.toFixed(4)).join(',')}), vec3(p.x * p.x, p.x * p.y, p.y * p.y)))`;
    mat.onBeforeCompile = (shader, renderer) => {
      before.call(mat, shader, renderer);
      shader.uniforms.uPhotoMask = { value: this.mask };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uPhotoMask;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          {
            vec2 p = vDetailPos.xz * 1e-4;
            vec2 g = vec2(${glsl(toGrid[0])} + ${(GRID_E - MASK_E).toFixed(1)}, ${glsl(toGrid[1])} + ${(GRID_N - MASK_N).toFixed(1)});
            // Tested a little way out in all directions, so the edges overlap
            float shown = 1.0;
            for (int i = 0; i < 4; i++) {
              vec2 o = vec2(i < 2 ? -1.5 : 1.5, i == 0 || i == 2 ? -1.5 : 1.5);
              vec2 cell = (g + o) / vec2(${sheetWidth.toFixed(1)}, ${sheetHeight.toFixed(1)});
              vec2 inside = step(vec2(0.0), cell) * step(cell, vec2(${MASK_COLS}.0, ${MASK_ROWS}.0));
              shown *= inside.x * inside.y * texture2D(uPhotoMask, (floor(cell) + 0.5) / vec2(${MASK_COLS}.0, ${MASK_ROWS}.0)).r;
            }
            if (shown > 0.5) discard;
          }`,
        );
    };
    mat.customProgramCacheKey = () => `${key}-photo`;
  }

  private setMask(s: Sheet, on: boolean): void {
    const c = Math.round((s.e - MASK_E) / this.index.sheetWidth);
    const r = Math.round((s.n - MASK_N) / this.index.sheetHeight);
    if (c < 0 || r < 0 || c >= MASK_COLS || r >= MASK_ROWS) return;
    (this.mask.image.data as Uint8Array)[r * MASK_COLS + c] = on ? 255 : 0;
    this.mask.needsUpdate = true;
  }

  public update(x: number, z: number): void {
    const now = performance.now();
    let busy = 0;
    for (const s of this.sheets) if (s.loading) busy++;
    const wanted: { s: Sheet; d: number }[] = [];
    for (const s of this.sheets) {
      const d = Math.hypot(s.x - x, s.z - z);
      if (s.mesh && d > this.radius.unload) this.drop(s);
      else if (!s.mesh && !s.loading && d < this.radius.load && now > s.retryAt) wanted.push({ s, d });
    }
    wanted.sort((a, b) => a.d - b.d);
    for (const { s } of wanted.slice(0, Math.max(0, 3 - busy))) this.load(s);
  }

  public get pending(): number {
    return this.sheets.filter((s) => s.loading).length;
  }

  private load(s: Sheet): void {
    s.loading = true;
    this.loader.load(
      resolveDataUrl(`data/ground/${s.file}`),
      (bitmap) => {
        s.loading = false;
        const map = new THREE.Texture(bitmap);
        map.flipY = false;
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = 8;
        map.needsUpdate = true;
        const mat = new THREE.MeshStandardMaterial({ map, color: 0xf2f2f2, roughness: this.wet ? 0.45 : 0.95, metalness: 0 });
        applyWorldDetail(mat, 'grass', {
          metres: 5,
          strength: 0.4,
          extraFragment: `{
            // The camera caught deep, bluish shadows of its own; even them out so the game's sun can cast new ones
            float lum = dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11));
            float shade = 1.0 - smoothstep(0.015, 0.17, lum);
            diffuseColor.rgb = mix(diffuseColor.rgb, lum * vec3(1.04, 1.0, 0.9), shade * 0.8) * mix(1.0, 2.6, shade);
            diffuseColor.rgb = min(diffuseColor.rgb * 0.92, vec3(0.6));
            // A picture of tree tops belongs in the distance; close by one sees what grows under them
            vec2 tc = (vDetailPos.xz - uTreeArea.xy) * uTreeArea.zw;
            float wood = smoothstep(0.3, 0.75, texture2D(uTrees, tc).r) * (1.0 - smoothstep(170.0, 420.0, length(vViewPosition)));
            float patchy = fract(sin(dot(floor(vDetailPos.xz * 0.35), vec2(12.9898, 78.233))) * 43758.5453);
            vec3 under = mix(vec3(0.085, 0.115, 0.04), vec3(0.14, 0.15, 0.065), 0.5 + 0.35 * sin(vDetailPos.x * 0.21) * sin(vDetailPos.z * 0.17) + 0.08 * patchy);
            diffuseColor.rgb = mix(diffuseColor.rgb, under, wood * 0.94);
          }`,
        });
        const before = mat.onBeforeCompile;
        mat.onBeforeCompile = (shader, renderer) => {
          before.call(mat, shader, renderer);
          shader.uniforms.uTrees = { value: this.treeMap };
          shader.uniforms.uTreeArea = { value: this.treeArea };
          shader.fragmentShader = `uniform sampler2D uTrees;\nuniform vec4 uTreeArea;\n${shader.fragmentShader}`;
        };
        mat.customProgramCacheKey = () => 'photo-ground';
        s.mesh = new THREE.Mesh(this.buildGeometry(s), mat);
        s.mesh.receiveShadow = true;
        this.group.add(s.mesh);
        this.setMask(s, true);
      },
      undefined,
      () => {
        s.loading = false;
        s.retryAt = performance.now() + 6000;
      },
    );
  }

  private buildGeometry(s: Sheet): THREE.BufferGeometry {
    const pos = new Float32Array((SEGS_X + 1) * (SEGS_Z + 1) * 3);
    const nor = new Float32Array(pos.length);
    const uv = new Float32Array((SEGS_X + 1) * (SEGS_Z + 1) * 2);
    const idx = new Uint16Array(SEGS_X * SEGS_Z * 6);
    let p = 0;
    let t = 0;
    for (let r = 0; r <= SEGS_Z; r++) {
      for (let c = 0; c <= SEGS_X; c++) {
        const u = c / SEGS_X;
        const v = 1 - r / SEGS_Z;
        const [x, z] = this.toGame(s.e + u * this.index.sheetWidth, s.n + v * this.index.sheetHeight);
        pos[p] = x;
        pos[p + 1] = this.heightAt(x, z);
        pos[p + 2] = z;
        const nx = this.heightAt(x - 4, z) - this.heightAt(x + 4, z);
        const nz = this.heightAt(x, z - 4) - this.heightAt(x, z + 4);
        const l = Math.hypot(nx, 8, nz);
        nor[p] = nx / l;
        nor[p + 1] = 8 / l;
        nor[p + 2] = nz / l;
        p += 3;
        uv[t++] = u;
        uv[t++] = v;
      }
    }
    let k = 0;
    for (let r = 0; r < SEGS_Z; r++) {
      for (let c = 0; c < SEGS_X; c++) {
        const a = r * (SEGS_X + 1) + c;
        const b = a + SEGS_X + 1;
        idx.set([a, b, a + 1, b, b + 1, a + 1], k);
        k += 6;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    return g;
  }

  private drop(s: Sheet): void {
    if (!s.mesh) return;
    this.setMask(s, false);
    this.group.remove(s.mesh);
    s.mesh.geometry.dispose();
    const map = s.mesh.material.map;
    if (map) {
      (map.image as ImageBitmap).close?.();
      map.dispose();
    }
    s.mesh.material.dispose();
    s.mesh = null;
  }

  public setWet(wet: boolean): void {
    this.wet = wet;
    for (const s of this.sheets) if (s.mesh) s.mesh.material.roughness = wet ? 0.45 : 0.95;
  }

  public dispose(): void {
    for (const s of this.sheets) this.drop(s);
    this.mask.dispose();
    this.treeMap.dispose();
  }
}
