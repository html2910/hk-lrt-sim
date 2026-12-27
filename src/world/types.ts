export interface TerrainMeta {
  origin: {
    lat: number;
    lon: number;
    name: string;
  };
  bbox: {
    south: number;
    north: number;
    west: number;
    east: number;
  };
  metersPerDegLat: number;
  metersPerDegLon: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  widthMeters: number;
  depthMeters: number;
  cols: number;
  rows: number;
  cellSizeX: number;
  cellSizeZ: number;
  minHeight: number;
  maxHeight: number;
  peakLocation: { x: number; z: number; height: number };
  encoding: 'uint16le-cm';
  /** Added to every stored height, in metres. */
  heightOffset: number;
  rowOrder: string;
  source: string;
}

export interface LrtStationPlatform {
  x: number;
  z: number;
  angle: number;
  isElevated: boolean;
  side: 'left' | 'right';
}

export interface LrtStation {
  ref: string;
  id: number;
  nameZh: string;
  nameEn: string;
  oldNameZh?: string;
  oldNameEn?: string;
  lat: number;
  lon: number;
  x: number;
  z: number;
  angle: number;
  fareZone: string;
  archType: 'ground_classic' | 'tsw_modern' | 'elevated' | 'podium_terminus' | 'compact_rural';
  isElevated: boolean;
  routes: string[];
  platforms: LrtStationPlatform[];
}

export interface LrtRoutePoint {
  x: number;
  z: number;
  dist: number;
  isBridge: boolean;
}

export interface LrtStop {
  stationRef: string;
  nameZh: string;
  nameEn: string;
  dist: number;
  x: number;
  z: number;
  angle: number;
  platformSide: 'left' | 'right';
  isElevated: boolean;
}

export interface LrtCrossing {
  id: number;
  x: number;
  z: number;
  dist?: number;
  angle: number;
}

export interface LrtDirection {
  relationId: number;
  from: string;
  to: string;
  fromZh: string;
  fromEn: string;
  toZh: string;
  toEn: string;
  isCircular: boolean;
  totalLength: number;
  stitchMethod: string;
  stitchBreaks: number;
  rawMaxSegmentJump?: number;
  maxSegmentJump: number;
  bridgeVertexCount: number;
  points: LrtRoutePoint[];
  stops: LrtStop[];
  crossings: LrtCrossing[];
}

export interface LrtRoute {
  ref: string;
  name: string;
  color: string;
  isCircular: boolean;
  directions: LrtDirection[];
}

export interface LrtTrackWay {
  id: number;
  isBridge: boolean;
  layer: number;
  pts: [number, number][];
}

export interface LrtData {
  origin: { lat: number; lon: number; name: string };
  angleConvention: string;
  routeCount: number;
  directionCount: number;
  stationCount: number;
  crossingCount: number;
  trackWayCount: number;
  routes: LrtRoute[];
  stations: LrtStation[];
  crossings: LrtCrossing[];
  allTracks: LrtTrackWay[];
}

export interface WaterwayData {
  id: number;
  kind: 'river' | 'canal' | 'drain' | 'stream';
  w: number;
  name: string;
  pts: [number, number][];
}

export interface WaterAreaData {
  id: number;
  name: string;
  pts: [number, number][];
}

export interface CoastlineData {
  id: number;
  pts: [number, number][];
}

export interface WaterGlobalData {
  waterways: WaterwayData[];
  waterAreas: WaterAreaData[];
  coastlines: CoastlineData[];
}

export interface MajorRoadData {
  id: number;
  cls: 'motorway' | 'trunk' | 'primary' | 'secondary';
  w: number;
  pts: [number, number][];
}

export interface MajorRoadsGlobalData {
  roads: MajorRoadData[];
}

export type BuildingCategory = 'public_housing' | 'commercial_estate' | 'village' | 'industrial';

export interface BuildingData {
  id: number;
  cat: BuildingCategory;
  h: number;
  lv: number;
  pts: [number, number][];
}

export interface RoadData {
  id: number;
  cls: 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'residential';
  w: number;
  b: number;
  pts: [number, number][];
}

export interface ChunkData {
  cx: number;
  cz: number;
  minX: number;
  minZ: number;
  size: number;
  buildings: BuildingData[];
  roads: RoadData[];
  waterways: WaterwayData[];
  waterAreas: WaterAreaData[];
  coastlines: CoastlineData[];
}

export interface ChunkIndexEntry {
  cx: number;
  cz: number;
  file: string;
  buildings: number;
  roads: number;
  waterways: number;
  waterAreas: number;
  coastlines: number;
}

export interface ChunksIndex {
  chunkSize: number;
  minCx: number;
  maxCx: number;
  minCz: number;
  maxCz: number;
  chunkCount: number;
  totals: {
    buildings: number;
    buildingCategories: Record<BuildingCategory, number>;
    roads: number;
    waterways: number;
    waterAreas: number;
    coastlines: number;
  };
  chunks: ChunkIndexEntry[];
}

export interface LandmarkDef {
  id: string;
  nameZh: string;
  nameEn: string;
  x: number;
  z: number;
  camOffset: [number, number, number];
  lookOffset: [number, number, number];
}
