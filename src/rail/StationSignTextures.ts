import * as THREE from 'three';
import type { LrtStation } from '../world/types';

function configureTexture(canvas: HTMLCanvasElement, repeat = false): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
  } else {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  }
  tex.needsUpdate = true;
  return tex;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export function createStationLightboxTexture(
  station: LrtStation,
  routeColorMap: Map<string, string>,
): THREE.CanvasTexture {
  const w = 512;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Station names stand in white on the purple used throughout the Light Rail
  ctx.fillStyle = '#3b1f78';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#f08a24';
  ctx.fillRect(0, 0, 14, h);

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const room = w - (station.routes.length > 3 ? 160 : 100);
  ctx.font = '600 56px "PingFang HK", "Microsoft JhengHei", "Noto Sans TC", sans-serif';
  ctx.fillText(station.nameZh, 32, 68, room);
  ctx.font = '500 26px "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(station.nameEn, 33, 106, room);

  // Colored route number badges stacked neatly on the right side
  const routes = station.routes.slice(0, 6);
  const badgeW = 54;
  const badgeH = 24;
  const gapX = 6;
  const gapY = 6;
  const cols = routes.length > 3 ? 2 : 1;
  const startRight = w - 14;

  for (let i = 0; i < routes.length; i++) {
    const ref = routes[i];
    const col = Math.floor(i / 3);
    const row = i % 3;
    const bx = startRight - (cols - col) * badgeW - (cols - 1 - col) * gapX;
    const by = 22 + row * (badgeH + gapY);
    const hex = routeColorMap.get(ref) ?? '#334155';

    roundRect(ctx, bx, by, badgeW, badgeH, 5);
    ctx.fillStyle = hex;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.22)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Ensure readable text contrast (yellow 615 uses dark text)
    ctx.fillStyle = ref === '615' ? '#111827' : '#ffffff';
    ctx.font = '700 14px "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ref, bx + badgeW / 2, by + badgeH / 2 + 1);
  }

  return configureTexture(canvas, false);
}

function createPisTexture(): THREE.CanvasTexture {
  const w = 256;
  const h = 64;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#090d12';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, w - 4, h - 4);

  // Subtle LED dot-matrix grid overlay
  ctx.fillStyle = '#f59e0b';
  ctx.font = '700 20px "PingFang HK", "Noto Sans TC", monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('下一班車  2 分鐘', 14, 23);

  ctx.fillStyle = '#fbbf24';
  ctx.font = '600 14px "Courier New", monospace';
  ctx.fillText('NEXT TRAIN  2 min', 14, 46);

  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  for (let y = 0; y < h; y += 3) {
    ctx.fillRect(0, y, w, 1);
  }
  return configureTexture(canvas, false);
}

function createStopSignTexture(labelZh: string, labelEn: string, bg: string): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, size - 12, size - 12);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 44px "PingFang HK", "Noto Sans TC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(labelZh, size / 2, 52);

  ctx.fillStyle = '#fef08a';
  ctx.font = '700 20px "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(labelEn, size / 2, 96);

  return configureTexture(canvas, false);
}

function createYellowBoxTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, size, size);

  // Subtle asphalt base tint so yellow hatch pops clearly over embedded crossings
  ctx.fillStyle = 'rgba(42, 46, 52, 0.86)';
  ctx.fillRect(0, 0, size, size);

  // Outer HK yellow box border
  const pad = 16;
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 10;
  ctx.strokeRect(pad, pad, size - pad * 2, size - pad * 2);

  // Crisscross diagonal yellow hatch lines
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad, pad, size - pad * 2, size - pad * 2);
  ctx.clip();
  ctx.lineWidth = 7;
  const step = 42;
  for (let i = -size; i < size * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(i + size, 0);
    ctx.lineTo(i, size);
    ctx.stroke();
  }
  ctx.restore();

  // Pedestrian zebra dashes along left/right edges
  ctx.fillStyle = '#f1f5f9';
  for (let y = 26; y < size - 20; y += 30) {
    ctx.fillRect(2, y, 9, 16);
    ctx.fillRect(size - 11, y, 9, 16);
  }

  return configureTexture(canvas, false);
}

function createSignalAspectTexture(mode: 'proceed' | 'stop'): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = '#3f3f46';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - 3, 0, Math.PI * 2);
  ctx.stroke();

  ctx.shadowColor = '#ffffff';
  ctx.shadowBlur = 10;
  ctx.fillStyle = '#ffffff';
  if (mode === 'proceed') {
    // HK Light Rail vertical white bar = Proceed
    roundRect(ctx, size / 2 - 6, 12, 12, size - 24, 5);
    ctx.fill();
  } else {
    // HK Light Rail horizontal white bar = Stop
    roundRect(ctx, 12, size / 2 - 6, size - 24, 12, 5);
    ctx.fill();
  }

  return configureTexture(canvas, false);
}

function createStationSignsAtlas(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  // Top half (canvas y=0..64 -> UV v=0.5..1.0): PIS LED display
  ctx.fillStyle = '#090d12';
  ctx.fillRect(0, 0, 256, 64);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, 252, 60);
  ctx.fillStyle = '#f59e0b';
  ctx.font = '700 20px "PingFang HK", "Noto Sans TC", monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('下一班車  2 分鐘', 14, 23);
  ctx.fillStyle = '#fbbf24';
  ctx.font = '600 14px "Courier New", monospace';
  ctx.fillText('NEXT TRAIN  2 min', 14, 46);
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  for (let y = 0; y < 64; y += 3) {
    ctx.fillRect(0, y, 256, 1);
  }

  // Bottom-left (canvas x=0..128, y=64..128 -> UV u=0..0.5, v=0..0.5): 1-Car stop sign
  ctx.fillStyle = '#0b4f8a';
  ctx.fillRect(0, 64, 128, 64);
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 5;
  ctx.strokeRect(4, 68, 120, 56);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 28px "PingFang HK", "Noto Sans TC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('1 卡', 64, 88);
  ctx.fillStyle = '#fef08a';
  ctx.font = '700 13px "Helvetica Neue", Arial, sans-serif';
  ctx.fillText('1 CAR', 64, 112);

  // Bottom-right (canvas x=128..256, y=64..128 -> UV u=0.5..1.0, v=0..0.5): 2-Car stop sign
  ctx.fillStyle = '#b91c1c';
  ctx.fillRect(128, 64, 128, 64);
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 5;
  ctx.strokeRect(132, 68, 120, 56);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 28px "PingFang HK", "Noto Sans TC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('2 卡', 192, 88);
  ctx.fillStyle = '#fef08a';
  ctx.font = '700 13px "Helvetica Neue", Arial, sans-serif';
  ctx.fillText('2 CARS', 192, 112);

  return configureTexture(canvas, false);
}

export class SharedRailTextures {
  public readonly pisTexture: THREE.CanvasTexture;
  public readonly stopSign1Car: THREE.CanvasTexture;
  public readonly stopSign2Car: THREE.CanvasTexture;
  public readonly stationSignsAtlas: THREE.CanvasTexture;
  public readonly yellowBoxTexture: THREE.CanvasTexture;
  public readonly signalProceedTexture: THREE.CanvasTexture;
  public readonly signalStopTexture: THREE.CanvasTexture;

  constructor() {
    this.pisTexture = createPisTexture();
    this.stopSign1Car = createStopSignTexture('1 卡', '1 CAR', '#0b4f8a');
    this.stopSign2Car = createStopSignTexture('2 卡', '2 CARS', '#b91c1c');
    this.stationSignsAtlas = createStationSignsAtlas();
    this.yellowBoxTexture = createYellowBoxTexture();
    this.signalProceedTexture = createSignalAspectTexture('proceed');
    this.signalStopTexture = createSignalAspectTexture('stop');
  }

  public dispose(): void {
    this.pisTexture.dispose();
    this.stopSign1Car.dispose();
    this.stopSign2Car.dispose();
    this.stationSignsAtlas.dispose();
    this.yellowBoxTexture.dispose();
    this.signalProceedTexture.dispose();
    this.signalStopTexture.dispose();
  }
}
