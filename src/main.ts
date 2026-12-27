import './style.css';
import * as THREE from 'three';
import { LRVAudioEngine } from './audio/LRVAudioEngine';
import { RailElevationModel } from './rail/RailElevationModel';
import { SignalAndAISystem } from './rail/SignalAndAISystem';
import { StationFactory } from './rail/StationFactory';
import { SharedRailTextures } from './rail/StationSignTextures';
import { TrackNetworkBuilder } from './rail/TrackNetworkBuilder';
import { LRVModel, type CameraMode } from './train/LRVModel';
import { createEmptySplineSample } from './train/RouteSpline';
import type { CabControl } from './train/CabInterior';
import { drawLedSign } from './train/CarBody';
import { LRVPhysics, NOTCH_EB_INDEX, NOTCH_LABELS, NOTCH_NEUTRAL_INDEX } from './train/LRVPhysics';
import { DrivingHUD } from './ui/DrivingHUD';
import type { DriveState } from './ui/instruments';
import { StartMenu, type TripConfig } from './ui/StartMenu';
import { isTouchMobileDevice, resolveDataUrl } from './utils/assetUrl';
import { ChunkManager } from './world/ChunkManager';
import { EnvironmentSystem, type TimeOfDay, type WeatherMode } from './world/EnvironmentSystem';
import { FreeFlyCamera } from './world/FreeFlyCamera';
import { PhotoGround, type GroundIndex } from './world/PhotoGround';
import { RealCity, type CityIndex } from './world/RealCity';
import { TerrainSystem } from './world/TerrainSystem';
import type {
  ChunksIndex,
  LrtData,
  MajorRoadsGlobalData,
  TerrainMeta,
  WaterGlobalData,
} from './world/types';

declare global {
  interface Window {
    __HK_LRT_DEBUG__?: {
      startTrip: (cfg: Partial<TripConfig>) => boolean;
      getDrivingState: () => {
        routeRef: string;
        dirIndex: number;
        consistMode: '1car' | '2car';
        timeOfDay: TimeOfDay;
        weather: WeatherMode;
        cameraMode: CameraMode;
        speedKmh: number;
        speedLimitKmh: number;
        notchLabel: string;
        noseDist: number;
        doorState: string;
        doorProgress: number;
        boardingTimer: number;
        canOpenDoors: boolean;
        interlockBlocked: boolean;
        overspeed: boolean;
        score: number;
        stopsServed: number;
        stopsMissed: number;
        signalViolations: number;
        nextStopZh: string;
        nextStopDistM: number;
        upcomingSignal: ReturnType<SignalAndAISystem['getUpcomingSignal']>;
        leadGap: number | null;
      };
      setNotch: (idx: number) => void;
      toggleDoors: () => boolean;
      ringBell: () => void;
      setCameraMode: (mode: CameraMode) => void;
      testWarpToDist: (dist: number) => void;
      forceNextSignalStop: () => number | null;
      getStats: () => {
        fps: number;
        drawCalls: number;
        triangles: number;
        geometries: number;
        textures: number;
        loadedChunks: number;
        loadingChunks: number;
        railSectors: number;
        loadedStations: number;
        aiTrains: number;
        realBuildings: number;
        realPending: number;
      };
      waitForChunks: () => Promise<void>;
    };
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return (await res.json()) as T;
}

async function fetchBinary(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return await res.arrayBuffer();
}

const NIGHT_LEVEL: Record<TimeOfDay, number> = { day: 0, dusk: 0.45, night: 1 };
const START_CLOCK_MIN: Record<TimeOfDay, number> = { day: 10 * 60 + 24, dusk: 18 * 60 + 12, night: 21 * 60 + 35 };
/** Pixels of upward drag that move the controller by one notch. */
const LEVER_PX_PER_NOTCH = 22;

function clockText(time: TimeOfDay, elapsedSec: number): string {
  const total = START_CLOCK_MIN[time] * 60 + Math.floor(elapsedSec);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(total / 3600) % 24)}:${two(Math.floor(total / 60) % 60)}`;
}

/** Destination sign and progress line shown while the world is built. */
function createLoadingScreen(app: HTMLElement): { step: (text: string, done: number) => void; finish: () => void } {
  const root = document.createElement('div');
  root.className = 'loading';
  const sign = document.createElement('canvas');
  sign.width = 1120;
  sign.height = 220;
  drawLedSign(sign.getContext('2d')!, sign.width, sign.height, 'LRT', '香港輕鐵', 'Light Rail', 5);
  const rail = document.createElement('div');
  rail.className = 'loading-rail';
  rail.appendChild(document.createElement('i'));
  const text = document.createElement('p');
  text.setAttribute('role', 'status');
  root.append(sign, rail, text);
  app.appendChild(root);
  return {
    step: (t, done) => {
      text.textContent = t;
      rail.style.setProperty('--done', String(done));
    },
    finish: () => {
      root.classList.add('done');
      setTimeout(() => root.remove(), 700);
    },
  };
}

async function bootstrap(): Promise<void> {
  const app = document.getElementById('app');
  if (!app) throw new Error('Missing #app element');

  const isMobile = isTouchMobileDevice();
  const maxPixelRatio = isMobile ? 1.5 : 2;
  const chunkRadii = isMobile
    ? { loadRadius: 1200, unloadRadius: 1450, teleportUnloadRadius: 1250 }
    : undefined;
  const trackRadii = isMobile
    ? { loadRadius: 1350, unloadRadius: 1600, teleportUnloadRadius: 1400 }
    : undefined;

  const loading = createLoadingScreen(app);
  loading.step('載入新界西北地形同路線資料', 0.08);

  const renderer = new THREE.WebGLRenderer({
    antialias: !isMobile,
    powerPreference: 'high-performance',
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  app.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const fog = new THREE.FogExp2(0xc4def0, 0.00016);
  scene.fog = fog;

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.25, 22000);

  const hemiLight = new THREE.HemisphereLight(0xffffff, 0x808080, 0.5);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xffffff, 3);
  sunLight.castShadow = true;
  const shadowHalf = isMobile ? 130 : 230;
  sunLight.shadow.mapSize.setScalar(isMobile ? 1536 : 4096);
  sunLight.shadow.camera.near = 50;
  sunLight.shadow.camera.far = 1800;
  sunLight.shadow.camera.left = -shadowHalf;
  sunLight.shadow.camera.right = shadowHalf;
  sunLight.shadow.camera.top = shadowHalf;
  sunLight.shadow.camera.bottom = -shadowHalf;
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.12;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const [terrainMeta, heightBuffer, lrtData, waterGlobal, majorRoadsGlobal, chunksIndex, groundIndex, treeBits, cityIndex] =
    await Promise.all([
      fetchJson<TerrainMeta>(resolveDataUrl('data/terrain_meta.json')),
      fetchBinary(resolveDataUrl('data/terrain_heightmap.bin')),
      fetchJson<LrtData>(resolveDataUrl('data/lrt_all_routes.json')),
      fetchJson<WaterGlobalData>(resolveDataUrl('data/water_global.json')),
      fetchJson<MajorRoadsGlobalData>(resolveDataUrl('data/major_roads_global.json')),
      fetchJson<ChunksIndex>(resolveDataUrl('data/chunks/chunks_index.json')),
      fetchJson<GroundIndex>(resolveDataUrl('data/ground/index.json')),
      fetchBinary(resolveDataUrl('data/ground/trees.bin')),
      fetchJson<CityIndex>(resolveDataUrl('data/city/index.json')),
    ]);

  loading.step('鋪設路軌、車站同架空電纜', 0.4);
  await new Promise((r) => requestAnimationFrame(() => r(undefined)));

  const terrain = new TerrainSystem(terrainMeta, heightBuffer, lrtData, waterGlobal, majorRoadsGlobal);
  scene.add(terrain.group);
  terrain.attachPhotoGround(
    new PhotoGround(
      groundIndex,
      new Uint8Array(treeBits),
      { x: terrainMeta.minX, z: terrainMeta.minZ },
      (x, z) => terrain.getGroundHeight(x, z),
      isMobile ? { load: 760, unload: 950 } : { load: 1050, unload: 1300 },
      isMobile ? 1024 : 2048,
    ),
  );

  const railTextures = new SharedRailTextures();
  const railElevation = new RailElevationModel(terrain, lrtData, waterGlobal);
  const trackNetwork = new TrackNetworkBuilder(terrain, railElevation, lrtData, railTextures, trackRadii);
  const stationFactory = new StationFactory(terrain, railElevation, lrtData, railTextures, chunkRadii);
  const chunkManager = new ChunkManager(
    terrain,
    railElevation,
    chunksIndex,
    stationFactory.getClearanceZones(),
    chunkRadii,
    isMobile ? 260 : 760,
    new Set(cityIndex.replaced),
  );
  const realCity = new RealCity(
    cityIndex,
    (x, z) => terrain.getGroundHeight(x, z),
    railElevation,
    stationFactory.getClearanceZones(),
    isMobile
      ? { sharp: 60, load: 420, unload: 560, sharpWidth: 1024, farWidth: 512 }
      : { sharp: 170, load: 900, unload: 1080, sharpWidth: 2048, farWidth: 1024 },
  );
  scene.add(realCity.group);
  scene.add(chunkManager.group);
  scene.add(trackNetwork.group);
  scene.add(stationFactory.group);

  const envSystem = new EnvironmentSystem(renderer, scene, fog, sunLight, hemiLight, chunkManager, trackNetwork);
  const viewRay = new THREE.Raycaster();
  const viewDir = new THREE.Vector3();
  const openDistance = (from: THREE.Vector3, to: THREE.Vector3): number => {
    viewDir.subVectors(to, from);
    viewRay.far = viewDir.length();
    viewRay.set(from, viewDir.normalize());
    let nearest = Infinity;
    for (const world of [chunkManager.group, realCity.group, stationFactory.group]) {
      world.traverse((o) => {
        // Trees and lamps are instanced; the camera may pass through those
        if (!(o instanceof THREE.Mesh) || o instanceof THREE.InstancedMesh) return;
        const hit = viewRay.intersectObject(o, false)[0];
        if (hit && hit.distance < nearest) nearest = hit.distance;
      });
    }
    return nearest;
  };

  const lrvModel = new LRVModel({
    groundAt: (x, z) => terrain.getGroundHeight(x, z),
    trackClearance: (x, z) => railElevation.getTrackClearance(x, z),
    openDistance,
  });
  scene.add(lrvModel.root);

  const signalAI = new SignalAndAISystem(
    lrtData,
    railElevation,
    trackNetwork,
    lrvModel.geometry,
    lrvModel.sheets,
  );
  scene.add(signalAI.aiGroup);

  // Lamps under the canopy of the stop nearest to the tram
  const platformLamps = [-14, 6].map((along) => {
    const lamp = new THREE.PointLight(0xfff0d6, 0, 30, 1.5);
    scene.add(lamp);
    return { lamp, along };
  });
  const lampSample = createEmptySplineSample();
  const placePlatformLamps = () => {
    const spline = physics.spline;
    let stop = spline.stops[0];
    for (const st of spline.stops) {
      if (Math.abs(st.dist - physics.noseDist) < Math.abs(stop.dist - physics.noseDist)) stop = st;
    }
    for (const { lamp, along } of platformLamps) {
      spline.sampleAt(stop.dist + along, lampSample);
      lamp.position.set(lampSample.x + lampSample.tz * 2.4, lampSample.y + 3.3, lampSample.z - lampSample.tx * 2.4);
    }
  };

  const audio = new LRVAudioEngine();
  const flyCam = new FreeFlyCamera(camera, renderer.domElement, terrain);

  const routeColorMap = new Map<string, string>();
  for (const r of lrtData.routes) routeColorMap.set(r.ref, r.color);

  let activeConfig: TripConfig = {
    routeRef: '507',
    dirIndex: 0,
    startStopIndex: 0,
    consistMode: '2car',
    timeOfDay: 'day',
    weather: 'clear',
    showDebug: false,
    allowFreeFly: true,
  };
  let isDriving = false;
  let wiperOn = false;
  let collided = false;

  // Declared ahead of physics callbacks
  let hud: DrivingHUD;
  let startMenu: StartMenu;

  const physics = new LRVPhysics({
    onStopScored: (ev) => hud.showStopScore(ev),
    onDoorClosingChime: () => audio.playDoorChime(),
    onAnnounceNextStop: (stop) => audio.announceNextStation(stop, (zh, en) => hud.showAnnouncement(zh, en)),
    onTripFinished: (summary) => {
      audio.silenceRunning();
      startMenu.setResumable(false);
      hud.showSummary(summary);
    },
  });

  // Scratch objects, reused every frame
  const _frontPos = new THREE.Vector3();
  const _dirSample = createEmptySplineSample();
  const _camDir = new THREE.Vector3();

  const streamAround = (x: number, z: number, aggressive: boolean) => {
    chunkManager.update(x, z, aggressive);
    realCity.update(x, z);
    trackNetwork.update(x, z, aggressive);
    stationFactory.update(x, z, aggressive);
  };

  const applyScene = (time: TimeOfDay, weather: WeatherMode) => {
    const night = NIGHT_LEVEL[time];
    envSystem.apply(time, weather);
    lrvModel.setNightLevel(night);
    for (const { lamp } of platformLamps) lamp.intensity = night * 55;
    signalAI.setNightLevel(night);
    realCity.setNightMode(night);
    terrain.photoGround?.setWet(weather === 'rain');
    lrvModel.setHeadlights(true);
    wiperOn = weather === 'rain';
  };

  const applyTripConfig = (cfg: TripConfig) => {
    const spline = signalAI.getSpline(cfg.routeRef, cfg.dirIndex);
    if (!spline) return false;
    activeConfig = { ...cfg };

    audio.cancelSpeech();
    hud.hideSummary();
    hud.clearMessages();
    collided = false;

    trackNetwork.setSelectedRoute(cfg.routeRef, cfg.dirIndex);
    applyScene(cfg.timeOfDay, cfg.weather);

    physics.reset(spline, cfg.startStopIndex, cfg.consistMode);
    lrvModel.setConsistMode(cfg.consistMode);
    lrvModel.setDestination(cfg.routeRef, spline.toZh, spline.toEn);
    lrvModel.cab.setDuty(
      cfg.routeRef,
      spline.fromZh,
      spline.toZh,
      spline.stops.map((st) => st.nameZh),
      cfg.consistMode === '2car' ? '雙卡' : '單卡',
    );
    lrvModel.cab.settle();
    setCamera('cab');

    signalAI.configureForRoute(spline, physics.noseDist);
    lrvModel.updateTransform(spline, physics.noseDist, 0);
    lrvModel.getFrontPosition(_frontPos);
    terrain.update(_frontPos.x, _frontPos.z, 0);
    streamAround(_frontPos.x, _frontPos.z, true);
    return true;
  };

  const syncFreeFly = () => {
    flyCam.controls.enabled = isDriving && lrvModel.getCameraMode() === 'freefly';
  };

  const setCamera = (mode: CameraMode) => {
    lrvModel.setCameraMode(mode);
    trackNetwork.setRouteHighlightVisible(mode === 'freefly');
    hud.setInCab(mode === 'cab', mode);
    if (mode === 'freefly') {
      lrvModel.getFrontPosition(_frontPos);
      // Start from the first side with a clear view of the tram
      const target = new THREE.Vector3(_frontPos.x, _frontPos.y + 4, _frontPos.z);
      const start = new THREE.Vector3();
      search: for (const [flat, up] of [[42, 18], [28, 14], [16, 9]]) {
        for (let k = 0; k < 8; k++) {
          const a = 2.29 + (k * Math.PI) / 4;
          start.set(target.x + Math.cos(a) * flat, target.y + up, target.z + Math.sin(a) * flat);
          if (openDistance(target, start) === Infinity) break search;
        }
      }
      flyCam.setPose([start.x, start.y, start.z], [target.x, target.y, target.z]);
    }
    syncFreeFly();
  };

  const cycleCamera = () => {
    setCamera(lrvModel.cycleCameraMode(activeConfig.allowFreeFly));
    if (lrvModel.getCameraMode() === 'freefly') hud.showNote('W A S D 移動，拖動轉向，C 返回駕駛室', 'ok', 4);
  };

  const enterDriving = () => {
    clearTimeout(previewTimer);
    startMenu.hide();
    startMenu.setResumable(true);
    lrvModel.setMenuView(false);
    isDriving = true;
    syncFreeFly();
    hud.show();
  };

  const openMenu = () => {
    isDriving = false;
    syncFreeFly();
    audio.cancelSpeech();
    audio.silenceRunning();
    lrvModel.setMenuView(true);
    renderer.domElement.style.cursor = '';
    hud.hide();
    startMenu.setConfig(activeConfig);
    startMenu.setResumable(!physics.tripFinished);
    startMenu.show();
  };

  const resumeTrip = () => {
    if (physics.tripFinished) return;
    enterDriving();
  };

  const startTrip = (cfg: TripConfig) => {
    audio.unlock();
    if (!applyTripConfig(cfg)) return false;
    enterDriving();
    return true;
  };

  const restartTrip = () => {
    startTrip(activeConfig);
    hud.showNote(`返回${physics.spline.stops[activeConfig.startStopIndex].nameZh}，重新開出`);
  };

  const setNotch = (idx: number) => {
    audio.unlock();
    if (!physics.setNotch(idx) && physics.isEmergencyLatched()) {
      hud.showNote('緊急制動中，停定先可以放開', 'bad', 2);
    }
  };

  const useDoors = () => {
    audio.unlock();
    if (physics.toggleDoors()) return;
    if (physics.doorState === 'closed') hud.showNote('要停定喺停車位 6 米之內，先可以開門', 'warn');
    else if (physics.doorState === 'open') hud.showNote('乘客仲上落緊，等陣先關門', 'warn', 2);
  };

  const replayAnnouncement = () => {
    const next = physics.getNextStop();
    if (next) audio.announceNextStation(next, (zh, en) => hud.showAnnouncement(zh, en));
  };

  const useControl = (id: CabControl) => {
    lrvModel.cab.press(id);
    switch (id) {
      case 'doorOpen':
        if (physics.doorState === 'closed') useDoors();
        break;
      case 'doorClose':
        if (physics.doorState === 'open') useDoors();
        break;
      case 'bell':
        audio.unlock();
        audio.playBell();
        break;
      case 'headlight':
        lrvModel.setHeadlights(!lrvModel.headlightsOn);
        break;
      case 'announce':
        audio.unlock();
        replayAnnouncement();
        break;
      case 'wiper':
        wiperOn = !wiperOn;
        break;
      case 'emergency':
        setNotch(NOTCH_EB_INDEX);
        break;
      case 'controller':
        break;
    }
  };

  const toggleMute = () => {
    audio.unlock();
    audio.setMuted(!audio.isMuted());
  };

  hud = new DrivingHUD(app, isMobile, {
    onSetNotch: setNotch,
    onBell: () => useControl('bell'),
    onToggleDoors: useDoors,
    onCycleCamera: cycleCamera,
    onToggleMute: toggleMute,
    onOpenMenu: openMenu,
    onRestart: restartTrip,
  });

  // The menu shows the tram live. Changes are only applied to a tram that is not in the middle of a trip.
  let previewTimer = 0;
  let tripUnderWay = false;
  startMenu = new StartMenu(app, lrtData.routes, activeConfig, audio.getVolume(), {
    onStart: (cfg) => {
      tripUnderWay = startTrip(cfg);
      if (tripUnderWay) hud.showNote(isMobile ? '左邊手柄推前開車' : 'W 或者將手柄拉前開車，H 睇全部操作', 'ok', 5);
    },
    onResume: resumeTrip,
    onVolume: (v) => audio.setVolume(v),
    onPreview: (cfg, scope) => {
      if (scope === 'scene') {
        activeConfig = { ...activeConfig, timeOfDay: cfg.timeOfDay, weather: cfg.weather, showDebug: cfg.showDebug };
        applyScene(cfg.timeOfDay, cfg.weather);
        return;
      }
      if (tripUnderWay && !physics.tripFinished) return;
      clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => {
        applyTripConfig(cfg);
        lrvModel.setMenuView(true);
      }, 150);
    },
  });

  // Build the first scene behind the loading screen, then show it under the menu
  applyTripConfig(activeConfig);
  lrvModel.setMenuView(true);
  loading.step('起樓、種樹、著燈', 0.7);
  await chunkManager.waitForIdle();
  loading.step('可以開出', 1);
  loading.finish();

  // Pointer: work the controls on the desk, or look around
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let dragId = -1;
  let dragX = 0;
  let dragY = 0;
  let leverGrab: { y: number; notch: number } | null = null;

  const controlUnder = (e: PointerEvent): CabControl | null => {
    if (!isDriving || !lrvModel.isInCab()) return null;
    pointerNdc.set((e.clientX / window.innerWidth) * 2 - 1, 1 - (e.clientY / window.innerHeight) * 2);
    raycaster.setFromCamera(pointerNdc, camera);
    const hit = raycaster.intersectObjects(lrvModel.cab.pickTargets, false)[0];
    return (hit?.object.userData.control as CabControl | undefined) ?? null;
  };

  const canvas = renderer.domElement;
  canvas.addEventListener('pointerdown', (e) => {
    if (!isDriving || dragId >= 0 || e.button !== 0) return;
    const control = controlUnder(e);
    if (control && control !== 'controller') {
      useControl(control);
      return;
    }
    dragId = e.pointerId;
    dragX = e.clientX;
    dragY = e.clientY;
    leverGrab = control === 'controller' ? { y: e.clientY, notch: physics.notchIndex } : null;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId === dragId) {
      if (leverGrab) {
        const target = leverGrab.notch + Math.round((leverGrab.y - e.clientY) / LEVER_PX_PER_NOTCH);
        const idx = Math.max(0, Math.min(NOTCH_LABELS.length - 1, target));
        if (idx !== physics.notchIndex) setNotch(idx);
      } else {
        lrvModel.dragView(e.clientX - dragX, e.clientY - dragY);
        dragX = e.clientX;
        dragY = e.clientY;
      }
      return;
    }
    if (e.pointerType === 'mouse') {
      const control = controlUnder(e);
      canvas.style.cursor = control === 'controller' ? 'ns-resize' : control ? 'pointer' : '';
    }
  });
  const endDrag = (e: PointerEvent) => {
    if (e.pointerId !== dragId) return;
    dragId = -1;
    leverGrab = null;
    lrvModel.releaseView();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('wheel', (e) => {
    if (isDriving) lrvModel.zoomView(e.deltaY);
  }, { passive: true });

  // One keyboard handler. Keys that the free camera uses never reach the tram.
  const FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Escape') {
      if (e.repeat) return;
      if (isDriving) openMenu();
      else if (tripUnderWay) resumeTrip();
      return;
    }
    if (!isDriving) return;
    if (lrvModel.getCameraMode() === 'freefly' && FLY_KEYS.has(e.code)) {
      e.preventDefault();
      return;
    }
    // One press is one step, however long the key is held
    const act = keyActions[e.code];
    if (!act) return;
    e.preventDefault();
    if (e.repeat) return;
    audio.unlock();
    act();
  };
  const keyActions: Record<string, () => void> = {
    KeyW: () => setNotch(physics.notchIndex + 1),
    ArrowUp: () => setNotch(physics.notchIndex + 1),
    KeyS: () => setNotch(physics.notchIndex - 1),
    ArrowDown: () => setNotch(physics.notchIndex - 1),
    KeyX: () => setNotch(NOTCH_NEUTRAL_INDEX),
    KeyE: () => useControl('emergency'),
    Space: () => useControl('bell'),
    KeyO: useDoors,
    KeyC: cycleCamera,
    KeyL: () => useControl('headlight'),
    KeyP: () => useControl('wiper'),
    KeyB: () => useControl('announce'),
    KeyM: toggleMute,
    KeyH: () => hud.toggleHelp(),
    KeyR: restartTrip,
  };
  window.addEventListener('keydown', onKeyDown);

  // No motor hum from a tab in the background
  const onVisibility = () => {
    if (document.hidden) audio.silenceRunning();
  };
  document.addEventListener('visibilitychange', onVisibility);

  const driveState: DriveState = {
    routeRef: '', routeColor: '', destZh: '', destEn: '', clock: '', speedKmh: 0, speedLimitKmh: 0, overspeed: false,
    notchIndex: NOTCH_NEUTRAL_INDEX, emergencyLatched: false, effortMps2: 0, doorState: 'closed', boardingTimer: 0,
    canOpenDoors: false, interlockBlocked: false, stopErrorMeters: null, nextStopZh: '', nextStopEn: '', nextStopDistM: 0,
    isInterchange: false, isTerminus: false, signal: null, limitsAhead: [], leadGap: null, headlightsOn: true, wiperOn: false,
  };
  let limitsTimer = 0;
  const readDriveState = (dt: number): DriveState => {
    const st = driveState;
    const spline = physics.spline;
    const align = physics.getActiveStopAlignment();
    const next = physics.getNextStop();
    const signal = signalAI.getUpcomingSignal(physics.noseDist);
    st.routeRef = activeConfig.routeRef;
    st.routeColor = routeColorMap.get(activeConfig.routeRef) ?? '#888';
    st.destZh = spline.toZh;
    st.destEn = spline.toEn;
    st.clock = clockText(activeConfig.timeOfDay, physics.elapsedSec);
    st.speedKmh = physics.getSpeedKmh();
    st.speedLimitKmh = physics.speedLimitKmh;
    st.overspeed = physics.overspeed;
    st.notchIndex = physics.notchIndex;
    st.emergencyLatched = physics.isEmergencyLatched();
    st.effortMps2 = physics.effortMps2;
    st.doorState = physics.doorState;
    st.boardingTimer = physics.boardingTimer;
    st.canOpenDoors = align?.canOpen ?? false;
    st.interlockBlocked = physics.interlockBlocked;
    st.stopErrorMeters = align ? align.errorMeters : null;
    // With the doors open the display names the stop the tram is standing at
    const named = physics.doorState !== 'closed' && align ? align.stop : next;
    st.nextStopZh = named?.nameZh ?? spline.toZh;
    st.nextStopEn = named?.nameEn ?? spline.toEn;
    st.nextStopDistM = physics.getDistToNextStop();
    st.isInterchange = named?.isTuenMaInterchange ?? false;
    st.isTerminus = physics.nextStopIndex >= spline.stops.length - 1;
    st.signal = signal && { distAhead: signal.distAhead, phase: signal.phase, lit: signal.aspectShown !== 'off' };
    st.leadGap = signalAI.getLeadGap();
    st.headlightsOn = lrvModel.headlightsOn;
    st.wiperOn = wiperOn;
    limitsTimer -= dt;
    if (limitsTimer <= 0) {
      limitsTimer = 0.2;
      st.limitsAhead = spline.getLimitZones(physics.noseDist, 400);
    }
    return st;
  };

  /** The tram ahead is solid: running into it stops the trip dead, and you wait until it moves off. */
  const checkTramAhead = () => {
    const gap = signalAI.getLeadGap();
    if (gap === null || gap > 3) collided = false;
    if (gap === null || gap > 1 || physics.speedMps < 0.05) return;
    if (collided) {
      physics.speedMps = 0;
      physics.effortMps2 = 0;
      return;
    }
    collided = true;
    physics.recordCollision();
    audio.playWarningBeep();
    hud.showNote('撞到前車，扣 200 分。等前車開走先再郁', 'bad', 4);
  };

  let fpsSmoothed = 60;
  let lastTime = performance.now();
  let streamTimer = 0;
  let rafId = 0;

  // Test/automation debug handle
  window.__HK_LRT_DEBUG__ = {
    startTrip: (partial) => {
      const merged: TripConfig = { ...activeConfig, ...partial };
      tripUnderWay = startTrip(merged);
      return tripUnderWay;
    },
    getDrivingState: () => {
      const align = physics.getActiveStopAlignment();
      const nxt = physics.getNextStop();
      return {
        routeRef: activeConfig.routeRef,
        dirIndex: activeConfig.dirIndex,
        consistMode: physics.consistMode,
        timeOfDay: envSystem.getTimeOfDay(),
        weather: envSystem.getWeather(),
        cameraMode: lrvModel.getCameraMode(),
        speedKmh: Number(physics.getSpeedKmh().toFixed(2)),
        speedLimitKmh: physics.speedLimitKmh,
        notchLabel: physics.getNotchLabel(),
        noseDist: Number(physics.noseDist.toFixed(2)),
        doorState: physics.doorState,
        doorProgress: Number(physics.doorProgress.toFixed(2)),
        boardingTimer: Number(physics.boardingTimer.toFixed(2)),
        canOpenDoors: align?.canOpen ?? false,
        interlockBlocked: physics.interlockBlocked,
        overspeed: physics.overspeed,
        score: physics.score,
        stopsServed: physics.stopsServed,
        stopsMissed: physics.stopsMissed,
        signalViolations: physics.signalViolations,
        nextStopZh: nxt?.nameZh ?? '',
        nextStopDistM: Number(physics.getDistToNextStop().toFixed(2)),
        upcomingSignal: signalAI.getUpcomingSignal(physics.noseDist),
        leadGap: signalAI.getLeadGap(),
      };
    },
    setNotch,
    toggleDoors: () => physics.toggleDoors(),
    ringBell: () => audio.playBell(),
    setCameraMode: setCamera,
    testWarpToDist: (dist) => {
      physics.warpToDist(dist);
      signalAI.syncPlayerDist(dist);
      lrvModel.updateTransform(physics.spline, physics.noseDist, 0);
      lrvModel.getFrontPosition(_frontPos);
      streamAround(_frontPos.x, _frontPos.z, true);
    },
    forceNextSignalStop: () => signalAI.forceNextSignalStop(physics.noseDist),
    getStats: () => {
      const cStats = chunkManager.getStats();
      const rStats = trackNetwork.getStats();
      return {
        fps: Math.round(fpsSmoothed),
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        loadedChunks: cStats.loadedChunks,
        loadingChunks: cStats.loadingChunks,
        railSectors: rStats.loadedSectors,
        loadedStations: stationFactory.getLoadedCount(),
        aiTrains: signalAI.getActiveAICount(),
        realBuildings: realCity.stats.buildings,
        realPending: realCity.stats.pending + (terrain.photoGround?.pending ?? 0),
      };
    },
    waitForChunks: () => chunkManager.waitForIdle(),
  };

  // Slower machines get fewer pixels instead of a jerky picture
  let resolutionScale = 1;
  let slowFor = 0;
  const watchFrameRate = (frameSec: number) => {
    if (frameSec > 0.2) return; // the page was in the background
    slowFor = fpsSmoothed < 42 ? slowFor + frameSec : 0;
    if (slowFor < 2.5 || resolutionScale <= 0.5) return;
    slowFor = 0;
    resolutionScale -= 0.125;
    onResize();
  };

  const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio) * resolutionScale);
    renderer.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener('resize', onResize);

  const animate = (now: number) => {
    rafId = requestAnimationFrame(animate);
    const rawDt = Math.max(0.0001, (now - lastTime) * 0.001);
    lastTime = now;
    fpsSmoothed = fpsSmoothed * 0.9 + Math.min(240, 1 / rawDt) * 0.1;
    watchFrameRate(rawDt);
    const dt = Math.min(0.08, rawDt);
    const realDt = Math.min(0.25, rawDt);
    const timeSec = now * 0.001;

    if (isDriving) {
      let rem = realDt;
      while (rem > 0) {
        const stepDt = Math.min(0.05, rem);
        physics.step(stepDt);
        rem -= stepDt;
      }
    }

    physics.spline.sampleAt(physics.noseDist, _dirSample);
    lrvModel.updateTransform(physics.spline, physics.noseDist, physics.doorProgress);
    lrvModel.getFrontPosition(_frontPos);

    if (isDriving) {
      signalAI.update(
        realDt,
        _frontPos.x,
        _frontPos.z,
        _dirSample.tx,
        _dirSample.tz,
        physics.noseDist,
        physics.speedMps,
        () => {
          physics.recordSignalViolation();
          audio.playWarningBeep();
          hud.showNote('衝咗停車訊號，扣 100 分', 'bad', 3.4);
        },
      );
      checkTramAhead();
      if (physics.overspeed) audio.playWarningBeep();
      if (!physics.tripFinished) audio.update(physics.speedMps, physics.getNotchPowerSigned(), physics.currentCurvature);
    }

    const state = readDriveState(dt);
    lrvModel.updateCab(state, envSystem.getWeather() === 'rain', timeSec, dt);

    const flying = isDriving && lrvModel.getCameraMode() === 'freefly';
    lrvModel.updateCamera(
      camera,
      physics.spline,
      physics.noseDist,
      { speedMps: physics.speedMps, accelMps2: physics.accelMps2, curvature: physics.currentCurvature },
      timeSec,
      dt,
    );
    if (flying) flyCam.update(dt);

    const focusX = flying ? flyCam.controls.target.x : _frontPos.x;
    const focusZ = flying ? flyCam.controls.target.z : _frontPos.z;

    terrain.update(focusX, focusZ, dt);
    envSystem.update(camera.position.x, camera.position.y, camera.position.z, dt);

    streamTimer += dt;
    if (streamTimer >= 0.14) {
      streamTimer = 0;
      streamAround(focusX, focusZ, false);
      placePlatformLamps();
    }

    // Shadows cover the ground ahead of the camera rather than behind it
    camera.getWorldDirection(_camDir);
    envSystem.updateSun(
      camera.position.x + _camDir.x * shadowHalf * 0.72,
      _frontPos.y,
      camera.position.z + _camDir.z * shadowHalf * 0.72,
    );

    renderer.render(scene, camera);

    if (isDriving) {
      const perf = activeConfig.showDebug
        ? {
            fps: fpsSmoothed,
            drawCalls: renderer.info.render.calls,
            triangles: renderer.info.render.triangles,
            geometries: renderer.info.memory.geometries,
            textures: renderer.info.memory.textures,
            loadedChunks: chunkManager.getStats().loadedChunks,
          }
        : null;
      hud.update(state, audio.isMuted(), perf, dt);
    }
  };

  rafId = requestAnimationFrame(animate);

  window.addEventListener('beforeunload', () => {
    cancelAnimationFrame(rafId);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibility);
    startMenu.dispose();
    hud.dispose();
    audio.dispose();
    lrvModel.dispose();
    signalAI.dispose();
    envSystem.dispose();
    flyCam.dispose();
    stationFactory.dispose();
    trackNetwork.dispose();
    railTextures.dispose();
    chunkManager.dispose();
    terrain.dispose();
    renderer.dispose();
  });
}

bootstrap().catch((err: unknown) => {
  console.error('[HK-LRT-Sim] Bootstrap failed:', err);
  const app = document.getElementById('app');
  if (app) {
    const box = document.createElement('p');
    box.className = 'load-error';
    box.textContent = `開唔到遊戲：${err instanceof Error ? err.message : String(err)}。請檢查網絡，再重新載入。`;
    app.replaceChildren(box);
  }
});
