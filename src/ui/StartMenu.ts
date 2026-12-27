import type { TimeOfDay, WeatherMode } from '../world/EnvironmentSystem';
import type { LrtDirection, LrtRoute } from '../world/types';

export interface TripConfig {
  routeRef: string;
  dirIndex: number;
  startStopIndex: number;
  consistMode: '1car' | '2car';
  timeOfDay: TimeOfDay;
  weather: WeatherMode;
  showDebug: boolean;
  allowFreeFly: boolean;
}

export interface StartMenuCallbacks {
  onStart: (config: TripConfig) => void;
  onResume: () => void;
  /** `scope` is 'trip' when route, direction, station or cars changed, 'scene' for time and weather. */
  onPreview: (config: TripConfig, scope: 'trip' | 'scene') => void;
  onVolume: (v: number) => void;
}

const INTERCHANGES = new Set(['295', '100', '430', '600']);

interface Choice {
  root: HTMLDivElement;
  set: (value: string) => void;
}

function createChoice(label: string, options: [string, string][], onPick: (value: string) => void): Choice {
  const root = document.createElement('div');
  root.className = 'choice';
  root.setAttribute('role', 'radiogroup');
  root.setAttribute('aria-label', label);
  root.style.setProperty('--n', String(options.length));
  const buttons = options.map(([value, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.dataset.value = value;
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => onPick(value));
    root.appendChild(b);
    return b;
  });
  return {
    root,
    set: (value) => {
      const i = options.findIndex(([v]) => v === value);
      root.style.setProperty('--i', String(i));
      buttons.forEach((b, k) => b.setAttribute('aria-checked', String(k === i)));
    },
  };
}

/** Route picker laid over the live scene: the tram in view is the one being chosen. */
export class StartMenu {
  private readonly root: HTMLDivElement;
  private readonly routes: LrtRoute[];
  private readonly callbacks: StartMenuCallbacks;
  private readonly routeRows = new Map<string, HTMLButtonElement>();
  private readonly lineEl: HTMLOListElement;
  private readonly lineTitle: HTMLHeadingElement;
  private readonly lineMeta: HTMLParagraphElement;
  private readonly reverseBtn: HTMLButtonElement;
  private readonly resumeBtn: HTMLButtonElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly consist: Choice;
  private readonly time: Choice;
  private readonly weather: Choice;
  private readonly perfCheck: HTMLInputElement;
  private config: TripConfig;
  private lineKey = '';

  constructor(container: HTMLElement, routes: LrtRoute[], initial: TripConfig, volume: number, callbacks: StartMenuCallbacks) {
    this.routes = routes;
    this.callbacks = callbacks;
    this.config = { ...initial };

    this.root = document.createElement('div');
    this.root.className = 'menu';
    this.root.id = 'start-menu';
    this.root.innerHTML = `
      <header class="menu-head"><h1>香港輕鐵</h1><p>駕駛模擬</p></header>
      <nav class="menu-routes" aria-label="路線"></nav>
      <section class="menu-line" aria-label="起點站">
        <div class="line-head">
          <h2></h2><p></p>
          <button type="button" class="text-link" id="menu-reverse">調轉方向</button>
        </div>
        <ol class="line-stops"></ol>
      </section>
      <footer class="menu-foot">
        <div class="menu-choices"></div>
        <div class="menu-go">
          <button type="button" class="text-link" id="menu-resume">返回駕駛室</button>
          <button type="button" class="capsule" id="sm-start-btn">開出</button>
        </div>
        <div class="menu-extra">
          <label>音量<input type="range" min="0" max="1" step="0.05" value="${volume}" id="menu-volume"></label>
          <label><input type="checkbox" id="sm-chk-debug">顯示效能數字</label>
          <p class="menu-credit">建築、地形同航拍相：<a href="https://3d.map.gov.hk/" target="_blank" rel="noopener">地政總署 Open3Dhk</a>，版權屬香港特別行政區政府。路軌同道路：© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者。</p>
        </div>
      </footer>`;
    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;

    const list = q<HTMLElement>('.menu-routes');
    for (const r of routes) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'route-row';
      b.dataset.routeRef = r.ref;
      b.style.setProperty('--route', r.color);
      const [a, z] = [r.directions[0].fromZh, r.directions[0].toZh];
      b.innerHTML = `<i></i><strong>${r.ref}</strong><span>${r.isCircular ? `${a}循環綫` : `${a} — ${z}`}</span>`;
      b.addEventListener('click', () => this.change({ routeRef: r.ref, dirIndex: 0, startStopIndex: 0 }, 'trip'));
      this.routeRows.set(r.ref, b);
      list.appendChild(b);
    }

    this.lineEl = q('.line-stops');
    this.lineTitle = q('.line-head h2');
    this.lineMeta = q('.line-head p');
    this.reverseBtn = q('#menu-reverse');
    this.reverseBtn.addEventListener('click', () => {
      const n = this.route().directions.length;
      this.change({ dirIndex: (this.config.dirIndex + 1) % n, startStopIndex: 0 }, 'trip');
    });

    this.consist = createChoice('列車編組', [['1car', '單卡'], ['2car', '雙卡']], (v) =>
      this.change({ consistMode: v as TripConfig['consistMode'] }, 'trip'));
    this.time = createChoice('時間', [['day', '日間'], ['dusk', '黃昏'], ['night', '夜晚']], (v) =>
      this.change({ timeOfDay: v as TimeOfDay }, 'scene'));
    this.weather = createChoice('天氣', [['clear', '天晴'], ['overcast', '密雲'], ['rain', '落雨']], (v) =>
      this.change({ weather: v as WeatherMode }, 'scene'));
    q('.menu-choices').append(this.consist.root, this.time.root, this.weather.root);

    this.startBtn = q('#sm-start-btn');
    this.startBtn.addEventListener('click', () => {
      this.hide();
      callbacks.onStart(this.getConfig());
    });
    this.resumeBtn = q('#menu-resume');
    this.resumeBtn.addEventListener('click', () => callbacks.onResume());

    const vol = q<HTMLInputElement>('#menu-volume');
    vol.addEventListener('input', () => callbacks.onVolume(Number(vol.value)));
    this.perfCheck = q('#sm-chk-debug');
    this.perfCheck.addEventListener('change', () => {
      this.config.showDebug = this.perfCheck.checked;
      callbacks.onPreview(this.getConfig(), 'scene');
    });

    container.appendChild(this.root);
    this.setResumable(false);
    this.refresh();
  }

  private route(): LrtRoute {
    return this.routes.find((r) => r.ref === this.config.routeRef) ?? this.routes[0];
  }

  private direction(): LrtDirection {
    const r = this.route();
    return r.directions[this.config.dirIndex] ?? r.directions[0];
  }

  private change(patch: Partial<TripConfig>, scope: 'trip' | 'scene'): void {
    this.config = { ...this.config, ...patch };
    this.refresh();
    this.callbacks.onPreview(this.getConfig(), scope);
  }

  private refresh(): void {
    const { config: c } = this;
    const r = this.route();
    const d = this.direction();
    for (const [ref, b] of this.routeRows) b.setAttribute('aria-current', String(ref === c.routeRef));
    this.lineTitle.textContent = `${d.fromZh} → ${d.toZh}`;
    this.lineMeta.textContent = `${(d.totalLength / 1000).toFixed(1)} 公里，${d.stops.length} 個站`;
    this.reverseBtn.classList.toggle('hidden', r.directions.length < 2);
    this.consist.set(c.consistMode);
    this.time.set(c.timeOfDay);
    this.weather.set(c.weather);
    this.perfCheck.checked = c.showDebug;
    this.startBtn.textContent = `由${d.stops[c.startStopIndex]?.nameZh ?? d.fromZh}開出`;

    const key = `${c.routeRef}/${c.dirIndex}`;
    if (key !== this.lineKey) {
      this.lineKey = key;
      this.buildLine(d, r.color);
    }
    [...this.lineEl.children].forEach((li, i) => {
      li.classList.toggle('passed', i < c.startStopIndex);
      li.classList.toggle('start', i === c.startStopIndex);
    });
  }

  private buildLine(d: LrtDirection, color: string): void {
    this.lineEl.style.setProperty('--route', color);
    this.lineEl.replaceChildren();
    d.stops.forEach((st, i) => {
      const li = document.createElement('li');
      li.classList.toggle('interchange', INTERCHANGES.has(st.stationRef));
      const isLast = i === d.stops.length - 1;
      const b = document.createElement('button');
      b.type = 'button';
      b.disabled = isLast;
      b.title = `${st.nameZh} ${st.nameEn}`;
      b.setAttribute('aria-label', isLast ? `${st.nameZh}，終點站` : `由${st.nameZh}開出`);
      const name = document.createElement('span');
      name.textContent = st.nameZh;
      b.append(document.createElement('i'), name);
      b.addEventListener('click', () => this.change({ startStopIndex: i }, 'trip'));
      li.appendChild(b);
      this.lineEl.appendChild(li);
    });
    this.lineEl.scrollLeft = 0;
  }

  public getConfig(): TripConfig {
    return { ...this.config };
  }

  public setConfig(cfg: TripConfig): void {
    this.config = { ...cfg };
    this.refresh();
  }

  /** Shows or hides the way back to a trip already under way. */
  public setResumable(on: boolean): void {
    this.resumeBtn.classList.toggle('hidden', !on);
  }

  public show(): void {
    this.root.classList.remove('hidden');
  }

  public hide(): void {
    this.root.classList.add('hidden');
    // Leave no control focused, so driving keys go to the tram
    (document.activeElement as HTMLElement | null)?.blur();
  }

  public isVisible(): boolean {
    return !this.root.classList.contains('hidden');
  }

  public dispose(): void {
    this.root.remove();
  }
}
