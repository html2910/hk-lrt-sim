import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { DriveState } from '../ui/instruments';
import { CAB_EYE, CAB_PITCH, CabInterior } from './CabInterior';
import {
  BOGIE_FRONT_OFF, BOGIE_REAR_OFF, CAR_LEN, createCarBodyGeometry, createCarMaterials, createLiverySheets,
  DestinationSign, disposeCarBodyGeometry, DOOR_CENTRES_Z, DOOR_LEAF_OFFSET, DOOR_MID_Y, HALF_W, HEAD_LAMPS, noseZ, SIGN,
  TAIL_LAMPS,
  type CarBodyGeometry, type CarMaterials, type LiverySheets,
} from './CarBody';
import { createEmptySplineSample, type RouteSpline } from './RouteSpline';

export type CameraMode = 'cab' | 'chase' | 'trackside' | 'freefly';

const COUPLER_GAP = 0.6;
const CAR2_NOSE_OFFSET = CAR_LEN + COUPLER_GAP;
const HALF_LEN = CAR_LEN * 0.5;
const CAB_FOV = 58;
const OUTSIDE_FOV = 48;
/** Camera places for the menu, in car coordinates ahead of the nose, best first. */
const MENU_SHOTS: [number, number, number][] = [[-6.4, 1.9, 9.5], [-4.2, 2.3, 9], [6.4, 2.4, 9.5], [-2.8, 2.6, 10], [2.8, 2.6, 10]];

interface DoorPair {
  front: THREE.Mesh;
  rear: THREE.Mesh;
  z: number;
}

export interface CarRig {
  group: THREE.Group;
  frontBogie: THREE.Object3D;
  rearBogie: THREE.Object3D;
  frontFace: THREE.Object3D[];
  doors: DoorPair[];
}

export interface CarParts {
  geo: CarBodyGeometry;
  mats: CarMaterials;
  headLamp: THREE.Material;
  tailLamp: THREE.Material;
  sign: THREE.Material;
  lampGeo: THREE.BufferGeometry;
  tailGeo: THREE.BufferGeometry;
  signGeo: THREE.BufferGeometry;
}

/** Assembles one car. Used for the player's tram and for all the others. */
export function assembleCar(p: CarParts, opts: { lead: boolean; pantograph: boolean; looseBogies: boolean }): CarRig {
  const group = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, shadow = true): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = shadow;
    m.receiveShadow = shadow;
    group.add(m);
    return m;
  };
  add(p.geo.shell, p.mats.shell);
  add(p.geo.under, p.mats.dark);
  add(p.geo.skirt, p.mats.skirt);
  add(p.geo.roofGear, p.mats.roof);
  add(p.geo.tail, p.mats.tail);
  if (opts.pantograph) add(p.geo.pantograph, p.mats.maroon);

  // Everything the driver would see from the wrong side is hidden in the cab view
  const frontFace: THREE.Object3D[] = [
    add(p.geo.face, opts.lead ? p.mats.face : p.mats.faceTrailer),
    add(p.geo.blackGear, p.mats.dark),
  ];
  if (opts.lead) {
    const sign = add(p.signGeo, p.sign, false);
    frontFace.push(sign, add(p.lampGeo, p.headLamp, false));
  }
  add(p.tailGeo, p.tailLamp, false);

  const doors: DoorPair[] = [];
  for (const z of DOOR_CENTRES_Z) {
    doors.push({ front: add(p.geo.doorFront, p.mats.door), rear: add(p.geo.doorRear, p.mats.door), z });
  }

  const frontBogie = new THREE.Mesh(p.geo.bogie, p.mats.dark);
  const rearBogie = new THREE.Mesh(p.geo.bogie, p.mats.dark);
  if (!opts.looseBogies) {
    frontBogie.position.z = HALF_LEN - BOGIE_FRONT_OFF;
    rearBogie.position.z = HALF_LEN - BOGIE_REAR_OFF;
    group.add(frontBogie, rearBogie);
  }
  const rig = { group, frontBogie, rearBogie, frontFace, doors };
  setDoors(rig, 0);
  return rig;
}

/** The sign follows the curve of the windscreen. */
function buildSign(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(SIGN.width, SIGN.height, 12, 1);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = SIGN.y + p.getY(i);
    p.setXYZ(i, p.getX(i), y, noseZ(p.getX(i), y) + 0.03);
  }
  return g;
}

function lampDiscs(at: [number, number][], r: number, z: (x: number, y: number) => number, back: boolean): THREE.BufferGeometry {
  const discs = at.map(([x, y]) => {
    const g = new THREE.CircleGeometry(r, 20);
    if (back) g.rotateY(Math.PI);
    g.translate(x, y, z(x, y));
    return g;
  });
  const merged = mergeGeometries(discs, false)!;
  for (const g of discs) g.dispose();
  return merged;
}

export function createCarParts(sheets: LiverySheets, geo: CarBodyGeometry, sign: DestinationSign): CarParts {
  return {
    geo,
    mats: createCarMaterials(sheets),
    headLamp: new THREE.MeshBasicMaterial({ color: 0xfff4d8 }),
    tailLamp: new THREE.MeshBasicMaterial({ color: 0xe02a20 }),
    sign: new THREE.MeshBasicMaterial({ map: sign.texture, toneMapped: false }),
    lampGeo: lampDiscs(HEAD_LAMPS, 0.058, (x, y) => noseZ(x, y) + 0.012, false),
    tailGeo: lampDiscs(TAIL_LAMPS, 0.065, () => -CAR_LEN / 2 - 0.03, true),
    signGeo: buildSign(),
  };
}

export function disposeCarParts(p: CarParts): void {
  for (const m of [...Object.values(p.mats), p.headLamp, p.tailLamp, p.sign]) m.dispose();
  p.lampGeo.dispose();
  p.tailGeo.dispose();
  p.signGeo.dispose();
}

export interface CameraSurroundings {
  groundAt: (x: number, z: number) => number;
  trackClearance: (x: number, z: number) => number;
  /** Distance from `from` to the first wall or roof on the way to `to`; Infinity when the view is open. */
  openDistance: (from: THREE.Vector3, to: THREE.Vector3) => number;
}

export class LRVModel {
  public readonly root = new THREE.Group();
  public readonly cab = new CabInterior();
  /** Shared with the other trams on the network. */
  public readonly geometry = createCarBodyGeometry();
  public readonly sheets = createLiverySheets();
  public consistMode: '1car' | '2car' = '2car';
  public headlightsOn = true;

  private readonly sign = new DestinationSign();
  private readonly parts: CarParts;
  private readonly car1: CarRig;
  private readonly car2: CarRig;
  private readonly coupler: THREE.Mesh;
  private readonly headSpot: THREE.SpotLight;
  private readonly headLampMat: THREE.MeshBasicMaterial;
  private readonly surroundings: CameraSurroundings;
  private readonly car1FrontPos = new THREE.Vector3();
  private night = 0;

  private cameraMode: CameraMode = 'cab';
  private menuView = false;
  private chaseYaw = 0.5;
  private chasePitch = 0.2;
  private chaseZoom = 1;
  /** Share of the wanted camera distance that is free of walls and roofs. */
  private chaseReach = 1;
  private chaseReachGoal = 1;
  private viewCheckTimer = 0;
  private menuShot = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private lookHeld = false;
  private bodyPitch = 0;
  private bodyRoll = 0;
  private readonly tracksideCamPos = new THREE.Vector3();
  private tracksideAnchorDist = -99999;

  // Scratch objects, reused every frame
  private readonly _sFront = createEmptySplineSample();
  private readonly _sRear = createEmptySplineSample();
  private readonly _sCam = createEmptySplineSample();
  private readonly _vFront = new THREE.Vector3();
  private readonly _vRear = new THREE.Vector3();
  private readonly _vLook = new THREE.Vector3();
  private readonly _vEye = new THREE.Vector3();
  private readonly _vTarget = new THREE.Vector3();
  private readonly _qCar = new THREE.Quaternion();
  private readonly _qLook = new THREE.Quaternion();
  private readonly _eLook = new THREE.Euler(0, 0, 0, 'YXZ');

  constructor(surroundings: CameraSurroundings) {
    this.root.name = 'PhaseVLRV';
    this.surroundings = surroundings;
    this.parts = createCarParts(this.sheets, this.geometry, this.sign);
    this.headLampMat = this.parts.headLamp as THREE.MeshBasicMaterial;

    this.car1 = assembleCar(this.parts, { lead: true, pantograph: true, looseBogies: true });
    this.car2 = assembleCar(this.parts, { lead: false, pantograph: true, looseBogies: true });
    for (const c of [this.car1, this.car2]) this.root.add(c.group, c.frontBogie, c.rearBogie);

    this.coupler = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.2, 1.1), this.parts.mats.dark);
    this.root.add(this.coupler);

    this.headSpot = new THREE.SpotLight(0xfff0d0, 0, 140, Math.PI * 0.16, 0.6, 1.1);
    this.headSpot.position.set(0, 1.5, HALF_LEN + 0.15);
    this.headSpot.target.position.set(0, 0.1, HALF_LEN + 40);
    this.car1.group.add(this.headSpot, this.headSpot.target);

    this.car1.group.add(this.cab.group);
    this.setCameraMode('cab');
    this.setHeadlights(true);
  }

  public setConsistMode(mode: '1car' | '2car'): void {
    this.consistMode = mode;
    const coupled = mode === '2car';
    this.car2.group.visible = coupled;
    this.car2.frontBogie.visible = coupled;
    this.car2.rearBogie.visible = coupled;
    this.coupler.visible = coupled;
  }

  public setHeadlights(on: boolean): void {
    this.headlightsOn = on;
    this.headLampMat.color.setHex(on ? 0xfff4d8 : 0x6b6e70).multiplyScalar(on ? 1.6 : 0.6);
    this.headSpot.intensity = on ? 6 + this.night * 210 : 0;
  }

  /** 0 = day, 1 = night: saloon lights and headlamp strength. */
  public setNightLevel(level: number): void {
    this.night = level;
    this.parts.mats.shell.emissiveIntensity = 0.08 + level * 0.85;
    this.parts.mats.door.emissiveIntensity = 0.08 + level * 0.85;
    this.setHeadlights(this.headlightsOn);
  }

  public setDestination(routeRef: string, destZh: string, destEn: string): void {
    this.sign.show(routeRef, destZh, destEn);
  }

  public setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
    if (mode === 'trackside') this.tracksideAnchorDist = -99999;
    this.applyVisibility();
  }

  /** While the menu is open the tram is shown from outside, whatever the driving view was. */
  public setMenuView(on: boolean): void {
    this.menuView = on;
    this.viewCheckTimer = 0;
    this.applyVisibility();
  }

  private applyVisibility(): void {
    const inCab = this.isInCab();
    this.cab.group.visible = inCab;
    for (const o of this.car1.frontFace) o.visible = !inCab;
  }

  public isInCab(): boolean {
    return this.cameraMode === 'cab' && !this.menuView;
  }

  public getCameraMode(): CameraMode {
    return this.cameraMode;
  }

  public cycleCameraMode(allowFreeFly = true): CameraMode {
    const order: CameraMode[] = allowFreeFly ? ['cab', 'chase', 'trackside', 'freefly'] : ['cab', 'chase', 'trackside'];
    const next = order[(order.indexOf(this.cameraMode) + 1) % order.length];
    this.setCameraMode(next);
    return next;
  }

  public dragView(dx: number, dy: number): void {
    if (this.isInCab()) {
      this.lookHeld = true;
      this.lookYaw = Math.max(-1.15, Math.min(1.15, this.lookYaw + dx * 0.003));
      this.lookPitch = Math.max(-0.5, Math.min(0.45, this.lookPitch + dy * 0.003));
    } else if (this.cameraMode === 'chase') {
      this.chaseYaw -= dx * 0.006;
      this.chasePitch = Math.max(0.03, Math.min(1.1, this.chasePitch + dy * 0.005));
    }
  }

  public releaseView(): void {
    this.lookHeld = false;
  }

  public zoomView(delta: number): void {
    if (this.cameraMode === 'chase') this.chaseZoom = Math.max(0.45, Math.min(2.6, this.chaseZoom * (1 + delta * 0.001)));
  }

  private placeCar(car: CarRig, spline: RouteSpline, noseDist: number, doorProgress: number): void {
    placeCarOnTrack(car, spline, noseDist, this._sFront, this._sRear, this._vFront, this._vRear, this._vLook);
    setDoors(car, doorProgress);
  }

  public getFrontPosition(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.car1FrontPos);
  }

  public updateTransform(spline: RouteSpline, noseDist: number, doorProgress: number): void {
    this.placeCar(this.car1, spline, noseDist, doorProgress);
    this.car1.group.updateMatrixWorld(true);
    spline.sampleAt(noseDist, this._sFront);
    this.car1FrontPos.set(this._sFront.x, this._sFront.y, this._sFront.z);

    if (this.consistMode === '2car') {
      this.placeCar(this.car2, spline, noseDist - CAR2_NOSE_OFFSET, doorProgress);
      this.car2.group.updateMatrixWorld(true);
      this._vFront.set(0, 0.62, -HALF_LEN).applyMatrix4(this.car1.group.matrixWorld);
      this._vRear.set(0, 0.62, HALF_LEN).applyMatrix4(this.car2.group.matrixWorld);
      this.coupler.position.addVectors(this._vFront, this._vRear).multiplyScalar(0.5);
      this.coupler.lookAt(this._vFront);
    }
  }

  public updateCab(st: DriveState, raining: boolean, timeSec: number, dt: number): void {
    if (this.isInCab()) this.cab.update(st, { raining, night: this.night }, timeSec, dt);
  }

  public updateCamera(
    camera: THREE.PerspectiveCamera,
    spline: RouteSpline,
    noseDist: number,
    motion: { speedMps: number; accelMps2: number; curvature: number },
    timeSec: number,
    dt: number,
  ): void {
    const car = this.car1.group;
    const fov = this.isInCab() ? fitFov(CAB_FOV, camera.aspect) : OUTSIDE_FOV;
    const shift = this.menuView && camera.aspect > 1.1;
    this.setFrame(camera, fov, shift);

    if (this.menuView) {
      // Three-quarter view of the front, with a slow drift
      const drift = Math.sin(timeSec * 0.11);
      this._vTarget.set(-0.2, 2.05, 3.2).applyMatrix4(car.matrixWorld);
      this.viewCheckTimer -= dt;
      if (this.viewCheckTimer <= 0) {
        this.viewCheckTimer = 1;
        this.menuShot = this.pickMenuShot(car);
      }
      const [mx, my, mz] = MENU_SHOTS[this.menuShot];
      this._vEye.set(mx + drift * 1.2 * Math.sign(-mx), my + drift * 0.25, HALF_LEN + mz - drift * 1.6).applyMatrix4(car.matrixWorld);
      this.keepAboveGround(this._vEye);
      camera.position.copy(this._vEye);
      camera.lookAt(this._vTarget);
      return;
    }
    if (this.cameraMode === 'freefly') return;

    if (this.cameraMode === 'cab') {
      const k = 1 - Math.exp(-5 * dt);
      if (!this.lookHeld) {
        this.lookYaw *= 1 - (1 - Math.exp(-4 * dt));
        this.lookPitch *= 1 - (1 - Math.exp(-4 * dt));
      }
      // The body leans with braking and in bends; a light tremor grows with speed
      this.bodyPitch += (motion.accelMps2 * 0.0065 - this.bodyPitch) * k;
      this.bodyRoll += (Math.min(0.012, motion.speedMps * motion.speedMps * motion.curvature * 0.006) - this.bodyRoll) * k;
      const v = Math.min(1, motion.speedMps / 19);
      const shakeX = (Math.sin(timeSec * 7.3) + Math.sin(timeSec * 11.9) * 0.6) * 0.0028 * v;
      const shakeY = (Math.sin(timeSec * 13.1) + Math.sin(timeSec * 21.7) * 0.5) * 0.0024 * v;

      this._vEye.copy(CAB_EYE);
      this._vEye.x += shakeX + this.lookYaw * 0.05;
      this._vEye.y += shakeY;
      camera.position.copy(this._vEye.applyMatrix4(car.matrixWorld));
      // Cameras look along -Z, the car along +Z
      this._eLook.set(CAB_PITCH + this.bodyPitch + this.lookPitch, Math.PI + this.lookYaw, this.bodyRoll);
      camera.quaternion.copy(car.getWorldQuaternion(this._qCar)).multiply(this._qLook.setFromEuler(this._eLook));
    } else if (this.cameraMode === 'chase') {
      const coupled = this.consistMode === '2car';
      const back = (coupled ? 34 : 22) * this.chaseZoom;
      const centre = coupled ? -HALF_LEN : 0;
      const flat = Math.cos(this.chasePitch) * back;
      this._vEye
        .set(Math.sin(this.chaseYaw) * -flat, 2.4 + Math.sin(this.chasePitch) * back, centre - Math.cos(this.chaseYaw) * flat)
        .applyMatrix4(car.matrixWorld);
      this._vTarget.set(0, 1.9, centre).applyMatrix4(car.matrixWorld);
      this.keepAboveGround(this._vEye);
      // Come closer when a wall or a station roof is in the way
      this.viewCheckTimer -= dt;
      if (this.viewCheckTimer <= 0) {
        this.viewCheckTimer = 0.12;
        const wanted = this._vEye.distanceTo(this._vTarget);
        const open = this.surroundings.openDistance(this._vTarget, this._vEye);
        this.chaseReachGoal = open < wanted ? Math.max(0.16, (open - 0.8) / wanted) : 1;
      }
      const rate = this.chaseReachGoal < this.chaseReach ? 9 : 1.6;
      this.chaseReach += (this.chaseReachGoal - this.chaseReach) * (1 - Math.exp(-rate * dt));
      this._vEye.lerpVectors(this._vTarget, this._vEye, this.chaseReach);
      camera.position.copy(this._vEye);
      camera.lookAt(this._vTarget);
    } else {
      const passed = this.tracksideAnchorDist < noseDist - 70 || this.tracksideAnchorDist > noseDist + 150;
      if (passed) this.placeTracksideCamera(spline, noseDist + 55);
      camera.position.copy(this.tracksideCamPos);
      this._vTarget.set(0, 2.0, 0).applyMatrix4(car.matrixWorld);
      camera.lookAt(this._vTarget);
    }
  }

  /** First menu shot with nothing between the camera and the length of the tram. */
  private pickMenuShot(car: THREE.Object3D): number {
    for (let i = 0; i < MENU_SHOTS.length; i++) {
      const [x, y, z] = MENU_SHOTS[i];
      this._vEye.set(x, y, HALF_LEN + z).applyMatrix4(car.matrixWorld);
      let clear = true;
      for (const tz of [HALF_LEN - 0.5, 2, -6]) {
        this._vLook.set(Math.sign(x) * (HALF_W + 0.1), 2, tz).applyMatrix4(car.matrixWorld);
        if (this.surroundings.openDistance(this._vLook, this._vEye) < this._vLook.distanceTo(this._vEye) - 0.05) clear = false;
      }
      if (clear) return i;
    }
    return 0;
  }

  /** Stands beside the line, clear of every track. */
  private placeTracksideCamera(spline: RouteSpline, dist: number): void {
    this.tracksideAnchorDist = dist;
    spline.sampleAt(dist, this._sCam);
    for (const off of [7, 10, 13, -6.5, -9, 4.6]) {
      const x = this._sCam.x - this._sCam.tz * off;
      const z = this._sCam.z + this._sCam.tx * off;
      this.tracksideCamPos.set(x, this._sCam.y + 1.9, z);
      if (this.surroundings.trackClearance(x, z) > 2.6) break;
    }
    this.keepAboveGround(this.tracksideCamPos);
  }

  private keepAboveGround(p: THREE.Vector3): void {
    p.y = Math.max(p.y, this.surroundings.groundAt(p.x, p.z) + 1.3);
  }

  private setFrame(camera: THREE.PerspectiveCamera, fov: number, shifted: boolean): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    // The menu list covers the left side, so the tram is centred in the space to its right
    const offset = shifted ? -Math.round(w * 0.17) : 0;
    const now = camera.view?.enabled ? camera.view.offsetX : 0;
    if (Math.abs(camera.fov - fov) < 0.01 && now === offset && (!shifted || camera.view?.fullWidth === w)) return;
    camera.fov = fov;
    if (shifted) camera.setViewOffset(w, h, offset, 0, w, h);
    else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  public dispose(): void {
    this.cab.dispose();
    disposeCarParts(this.parts);
    disposeCarBodyGeometry(this.geometry);
    for (const t of Object.values(this.sheets) as THREE.Texture[]) t.dispose();
    this.sign.texture.dispose();
    this.coupler.geometry.dispose();
  }
}

/** Narrow windows get a taller field of view so the main instruments still fit across. */
function fitFov(base: number, aspect: number): number {
  const minHalfWidth = Math.tan(THREE.MathUtils.degToRad(35.5));
  const half = Math.max(Math.tan(THREE.MathUtils.degToRad(base / 2)), minHalfWidth / aspect);
  return Math.min(84, THREE.MathUtils.radToDeg(Math.atan(half)) * 2);
}

export function setDoors(car: CarRig, progress: number): void {
  // Plug doors move out a little, then slide along the body
  const out = Math.min(1, progress * 5) * 0.045;
  const slide = Math.max(0, (progress - 0.12) / 0.88) * 0.66;
  for (const d of car.doors) {
    d.front.position.set(HALF_W + 0.008 + out, DOOR_MID_Y, d.z + DOOR_LEAF_OFFSET + slide);
    d.rear.position.set(HALF_W + 0.008 + out, DOOR_MID_Y, d.z - DOOR_LEAF_OFFSET - slide);
  }
}

export function placeCarOnTrack(
  car: CarRig,
  spline: RouteSpline,
  noseDist: number,
  sFront: ReturnType<typeof createEmptySplineSample>,
  sRear: ReturnType<typeof createEmptySplineSample>,
  vFront: THREE.Vector3,
  vRear: THREE.Vector3,
  vLook: THREE.Vector3,
): void {
  spline.sampleAt(noseDist - BOGIE_FRONT_OFF, sFront);
  spline.sampleAt(noseDist - BOGIE_REAR_OFF, sRear);
  vFront.set(sFront.x, sFront.y, sFront.z);
  vRear.set(sRear.x, sRear.y, sRear.z);

  car.group.position.addVectors(vFront, vRear).multiplyScalar(0.5);
  vLook.subVectors(vFront, vRear).add(car.group.position);
  car.group.lookAt(vLook);

  if (car.frontBogie.parent === car.group) return;
  car.frontBogie.position.copy(vFront);
  car.frontBogie.lookAt(vLook.set(sFront.x + sFront.tx, sFront.y + sFront.ty, sFront.z + sFront.tz));
  car.rearBogie.position.copy(vRear);
  car.rearBogie.lookAt(vLook.set(sRear.x + sRear.tx, sRear.y + sRear.ty, sRear.z + sRear.tz));
}
