import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/*
 * The body follows the Phase V light rail vehicle (CRRC Nanjing Puzhen, 1133 to 1162): shape, window
 * and door positions, roof equipment and livery were set out from photographs of the real cars.
 */
export const CAR_LEN = 20.2;
export const CAR_WIDTH = 2.65; // leaves a gap of about 15 cm to the platform edge
export const HALF_W = CAR_WIDTH * 0.5;
export const BOGIE_FRONT_OFF = 4.3;
export const BOGIE_REAR_OFF = 15.9;

const HALF_LEN = CAR_LEN * 0.5;
/** Joint between the cab module and the saloon. */
const CAB_JOINT_Z = 5.85;
/** The saloon is nine equal bays behind the cab: window, door, two windows, door, two windows, door, window. */
const BAY = (CAB_JOINT_Z + HALF_LEN - 0.35) / 9;
const bayCentre = (k: number) => CAB_JOINT_Z - BAY * (k + 0.5);
const DOOR_BAYS = [1, 4, 7];
export const DOOR_CENTRES_Z = DOOR_BAYS.map(bayCentre);
const DOOR_W = 1.38;

const SKIRT_BOTTOM = 0.6;
const SKIRT_TOP = 0.93;
const GLASS_BOTTOM = 1.76;
const GLASS_TOP = 2.98;
const RED_TOP = 3.2;
const SHEET_TOP = 3.42;
const BODY_TOP = 3.52;
const GLASS_LEAN = 0.27; // how far the windscreen leans back for each metre of height

/** Half outline of the body seen from the front, from sill to roof centre: [x, y]. */
const OUTLINE: [number, number][] = [
  [1.27, SKIRT_BOTTOM],
  [1.31, SKIRT_TOP],
  [HALF_W, 1.05],
  [HALF_W, GLASS_BOTTOM],
  [HALF_W, 2.3],
  [1.312, GLASS_TOP],
  [1.29, RED_TOP],
  [1.22, 3.34],
  [1.08, SHEET_TOP],
  [0.8, 3.48],
  [0.4, 3.51],
  [0, BODY_TOP],
];

/** Cab: [distance back from the nose, width factor, height factor of the roof]. The nose narrows to the front. */
const NOSE: [number, number, number][] = [
  [0, 0.83, 0.972],
  [0.12, 0.85, 0.985],
  [0.5, 0.885, 0.997],
  [1.3, 0.94, 1],
  [2.3, 0.985, 1],
  [HALF_LEN - CAB_JOINT_Z, 1, 1],
];
const TAIL: [number, number, number][] = [
  [0, 0.965, 0.985],
  [0.1, 0.99, 0.996],
  [0.3, 1, 1],
];

const noseLean = (y: number) => (y > GLASS_BOTTOM ? (y - GLASS_BOTTOM) * GLASS_LEAN : (GLASS_BOTTOM - y) * -0.07);
const noseBulge = (c: number) => (1 - c * c) * 0.13;

/** Where the front panel stands at a given place, in car coordinates. */
export function noseZ(x: number, y: number): number {
  return HALF_LEN - noseLean(y) + noseBulge(Math.min(1, Math.abs(x) / (HALF_W * NOSE[0][1])));
}

export interface CarBodyGeometry {
  /** Sides and roof. UV: left side in the upper half of the livery sheet, right side in the lower half. */
  shell: THREE.BufferGeometry;
  /** Cab front, facing +Z. */
  face: THREE.BufferGeometry;
  /** Flat rear end, facing -Z. */
  tail: THREE.BufferGeometry;
  under: THREE.BufferGeometry;
  /** Grey skirts, bumper, door steps: painted metal. */
  skirt: THREE.BufferGeometry;
  bogie: THREE.BufferGeometry;
  roofGear: THREE.BufferGeometry;
  /** Louvres, aerials and mirrors. */
  blackGear: THREE.BufferGeometry;
  pantograph: THREE.BufferGeometry;
  doorFront: THREE.BufferGeometry;
  doorRear: THREE.BufferGeometry;
}

function roofHeight(y: number, h: number): number {
  return y > GLASS_TOP ? GLASS_TOP + (y - GLASS_TOP) * (1 - (1 - h) * 6) : y;
}

function buildShell(): THREE.BufferGeometry {
  const rings: { z: number; w: number; h: number; lean: number }[] = [];
  for (const [back, w, h] of TAIL) rings.push({ z: -HALF_LEN + back, w, h, lean: 0 });
  for (const [back, w, h] of [...NOSE].reverse()) rings.push({ z: HALF_LEN - back, w, h, lean: Math.max(0, 1 - back / 1.6) });

  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (const side of [1, -1]) {
    const base = pos.length / 3;
    for (const s of rings) {
      for (const [x, y] of OUTLINE) {
        const yy = roofHeight(y, s.h);
        const z = s.z - noseLean(yy) * s.lean;
        pos.push(x * s.w * side, yy, z);
        // The left side (+X) is read front to back from left to right, the right side the other way
        const along = (z + HALF_LEN) / CAR_LEN;
        const up = Math.min(1, (y - SKIRT_BOTTOM) / (SHEET_TOP - SKIRT_BOTTOM));
        uv.push(side === 1 ? 1 - along : along, side === 1 ? 0.5 + up * 0.5 : up * 0.5);
      }
    }
    const n = OUTLINE.length;
    for (let i = 0; i < rings.length - 1; i++) {
      for (let k = 0; k < n - 1; k++) {
        const a = base + i * n + k;
        const b = a + n;
        if (side === 1) idx.push(a, a + 1, b, a + 1, b + 1, b);
        else idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
  }
  return indexed(pos, uv, idx);
}

function indexed(pos: number[], uv: number[], idx: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function buildEnd(front: boolean): THREE.BufferGeometry {
  const [, w, h] = front ? NOSE[0] : TAIL[0];
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const cols = [-1, -0.82, -0.5, 0, 0.5, 0.82, 1];
  for (const [x, y] of OUTLINE) {
    const yy = roofHeight(y, h);
    for (const c of cols) {
      const z = front ? HALF_LEN - noseLean(yy) + noseBulge(c) : -HALF_LEN - (1 - c * c) * 0.02;
      const px = x * w * c * (front ? 1 : -1);
      pos.push(px, yy, z);
      // Read as seen by someone standing in front of that end
      uv.push(0.5 + ((front ? px : -px) / (HALF_W * w)) * 0.5, (y - SKIRT_BOTTOM) / (BODY_TOP - SKIRT_BOTTOM));
    }
  }
  const n = cols.length;
  for (let r = 0; r < OUTLINE.length - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const a = r * n + c;
      idx.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
    }
  }
  return indexed(pos, uv, idx);
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const flat = parts.map((p) => (p.index ? p.toNonIndexed() : p));
  const m = mergeGeometries(flat, false)!;
  for (const p of parts) p.dispose();
  for (const p of flat) p.dispose();
  return m;
}

const box = (w: number, h: number, l: number, x: number, y: number, z: number): THREE.BufferGeometry => {
  const g = new THREE.BoxGeometry(w, h, l);
  g.translate(x, y, z);
  return g;
};

/** A box whose top is shorter than its foot, like the air-conditioning pod. */
const wedge = (w: number, h: number, l: number, topW: number, topL: number, y: number, z: number): THREE.BufferGeometry => {
  const g = new THREE.BoxGeometry(w, h, l);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    if (p.getY(i) > 0) p.setXYZ(i, (p.getX(i) / w) * topW, p.getY(i), (p.getZ(i) / l) * topL);
  }
  g.translate(0, y + h / 2, z);
  g.computeVertexNormals();
  return g;
};

const rodBetween = (a: THREE.Vector3, b: THREE.Vector3, r: number): THREE.BufferGeometry => {
  const g = new THREE.CylinderGeometry(r, r, a.distanceTo(b), 8);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()));
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return g;
};
const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

const FRONT_BOGIE_Z = HALF_LEN - BOGIE_FRONT_OFF;
const REAR_BOGIE_Z = HALF_LEN - BOGIE_REAR_OFF;

function buildUnder(): THREE.BufferGeometry {
  return merge([
    box(2.2, 0.24, CAR_LEN - 1.2, 0, 0.7, -0.1),
    box(1.9, 0.42, 3.0, 0, 0.44, 1.7),
    box(1.8, 0.36, 2.2, 0, 0.46, -1.6),
    // Couplers and hoses at both ends
    box(0.18, 0.16, 0.7, 0, 0.5, HALF_LEN + 0.05),
    box(0.27, 0.21, 0.14, 0, 0.5, HALF_LEN + 0.42),
    box(0.3, 0.2, 0.7, 0, 0.55, -HALF_LEN),
    box(1.7, 0.14, 0.08, 0, 0.3, HALF_LEN - 1.1),
    box(1.9, 0.18, 0.1, 0, 0.26, -HALF_LEN + 0.6),
  ]);
}

function buildSkirt(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Deeper panels between and beyond the bogies; the wheels show in the gaps
  const span = (z0: number, z1: number, drop: number, w: number) => {
    for (const s of [-1, 1]) parts.push(box(0.05, drop, z1 - z0, s * w, SKIRT_BOTTOM - drop / 2 + 0.02, (z0 + z1) / 2));
  };
  span(REAR_BOGIE_Z + 1.35, FRONT_BOGIE_Z - 1.35, 0.26, 1.25);
  span(FRONT_BOGIE_Z + 1.25, HALF_LEN - 1.2, 0.2, 1.17);
  span(-HALF_LEN + 0.15, REAR_BOGIE_Z - 1.35, 0.2, 1.25);
  // Ribbed bumper wrapped round the nose
  const half = HALF_W * NOSE[0][1] + 0.05;
  for (const [y, h, out] of [[0.68, 0.1, 0.2], [0.785, 0.07, 0.235], [0.86, 0.06, 0.2]] as const) {
    const shape = new THREE.Shape();
    const steps = 10;
    for (let i = 0; i <= steps; i++) {
      const c = -1 + (2 * i) / steps;
      const z = HALF_LEN + noseBulge(c) + out - Math.abs(c) ** 6 * 0.1;
      if (i === 0) shape.moveTo(c * half, z);
      else shape.lineTo(c * half, z);
    }
    shape.lineTo(half + 0.02, HALF_LEN - 0.75);
    shape.lineTo(-half - 0.02, HALF_LEN - 0.75);
    const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
    g.rotateX(Math.PI / 2);
    g.translate(0, y + h / 2, 0);
    parts.push(g);
  }
  parts.push(box(2.3, 0.16, 0.14, 0, 0.72, -HALF_LEN - 0.05));
  // Steps under the doors
  for (const z of DOOR_CENTRES_Z) parts.push(box(0.07, 0.045, DOOR_W + 0.5, HALF_W + 0.02, SKIRT_TOP + 0.01, z));
  return merge(parts);
}

function buildBogie(): THREE.BufferGeometry {
  const parts = [
    box(0.16, 0.24, 2.5, 0.86, 0.42, 0),
    box(0.16, 0.24, 2.5, -0.86, 0.42, 0),
    box(1.6, 0.2, 0.5, 0, 0.44, 0),
  ];
  for (const z of [-0.9, 0.9]) {
    const axle = new THREE.CylinderGeometry(0.07, 0.07, 1.6, 8);
    axle.rotateZ(Math.PI / 2);
    axle.translate(0, 0.33, z);
    parts.push(axle);
    for (const x of [-0.72, 0.72]) {
      const wheel = new THREE.CylinderGeometry(0.33, 0.33, 0.12, 24);
      wheel.rotateZ(Math.PI / 2);
      wheel.translate(x, 0.33, z);
      parts.push(wheel);
      parts.push(box(0.2, 0.26, 0.3, x > 0 ? 0.94 : -0.94, 0.36, z));
    }
  }
  return merge(parts);
}

const POD_Z = -0.9;
const POD_L = 7.4;

function buildRoofGear(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [
    wedge(1.95, 0.5, POD_L, 1.5, POD_L - 2.1, 3.46, POD_Z),
    box(2.05, 0.05, POD_L + 0.5, 0, 3.5, POD_Z),
    // Resistor boxes at the tail, equipment box by the pantograph
    wedge(1.5, 0.24, 1.9, 1.3, 1.6, 3.48, -7.4),
    box(0.42, 0.34, 0.42, -0.62, 3.66, 6.75),
  ];
  // Ribs along the white roof
  for (const x of [-0.95, -0.6, 0.6, 0.95]) parts.push(box(0.03, 0.03, 12.6, x, x * x > 0.6 ? 3.465 : 3.51, -2.6));
  return merge(parts);
}

function buildBlackGear(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Louvres let into both flanks of the pod
  for (const side of [-1, 1]) {
    for (const zc of [POD_Z - 0.95, POD_Z + 0.95]) {
      for (let i = 0; i < 9; i++) {
        const g = new THREE.BoxGeometry(0.02, 0.32, 0.1);
        g.rotateZ(side * 0.424);
        g.translate(side * 0.872, 3.72, zc - 0.68 + i * 0.17);
        parts.push(g);
      }
    }
    // Mirror on a long arm reaching forward from the cab corner
    const root = v3(side * 1.23, 3.16, HALF_LEN - 1.55);
    const elbow = v3(side * 1.4, 3.2, HALF_LEN - 0.62);
    parts.push(rodBetween(root, elbow, 0.022), rodBetween(elbow, v3(side * 1.4, 3.02, HALF_LEN - 0.5), 0.018));
    parts.push(box(0.15, 0.34, 0.07, side * 1.4, 2.86, HALF_LEN - 0.5));
  }
  const aerial = new THREE.CylinderGeometry(0.05, 0.07, 0.26, 12);
  aerial.translate(0.5, 3.62, 8.0);
  parts.push(aerial);
  // Wipers parked across the foot of the windscreen
  for (const s of [-1, 1]) {
    const a = v3(s * 0.98, GLASS_BOTTOM - 0.02, noseZ(0.98, GLASS_BOTTOM) + 0.03);
    const b = v3(s * 0.1, GLASS_BOTTOM + 0.22, noseZ(0.1, GLASS_BOTTOM + 0.22) + 0.03);
    parts.push(rodBetween(a, b, 0.012));
  }
  return merge(parts);
}

function buildPantograph(): THREE.BufferGeometry {
  const z = 5.0;
  const parts: THREE.BufferGeometry[] = [
    box(1.25, 0.07, 0.09, 0, 3.72, z + 0.75), box(1.25, 0.07, 0.09, 0, 3.72, z - 0.75),
    box(0.08, 0.07, 1.6, 0.55, 3.72, z), box(0.08, 0.07, 1.6, -0.55, 3.72, z),
    box(0.3, 0.16, 0.5, 0, 3.78, z + 0.55),
  ];
  // Insulators
  for (const x of [-0.55, 0.55]) for (const dz of [-0.75, 0.75]) {
    const c = new THREE.CylinderGeometry(0.05, 0.06, 0.2, 10);
    c.translate(x, 3.6, z + dz);
    parts.push(c);
  }
  // Single-arm frame reaching the contact wire at 5.2 m
  const knee = z - 0.85;
  const head = z + 0.35;
  parts.push(rodBetween(v3(0, 3.8, z + 0.6), v3(0, 4.52, knee), 0.05));
  parts.push(rodBetween(v3(0.13, 3.76, z + 0.3), v3(0.1, 4.4, knee + 0.06), 0.02));
  for (const s of [-1, 1]) parts.push(rodBetween(v3(s * 0.08, 4.52, knee), v3(s * 0.42, 5.1, head), 0.028));
  parts.push(rodBetween(v3(-0.16, 4.52, knee), v3(0.16, 4.52, knee), 0.03));
  for (const dz of [-0.14, 0.14]) {
    parts.push(box(1.15, 0.035, 0.05, 0, 5.165, head + dz));
    for (const s of [-1, 1]) parts.push(rodBetween(v3(s * 0.56, 5.16, head + dz), v3(s * 0.84, 4.98, head + dz), 0.014));
  }
  return merge(parts);
}

const LEAF_W = DOOR_W / 2 - 0.012;
const DOOR_BOTTOM = SKIRT_TOP + 0.05;
const DOOR_TOP = GLASS_TOP + 0.02;
export const DOOR_MID_Y = (DOOR_BOTTOM + DOOR_TOP) / 2;
export const DOOR_LEAF_OFFSET = DOOR_W / 4;

function buildDoorLeaf(half: 0 | 1): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(0.04, DOOR_TOP - DOOR_BOTTOM, LEAF_W);
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, half * 0.5 + uv.getX(i) * 0.5);
  return g;
}

export function createCarBodyGeometry(): CarBodyGeometry {
  return {
    shell: buildShell(),
    face: buildEnd(true),
    tail: buildEnd(false),
    under: buildUnder(),
    skirt: buildSkirt(),
    bogie: buildBogie(),
    roofGear: buildRoofGear(),
    blackGear: buildBlackGear(),
    pantograph: buildPantograph(),
    doorFront: buildDoorLeaf(0),
    doorRear: buildDoorLeaf(1),
  };
}

export function disposeCarBodyGeometry(g: CarBodyGeometry): void {
  for (const geo of Object.values(g) as THREE.BufferGeometry[]) geo.dispose();
}

export interface LiverySheets {
  color: THREE.CanvasTexture;
  light: THREE.CanvasTexture;
  gloss: THREE.CanvasTexture;
  face: THREE.CanvasTexture;
  /** Trailing cars carry a black panel in place of the red one. */
  faceTrailer: THREE.CanvasTexture;
  faceGloss: THREE.CanvasTexture;
  tail: THREE.CanvasTexture;
  door: THREE.CanvasTexture;
  doorLight: THREE.CanvasTexture;
}

type Ctx = CanvasRenderingContext2D;

function canvas2d(w: number, h: number): Ctx {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d')!;
}

function toTexture(ctx: Ctx, srgb: boolean): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(ctx.canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  return t;
}

const WHITE = '#f1f3f5';
const RED = '#c4122c';
const LIME = '#b9d81f';
const PURPLE = '#3f2467';
const LAVENDER = '#b7a9dd';
const SKIRT_GREY = '#555c63';
const BLACK = '#101316';
const GLASS_GLOSS = 'rgb(0,26,120)';
const PAINT_GLOSS = 'rgb(0,80,12)';

/** The railway's red roundel. */
function paintRoundel(ctx: Ctx, x: number, y: number, r: number, ring: boolean): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = RED;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#fff';
  if (ring) {
    ctx.lineWidth = r * 0.08;
    ctx.stroke();
  }
  ctx.lineWidth = r * 0.17;
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.62);
  ctx.lineTo(0, r * 0.62);
  ctx.moveTo(-r * 0.3, 0);
  ctx.lineTo(r * 0.3, 0);
  for (const s of [-1, 1]) {
    ctx.moveTo(-r * 0.46, s * r * 0.58);
    ctx.quadraticCurveTo(-r * 0.36, s * r * 0.2, 0, s * r * 0.2);
    ctx.quadraticCurveTo(r * 0.36, s * r * 0.2, r * 0.46, s * r * 0.58);
  }
  ctx.stroke();
  ctx.restore();
}

/** Seats, handrails and passengers glimpsed through a window. */
function paintInterior(ctx: Ctx, x: number, y: number, w: number, h: number, lit: boolean, seed: number): void {
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  if (lit) {
    g.addColorStop(0, '#fffaf0');
    g.addColorStop(0.3, '#d9d3c4');
    g.addColorStop(1, '#6d675c');
  } else {
    g.addColorStop(0, '#4d5860');
    g.addColorStop(0.35, '#2b343c');
    g.addColorStop(1, '#141a20');
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
  // Yellow stanchion, orange seat backs
  ctx.fillStyle = lit ? 'rgba(236,190,50,0.95)' : 'rgba(196,152,40,0.55)';
  ctx.fillRect(x + w * (0.3 + 0.4 * ((seed * 0.37) % 1)), y, w * 0.022, h);
  ctx.fillStyle = lit ? 'rgba(196,96,40,0.9)' : 'rgba(120,62,34,0.6)';
  for (const k of [0.08, 0.56]) {
    ctx.beginPath();
    ctx.roundRect(x + w * k, y + h * 0.78, w * 0.34, h * 0.3, w * 0.06);
    ctx.fill();
  }
  // Passengers
  ctx.fillStyle = lit ? 'rgba(34,32,38,0.9)' : 'rgba(10,12,16,0.75)';
  for (let k = 0; k < 2; k++) {
    if ((seed * 7 + k * 5) % 3 === 0) continue;
    const cx = x + w * (0.26 + 0.48 * k);
    const top = y + h * (0.42 + 0.1 * ((seed + k) % 3));
    ctx.beginPath();
    ctx.arc(cx, top, w * 0.085, 0, Math.PI * 2);
    ctx.roundRect(cx - w * 0.15, top + w * 0.08, w * 0.3, h, w * 0.1);
    ctx.fill();
  }
  ctx.restore();
}

/** Smooth curve through points given as [metres from the nose, height]. */
function wavePath(ctx: Ctx, pts: [number, number][], X: (m: number) => number, Y: (y: number) => number, reverse = false): void {
  const p = (reverse ? [...pts].reverse() : pts).map(([m, y]): [number, number] => [X(m), Y(y)]);
  ctx.lineTo(p[0][0], p[0][1]);
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[Math.max(0, i - 1)];
    const b = p[i];
    const c = p[i + 1];
    const d = p[Math.min(p.length - 1, i + 2)];
    ctx.bezierCurveTo(
      b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6, c[0] - (d[0] - b[0]) / 6, c[1] - (d[1] - b[1]) / 6, c[0], c[1],
    );
  }
}

/** A ribbon of varying thickness: [metres from the nose, height, thickness]. */
function paintRibbon(ctx: Ctx, color: string, pts: [number, number, number][], X: (m: number) => number, Y: (y: number) => number): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(X(pts[0][0]), Y(pts[0][1]));
  wavePath(ctx, pts.map(([m, y, t]) => [m, y + t / 2]), X, Y);
  wavePath(ctx, pts.map(([m, y, t]) => [m, y - t / 2]), X, Y, true);
  ctx.closePath();
  ctx.fill();
}

const JOINT = HALF_LEN - CAB_JOINT_Z;

/** The wave pattern of the platform side rises to a crest at the middle of each door. */
function paintLeftWaves(ctx: Ctx, X: (m: number) => number, Y: (y: number) => number): void {
  const lav: [number, number, number][] = [[0, 1.13, 0.05], [1.6, 1.2, 0.06], [3.1, 1.42, 0.07], [JOINT + 0.5, 1.56, 0.07]];
  const pur: [number, number, number][] = [[0, 1.05, 0.04], [1.6, 1.09, 0.06], [3.1, 1.26, 0.08], [JOINT + 0.3, 1.42, 0.07]];
  const lim: [number, number, number][] = [[0, 0.99, 0.05], [1.6, 1.01, 0.08], [3.1, 1.13, 0.12], [JOINT + 0.3, 1.32, 0.1]];
  const low: [number, number, number][] = [[JOINT + 0.2, 1.25, 0.02], [JOINT + 0.9, 1.22, 0.04]];
  for (const z of DOOR_CENTRES_Z) {
    const m = HALF_LEN - z;
    lav.push([m - 0.75, 1.42, 0.07], [m, 1.33, 0.05], [m + 0.75, 1.43, 0.07], [m + BAY * 1.45, 1.55, 0.08]);
    pur.push([m - 0.75, 1.27, 0.06], [m, 1.46, 0.08], [m + 0.75, 1.27, 0.06], [m + BAY * 1.45, 1.25, 0.05]);
    lim.push([m - 0.75, 1.36, 0.08], [m, 1.57, 0.07], [m + 0.75, 1.37, 0.09], [m + BAY * 1.45, 1.31, 0.07]);
    low.push([m - 0.75, 1.18, 0.07], [m, 1.2, 0.36], [m + 0.75, 1.18, 0.07], [m + BAY * 1.45, 1.18, 0.05]);
  }
  paintRibbon(ctx, LAVENDER, low, X, Y);
  paintRibbon(ctx, LAVENDER, lav, X, Y);
  paintRibbon(ctx, LIME, lim, X, Y);
  paintRibbon(ctx, PURPLE, pur, X, Y);
}

function paintRightWaves(ctx: Ctx, X: (m: number) => number, Y: (y: number) => number): void {
  paintRibbon(ctx, LAVENDER, [[0, 1.12, 0.03], [1.7, 1.2, 0.05], [4.2, 1.44, 0.06], [6.2, 1.55, 0.07], [9, 1.5, 0.05], [12.5, 1.58, 0.08], [15.5, 1.68, 0.09], [18, 1.6, 0.05], [CAR_LEN, 1.68, 0.04]], X, Y);
  paintRibbon(ctx, LAVENDER, [[4.6, 1.36, 0.02], [6.2, 1.24, 0.08], [8.2, 1.14, 0.12], [10.4, 1.2, 0.13], [12.4, 1.2, 0.17], [15, 1.3, 0.13], [17.4, 1.3, 0.2], [CAR_LEN, 1.24, 0.2]], X, Y);
  paintRibbon(ctx, PURPLE, [[0, 1.04, 0.03], [1.7, 1.08, 0.05], [3.4, 1.26, 0.07], [5.0, 1.38, 0.05], [6.6, 1.24, 0.05], [8.4, 1.18, 0.07], [10.6, 1.28, 0.07], [12.2, 1.28, 0.06], [14.2, 1.34, 0.08], [16.6, 1.49, 0.09], [18.4, 1.4, 0.07], [CAR_LEN, 1.5, 0.07]], X, Y);
  paintRibbon(ctx, LIME, [[0, 0.99, 0.05], [1.6, 1.01, 0.06], [3.2, 1.12, 0.13], [4.7, 1.36, 0.08], [6.8, 1.34, 0.08], [9.4, 1.42, 0.13], [11.8, 1.38, 0.07], [14.4, 1.45, 0.11], [16.8, 1.56, 0.09], [18.6, 1.5, 0.06], [CAR_LEN, 1.54, 0.05]], X, Y);
}

const SHEET_W = 4096;
const SHEET_H = 640; // one side

export function createLiverySheets(): LiverySheets {
  const W = SHEET_W;
  const H = SHEET_H;
  const color = canvas2d(W, H * 2);
  const light = canvas2d(W / 2, H);
  const gloss = canvas2d(W / 2, H);
  light.scale(0.5, 0.5);
  gloss.scale(0.5, 0.5);
  light.fillStyle = '#000';
  light.fillRect(0, 0, W, H * 2);
  gloss.fillStyle = PAINT_GLOSS;
  gloss.fillRect(0, 0, W, H * 2);
  const row = (y: number) => H - ((y - SKIRT_BOTTOM) / (SHEET_TOP - SKIRT_BOTTOM)) * H;
  const px = W / CAR_LEN;
  const py = H / (SHEET_TOP - SKIRT_BOTTOM);

  for (const side of [0, 1]) {
    const isLeft = side === 0;
    // Metres from the nose to a place on the sheet
    const X = (m: number) => (isLeft ? m : CAR_LEN - m) * px;
    const span = (m0: number, m1: number): [number, number] => [Math.min(X(m0), X(m1)), Math.abs(m1 - m0) * px];
    for (const c of [color, light, gloss]) {
      c.save();
      c.beginPath();
      c.rect(0, side * H, W, H);
      c.clip();
      c.translate(0, side * H);
    }

    color.fillStyle = WHITE;
    color.fillRect(0, 0, W, H);
    // Red cantrail; over the cab it dips to meet the pillar
    color.fillStyle = RED;
    color.fillRect(0, row(RED_TOP), W, row(GLASS_TOP) - row(RED_TOP));
    // Black window band, cab glazing included
    color.fillStyle = BLACK;
    const [bx, bw] = span(0, CAR_LEN - 0.12);
    color.fillRect(bx, row(GLASS_TOP), bw, row(GLASS_BOTTOM) - row(GLASS_TOP));
    gloss.fillStyle = 'rgb(0,58,40)';
    gloss.fillRect(bx, row(GLASS_TOP), bw, row(GLASS_BOTTOM) - row(GLASS_TOP));
    // Black corner where the windscreen wraps round
    color.beginPath();
    color.moveTo(X(0), row(SHEET_TOP));
    color.lineTo(X(0.62), row(SHEET_TOP));
    color.lineTo(X(0.5), row(GLASS_TOP));
    color.lineTo(X(0), row(GLASS_TOP));
    color.fill();

    if (isLeft) paintLeftWaves(color, X, row);
    else paintRightWaves(color, X, row);

    // Red flash under the cab window, running to a point at the joint
    color.fillStyle = RED;
    color.beginPath();
    color.moveTo(X(-0.3), row(GLASS_BOTTOM));
    color.lineTo(X(JOINT - 0.1), row(GLASS_BOTTOM));
    color.quadraticCurveTo(X(1.8), row(1.6), X(-0.3), row(1.4));
    color.fill();

    const window = (m0: number, m1: number, seed: number, vent: boolean, y0 = GLASS_BOTTOM + 0.08, y1 = GLASS_TOP - 0.06): void => {
      const [x, w] = span(m0, m1);
      const top = row(y1);
      const h = row(y0) - top;
      paintInterior(color, x, top, w, h, false, seed);
      paintInterior(light, x, top, w, h, true, seed);
      gloss.fillStyle = GLASS_GLOSS;
      gloss.fillRect(x, top, w, h);
      color.strokeStyle = '#050607';
      color.lineWidth = 5;
      color.strokeRect(x, top, w, h);
      if (vent) {
        color.fillStyle = '#07090b';
        color.fillRect(x, top + h * 0.21, w, 7);
        light.fillStyle = '#000';
        light.fillRect(x, top + h * 0.21, w, 7);
      }
      // Sky caught in the glass
      color.fillStyle = 'rgba(196,216,230,0.12)';
      color.beginPath();
      color.moveTo(x + w * 0.16, top);
      color.lineTo(x + w * 0.52, top);
      color.lineTo(x + w * 0.28, top + h);
      color.lineTo(x, top + h);
      color.fill();
    };

    // Cab side: one large pane and a sliding light behind it
    window(0.62, 2.15, 3, false);
    window(2.24, 2.95, 5, false);

    for (let k = 0; k < 9; k++) {
      const m = HALF_LEN - bayCentre(k);
      if (isLeft && DOOR_BAYS.includes(k)) {
        // Doorway behind the leaves
        const [x, w] = span(m - DOOR_W / 2, m + DOOR_W / 2);
        const top = row(DOOR_TOP);
        const h = row(DOOR_BOTTOM) - top;
        paintInterior(color, x, top, w, h, true, k);
        color.fillStyle = 'rgba(10,12,14,0.4)';
        color.fillRect(x, top, w, h);
        paintInterior(light, x, top, w, h, true, k);
        color.fillStyle = BLACK;
        color.fillRect(x - 12, top, 12, h);
        color.fillRect(x + w, top, 12, h);
        continue;
      }
      const wide = isLeft || k % 3 !== 0 ? 1.36 : 1.16;
      window(m - wide / 2, m + wide / 2, k + side * 4, isLeft || k % 3 !== 0);
      if (!isLeft && k % 3 === 0) {
        // Emergency exits carry green labels
        const [x, w] = span(m - 0.3, m + 0.3);
        color.fillStyle = '#1f9d62';
        color.fillRect(x, row(GLASS_TOP - 0.1), w, 0.055 * py);
      }
    }

    // Joints: cab module, rear corner
    color.fillStyle = 'rgba(20,24,28,0.85)';
    color.fillRect(X(JOINT) - 2, row(GLASS_BOTTOM), 4, H);
    color.fillStyle = 'rgba(90,96,104,0.35)';
    for (const m of [9.2, 14.4]) color.fillRect(X(m), row(GLASS_BOTTOM), 2, H);

    paintRoundel(color, X(JOINT - 0.62), row(2.42), 0.115 * px, false);
    // Orange side repeaters
    color.fillStyle = '#f08a1c';
    light.fillStyle = '#b85a0a';
    for (const m of [JOINT - 0.02, CAR_LEN - 0.2]) {
      const [x, w] = span(m - 0.045, m + 0.045);
      color.fillRect(x, row(2.46), w, 0.2 * py);
      light.fillRect(x, row(2.46), w, 0.2 * py);
    }

    color.fillStyle = '#15181b';
    color.font = `700 ${Math.round(0.2 * py)}px "Avenir Next", "Helvetica Neue", Arial, sans-serif`;
    color.textAlign = 'center';
    color.fillText('1133', X(JOINT - 0.36), row(1.56));

    // Skirt: panel lines, hatches, small labels
    color.fillStyle = SKIRT_GREY;
    color.fillRect(0, row(SKIRT_TOP), W, H);
    color.fillStyle = 'rgba(18,20,24,0.8)';
    color.fillRect(0, row(SKIRT_TOP) - 3, W, 5);
    for (let m = 1.7; m < CAR_LEN; m += 1.31) color.fillRect(X(m), row(SKIRT_TOP), 3, H);
    color.fillStyle = 'rgba(28,31,35,0.75)';
    for (const m of [5.0, 8.7, 11.3]) {
      const [x, w] = span(m, m + 0.62);
      for (let i = 0; i < 5; i++) color.fillRect(x, row(0.88) + i * 13, w, 6);
    }
    for (const [m, c] of [[3.1, '#e7c81e'], [6.9, '#d8262c'], [10.1, '#e7c81e'], [16.8, '#e7c81e']] as const) {
      const [x, w] = span(m, m + 0.14);
      color.fillStyle = c;
      color.fillRect(x, row(0.82), w, 0.07 * py);
    }
    gloss.fillStyle = 'rgb(0,140,40)';
    gloss.fillRect(0, row(SKIRT_TOP), W, H);

    // Road dirt towards the bottom, streaks from the roof
    const dirt = color.createLinearGradient(0, row(1.2), 0, H);
    dirt.addColorStop(0, 'rgba(84,72,56,0)');
    dirt.addColorStop(1, 'rgba(84,72,56,0.3)');
    color.fillStyle = dirt;
    color.fillRect(0, row(1.2), W, H);
    for (const c of [color, light, gloss]) c.restore();
  }

  const lead = paintFace(false);
  const trailer = paintFace(true);
  const [door, doorLight] = paintDoors();
  return {
    color: toTexture(color, true),
    light: toTexture(light, true),
    gloss: toTexture(gloss, false),
    face: toTexture(lead.face, true),
    faceTrailer: toTexture(trailer.face, true),
    faceGloss: toTexture(lead.gloss, false),
    tail: toTexture(paintTail(), true),
    door: toTexture(door, true),
    doorLight: toTexture(doorLight, true),
  };
}

const FACE_PX = 1024;
const faceY = (y: number) => FACE_PX - ((y - SKIRT_BOTTOM) / (BODY_TOP - SKIRT_BOTTOM)) * FACE_PX;
const FACE_HALF_M = HALF_W * NOSE[0][1];
const faceX = (x: number) => FACE_PX * (0.5 + (x / FACE_HALF_M) * 0.5);

function paintFace(trailer: boolean): { face: Ctx; gloss: Ctx } {
  const F = FACE_PX;
  const face = canvas2d(F, F);
  const gloss = canvas2d(F, F);
  face.fillStyle = WHITE;
  face.fillRect(0, 0, F, F);
  gloss.fillStyle = PAINT_GLOSS;
  gloss.fillRect(0, 0, F, F);

  // Shield below the windscreen
  face.fillStyle = trailer ? BLACK : RED;
  face.beginPath();
  face.moveTo(0, faceY(GLASS_BOTTOM + 0.05));
  face.lineTo(F, faceY(GLASS_BOTTOM + 0.05));
  face.lineTo(F, faceY(1.45));
  face.quadraticCurveTo(faceX(0.78), faceY(1.36), faceX(0.56), faceY(1.29));
  face.quadraticCurveTo(faceX(0.45), faceY(1.255), faceX(0.3), faceY(1.255));
  face.lineTo(faceX(-0.3), faceY(1.255));
  face.quadraticCurveTo(faceX(-0.45), faceY(1.255), faceX(-0.56), faceY(1.29));
  face.quadraticCurveTo(faceX(-0.78), faceY(1.36), 0, faceY(1.45));
  face.fill();
  paintRoundel(face, F / 2, faceY(1.5), 50, true);

  // Windscreen reaches from the shield to the roof, black round the edges
  face.fillStyle = BLACK;
  face.fillRect(0, 0, F, faceY(GLASS_BOTTOM));
  gloss.fillStyle = GLASS_GLOSS;
  gloss.fillRect(0, 0, F, faceY(GLASS_BOTTOM));
  const ws = face.createLinearGradient(0, faceY(2.95), 0, faceY(GLASS_BOTTOM));
  ws.addColorStop(0, '#46535b');
  ws.addColorStop(0.5, '#28323a');
  ws.addColorStop(1, '#12171b');
  face.fillStyle = ws;
  face.beginPath();
  face.roundRect(faceX(-1.0), faceY(2.93), faceX(1.0) - faceX(-1.0), faceY(1.84) - faceY(2.93), 26);
  face.fill();
  // Cab wall, desk and a driver behind the glass
  face.fillStyle = 'rgba(150,158,162,0.22)';
  face.fillRect(faceX(-0.62), faceY(2.8), faceX(0.9) - faceX(-0.62), faceY(2.1) - faceY(2.8));
  face.fillStyle = 'rgba(8,10,12,0.9)';
  face.fillRect(faceX(-0.98), faceY(2.03), faceX(0.98) - faceX(-0.98), faceY(1.85) - faceY(2.03));
  if (!trailer) {
    face.fillStyle = '#c7a83a';
    face.beginPath();
    face.roundRect(faceX(-0.24), faceY(2.27), faceX(0.24) - faceX(-0.24), 110, 34);
    face.fill();
    face.fillStyle = '#9b7a62';
    face.beginPath();
    face.arc(faceX(0), faceY(2.41), 38, 0, Math.PI * 2);
    face.fill();
    face.fillStyle = '#1c1a1a';
    face.beginPath();
    face.arc(faceX(0), faceY(2.44), 39, Math.PI, Math.PI * 2);
    face.fill();
  }
  face.fillStyle = 'rgba(205,222,232,0.13)';
  face.beginPath();
  face.moveTo(faceX(-0.85), faceY(2.93));
  face.lineTo(faceX(-0.25), faceY(2.93));
  face.lineTo(faceX(-0.62), faceY(1.85));
  face.lineTo(faceX(-0.98), faceY(1.85));
  face.fill();
  // Running number in amber lamps, on the left as seen from the street
  if (!trailer) {
    const led = canvas2d(150, 64);
    drawLamps(led, 150, 64, 3, (c, _w, h) => {
      c.font = `800 ${h * 1.05}px "Helvetica Neue", Arial, sans-serif`;
      c.fillText('023', 1, h * 0.56);
    });
    face.drawImage(led.canvas, faceX(-0.96), faceY(2.86));
  }

  // Lamp clusters
  for (const s of [-1, 1]) {
    face.fillStyle = '#8d9397';
    face.beginPath();
    face.roundRect(faceX(s * 0.74) - 142, faceY(1.185), 284, 84, 26);
    face.fill();
    face.fillStyle = '#2b2f33';
    for (const x of [0.53, 0.73, 0.93]) {
      face.beginPath();
      face.arc(faceX(s * x), faceY(1.185) + 42, 36, 0, Math.PI * 2);
      face.fill();
    }
    face.fillStyle = '#e8871c';
    face.beginPath();
    face.arc(faceX(s * 0.93), faceY(1.185) + 42, 28, 0, Math.PI * 2);
    face.fill();
  }
  face.fillStyle = SKIRT_GREY;
  face.fillRect(0, faceY(SKIRT_TOP - 0.02), F, F);
  gloss.fillStyle = 'rgb(0,140,40)';
  gloss.fillRect(0, faceY(SKIRT_TOP - 0.02), F, F);
  return { face, gloss };
}

/** Heights and places of the lamps, matching the painted clusters. */
const LAMP_Y = 1.185 - (42 / FACE_PX) * (BODY_TOP - SKIRT_BOTTOM);
export const HEAD_LAMPS: [number, number][] = [[-0.73, LAMP_Y], [-0.53, LAMP_Y], [0.53, LAMP_Y], [0.73, LAMP_Y]];
export const TAIL_LAMPS: [number, number][] = [[-0.95, 1.12], [0.95, 1.12]];
/** Destination sign behind the top of the windscreen. */
export const SIGN = { width: 1.34, height: 0.34, y: 3.12 };

function paintTail(): Ctx {
  const F = 512;
  const c = canvas2d(F, F);
  const Y = (y: number) => F - ((y - SKIRT_BOTTOM) / (BODY_TOP - SKIRT_BOTTOM)) * F;
  c.fillStyle = WHITE;
  c.fillRect(0, 0, F, F);
  c.fillStyle = RED;
  c.fillRect(0, Y(RED_TOP), F, Y(GLASS_TOP) - Y(RED_TOP));
  c.fillStyle = BLACK;
  c.fillRect(0, Y(GLASS_TOP), F, Y(GLASS_BOTTOM) - Y(GLASS_TOP));
  const g = c.createLinearGradient(0, Y(2.9), 0, Y(1.86));
  g.addColorStop(0, '#47525a');
  g.addColorStop(1, '#171d22');
  c.fillStyle = g;
  c.beginPath();
  c.roundRect(76, Y(2.9), F - 152, Y(1.86) - Y(2.9), 14);
  c.fill();
  c.fillStyle = '#23272b';
  for (const x of [50, F - 50]) {
    c.beginPath();
    c.roundRect(x - 26, Y(1.2), 52, 30, 10);
    c.fill();
  }
  c.fillStyle = SKIRT_GREY;
  c.fillRect(0, Y(SKIRT_TOP), F, F);
  return c;
}

/** Both leaves of a door side by side, front leaf on the left. */
function paintDoors(): [Ctx, Ctx] {
  const W = 512;
  const H = 720;
  const door = canvas2d(W, H);
  const light = canvas2d(W, H);
  light.fillStyle = '#000';
  light.fillRect(0, 0, W, H);
  door.fillStyle = WHITE;
  door.fillRect(0, 0, W, H);
  const m0 = -DOOR_W / 2;
  const X = (m: number) => ((m - (HALF_LEN - DOOR_CENTRES_Z[0]) - m0) / DOOR_W) * W;
  const Y = (y: number) => H - ((y - DOOR_BOTTOM) / (DOOR_TOP - DOOR_BOTTOM)) * H;
  paintLeftWaves(door, X, Y);
  // Tall panes, cut off at an angle at the foot towards the outer edge
  for (const s of [0, 1]) {
    const outer = s === 0 ? 40 : W - 40;
    const inner = s === 0 ? W / 2 - 62 : W / 2 + 62;
    const pane = (c: Ctx, grow: number) => {
      const o = outer - Math.sign(inner - outer) * grow;
      const i = inner + Math.sign(inner - outer) * grow;
      c.beginPath();
      c.moveTo(o, Y(2.9) - grow);
      c.lineTo(i, Y(2.9) - grow);
      c.lineTo(i, Y(1.84) + grow);
      c.lineTo((o * 2 + i) / 3, Y(1.62) + grow);
      c.lineTo(o, Y(1.76) + grow);
      c.closePath();
    };
    door.fillStyle = BLACK;
    pane(door, 9);
    door.fill();
    for (const [c, lit] of [[door, false], [light, true]] as const) {
      c.save();
      pane(c, 0);
      c.clip();
      const x = Math.min(outer, inner);
      paintInterior(c, x, Y(2.9), Math.abs(inner - outer), Y(1.62) - Y(2.9), lit, 2 + s * 3);
      c.restore();
    }
    door.fillStyle = '#e8c21f';
    door.fillRect(Math.min(outer, inner) + 8, Y(2.88), Math.abs(inner - outer) - 16, 16);
    // Rubber edges
    door.fillStyle = '#14171a';
    door.fillRect(s === 0 ? 0 : W - 12, 0, 12, H);
    door.fillRect(s === 0 ? W / 2 - 5 : W / 2, 0, 5, H);
  }
  return [door, light];
}

export interface CarMaterials {
  shell: THREE.MeshStandardMaterial;
  face: THREE.MeshStandardMaterial;
  faceTrailer: THREE.MeshStandardMaterial;
  tail: THREE.MeshStandardMaterial;
  door: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  skirt: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  maroon: THREE.MeshStandardMaterial;
}

export function createCarMaterials(sheets: LiverySheets): CarMaterials {
  const lit = { emissive: 0xffffff, emissiveIntensity: 0 };
  const face = (map: THREE.Texture) => new THREE.MeshStandardMaterial({
    map, roughnessMap: sheets.faceGloss, metalnessMap: sheets.faceGloss, roughness: 1, metalness: 1,
  });
  return {
    shell: new THREE.MeshStandardMaterial({
      map: sheets.color, emissiveMap: sheets.light, roughnessMap: sheets.gloss, metalnessMap: sheets.gloss,
      roughness: 1, metalness: 1, ...lit,
    }),
    face: face(sheets.face),
    faceTrailer: face(sheets.faceTrailer),
    tail: new THREE.MeshStandardMaterial({ map: sheets.tail, roughness: 0.35, metalness: 0.1 }),
    door: new THREE.MeshStandardMaterial({ map: sheets.door, emissiveMap: sheets.doorLight, roughness: 0.3, metalness: 0.05, ...lit }),
    dark: new THREE.MeshStandardMaterial({ color: 0x1f2225, roughness: 0.78, metalness: 0.3 }),
    skirt: new THREE.MeshStandardMaterial({ color: 0x4e555c, roughness: 0.55, metalness: 0.2 }),
    roof: new THREE.MeshStandardMaterial({ color: 0x8b949b, roughness: 0.55, metalness: 0.35 }),
    maroon: new THREE.MeshStandardMaterial({ color: 0x6d1622, roughness: 0.6, metalness: 0.2 }),
  };
}

const LED_W = 640;
const LED_H = 160;

/** Amber dot-matrix destination sign: English above Chinese on the left, route number on the right. */
export class DestinationSign {
  public readonly texture: THREE.CanvasTexture;
  private readonly ctx = canvas2d(LED_W, LED_H);

  constructor() {
    this.texture = toTexture(this.ctx, true);
    this.show('', '', '');
  }

  public show(route: string, zh: string, en: string): void {
    drawLamps(this.ctx, LED_W, LED_H, 4, (c, w, h) => {
      c.font = `800 ${Math.round(h * 0.92)}px "Helvetica Neue", Arial, sans-serif`;
      const rw = Math.min(w * 0.4, c.measureText(route).width);
      c.fillText(route, w - rw - 1, h * 0.54, w * 0.4);
      const room = w - rw - 7;
      c.textAlign = 'center';
      c.font = `600 ${Math.max(9, Math.round(h * 0.26))}px "Helvetica Neue", Arial, sans-serif`;
      c.fillText(en.toUpperCase(), 1 + room / 2, h * 0.15, room);
      c.font = `700 ${Math.round(h * 0.66)}px "PingFang HK", "Noto Sans TC", sans-serif`;
      c.fillText(zh, 1 + room / 2, h * 0.65, room);
      c.textAlign = 'left';
    });
    this.texture.needsUpdate = true;
  }
}

/** Draws small with `paint`, then turns every pixel into one round amber lamp. */
function drawLamps(ctx: Ctx, w: number, h: number, pitch: number, paint: (c: Ctx, cols: number, rows: number) => void): void {
  const cols = Math.floor(w / pitch);
  const rows = Math.floor(h / pitch);
  const small = canvas2d(cols, rows);
  small.fillStyle = '#000';
  small.fillRect(0, 0, cols, rows);
  small.fillStyle = '#fff';
  small.textBaseline = 'middle';
  paint(small, cols, rows);
  const data = small.getImageData(0, 0, cols, rows).data;
  ctx.fillStyle = '#070605';
  ctx.fillRect(0, 0, w, h);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = data[(r * cols + c) * 4] / 255;
      ctx.fillStyle = v > 0.36 ? `rgba(255,${150 + v * 40},${38 + v * 30},${0.55 + v * 0.45})` : 'rgba(80,52,20,0.28)';
      ctx.beginPath();
      ctx.arc((c + 0.5) * pitch, (r + 0.5) * pitch, pitch * 0.42, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/** The same lamps with the route number first, used on platform-style signs and the loading screen. */
export function drawLedSign(
  ctx: CanvasRenderingContext2D, w: number, h: number, route: string, zh: string, en: string, pitch = 4,
): void {
  drawLamps(ctx, w, h, pitch, (c, cols, rows) => {
    c.font = `800 ${Math.round(rows * 0.92)}px "Helvetica Neue", Arial, sans-serif`;
    c.fillText(route, 1, rows * 0.55);
    const left = Math.max(cols * 0.36, c.measureText(route).width + 5);
    c.font = `700 ${Math.round(rows * 0.62)}px "PingFang HK", "Noto Sans TC", sans-serif`;
    c.fillText(zh, left, rows * 0.36, cols - left - 1);
    c.font = `600 ${Math.max(7, Math.round(rows * 0.33))}px "Helvetica Neue", Arial, sans-serif`;
    c.fillText(en, left, rows * 0.84, cols - left - 1);
  });
}
