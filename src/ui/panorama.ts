// Panorama 360° (render z Blendera): pełny ekran, rozglądanie przeciąganiem albo obracaniem telefonu, przybliżanie
// kółkiem / dwoma palcami, kropki przejść do innych miejsc (wycieczka) i przełączniki stylu oraz pory dnia.
import * as THREE from 'three';

/** Miejsce kamery panoramy w rzucie (cm) i kierunek środka obrazu (stopnie, 0 = +Y w rzucie). */
export interface PanoPoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
}
/** Kropka przejścia: miejsce na podłodze w rzucie (cm), podpis, kierunek patrzenia po dojściu (radiany) i akcja. */
export interface PanoSpot {
  label: string;
  x: number;
  y: number;
  heading: number;
  go: () => void;
}
export interface PanoChoice {
  label: string;
  active: boolean;
  pick: () => void;
}
export interface PanoView {
  caption: string;
  point: PanoPoint;
  spots: PanoSpot[];
  choices: PanoChoice[];
  /** Pora dnia (dzień / wieczór) – gdy dla tego miejsca są oba rendery. */
  times: PanoChoice[];
}

// Kierunek w rzucie ψ (0 = +Y, rośnie w lewo jak yaw gracza) ↔ kierunek kamery w scenie panoramy.
// Każda kula jest obrócona o yaw swojej kamery, więc ten sam ψ wypada w tym samym miejscu we wszystkich panoramach
// – przejście między nimi zachowuje kierunek patrzenia.
const lonOf = (heading: number) => Math.PI - heading;
const direction = (lon: number, lat: number) => new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
const MOVE_MS = 650;
const SWAP_MS = 400;
/** Kropki przejść unoszą się tuż pod linią wzroku (cm nad podłogą) – w drzwiach widać je od razu, bez patrzenia w dół. */
const SPOT_HEIGHT = 140;

interface Sphere {
  mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  texture: THREE.Texture | null;
}
interface Transition {
  start: number;
  duration: number;
  from: Sphere;
  to: Sphere;
  toward: THREE.Vector3 | null; // przejście do innego miejsca: obraz „wjeżdża” w stronę kropki
  turn: { lon: number; lat: number; by: number; offset: number | null } | null; // w trakcie przejścia kamera obraca się o `by` (radiany)
  view: PanoView;
}

export class PanoramaViewer {
  readonly element = document.createElement('div');
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
  private readonly spheres: [Sphere, Sphere];
  private current: Sphere;
  private readonly caption = document.createElement('p');
  private readonly choices = document.createElement('div');
  private readonly times = document.createElement('div');
  private readonly spotLayer = document.createElement('div');
  private readonly gyroButton = document.createElement('button');
  private spots: { el: HTMLButtonElement; dir: THREE.Vector3 }[] = [];
  private transition: Transition | null = null;
  private lon = Math.PI;
  private lat = 0;
  private drag: { x: number; y: number } | null = null;
  private pinch = 0;
  private picked: { dir: THREE.Vector3; heading: number } | null = null;
  // Obracanie telefonem: ostatni odczyt czujnika i przesunięcie, które zachowuje kierunek z chwili włączenia.
  private orientation: { alpha: number; beta: number; gamma: number } | null = null;
  private gyroOffset: number | null = null;
  private gyro = false;
  private readonly onOrientation = (e: DeviceOrientationEvent) => {
    if (e.alpha === null || e.beta === null || e.gamma === null) return;
    this.orientation = { alpha: e.alpha, beta: e.beta, gamma: e.gamma };
  };

  constructor(private readonly onClose: (heading: number) => void) {
    // Kule oglądane od środka; odbicie w x, żeby obraz nie był lustrzany. Druga kula służy do płynnych przejść.
    const make = (): Sphere => {
      const geometry = new THREE.SphereGeometry(50, 96, 48);
      geometry.scale(-1, 1, 1);
      // obraz z Blendera ma już AgX i ekspozycję
      const material = new THREE.MeshBasicMaterial({ toneMapped: false, transparent: true, depthWrite: false, depthTest: false });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.visible = false;
      this.scene.add(mesh);
      return { mesh, texture: null };
    };
    this.spheres = [make(), make()];
    this.current = this.spheres[0];

    this.element.className = 'pano';
    this.element.hidden = true;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pano-close';
    close.textContent = '✕ Wróć do spaceru';
    close.addEventListener('click', () => this.close());
    this.caption.className = 'pano-caption';
    this.choices.className = this.times.className = 'pano-choices';
    this.spotLayer.className = 'pano-spots';
    const bar = document.createElement('div');
    bar.className = 'pano-bar';
    const options = document.createElement('div');
    options.className = 'pano-options';
    options.append(this.choices, this.times);
    bar.append(this.caption, options);
    this.gyroButton.type = 'button';
    this.gyroButton.className = 'pano-gyro';
    this.gyroButton.textContent = 'Obracaj telefonem';
    this.gyroButton.hidden = !('DeviceOrientationEvent' in window && matchMedia('(pointer: coarse)').matches);
    this.gyroButton.addEventListener('click', () => void this.toggleGyro());
    this.element.append(this.spotLayer, close, this.gyroButton, bar);

    const layer = this.element; // nakładka przechwytuje gesty nad płótnem
    layer.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      this.drag = { x: e.clientX, y: e.clientY };
      layer.setPointerCapture(e.pointerId);
    });
    layer.addEventListener('pointermove', (e) => {
      if (!this.drag) return;
      const k = THREE.MathUtils.degToRad(this.camera.fov) / window.innerHeight;
      const dx = (e.clientX - this.drag.x) * k;
      if (this.gyro && this.gyroOffset !== null) this.gyroOffset += dx; // przy obracaniu telefonem palec tylko dokręca kierunek
      else {
        this.lon -= dx;
        this.lat = THREE.MathUtils.clamp(this.lat + (e.clientY - this.drag.y) * k, -1.45, 1.45);
      }
      this.drag = { x: e.clientX, y: e.clientY };
    });
    layer.addEventListener('pointerup', () => (this.drag = null));
    layer.addEventListener('wheel', (e) => this.zoom(e.deltaY * 0.05), { passive: true });
    layer.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 2) return;
      this.drag = null;
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      if (this.pinch) this.zoom((this.pinch - d) * 0.15);
      this.pinch = d;
    });
    layer.addEventListener('touchend', () => (this.pinch = 0));
    window.addEventListener('keydown', (e) => e.key === 'Escape' && this.active && this.close());
  }

  get active(): boolean {
    return !this.element.hidden;
  }

  /** Trwa przejście – kolejne kliknięcia czekają. */
  get busy(): boolean {
    return this.transition !== null;
  }

  /** Wczytuje obraz zawczasu – panorama pokazuje się dopiero gotowa (bez czarnej kuli). */
  async load(url: string): Promise<THREE.Texture> {
    const texture = await new THREE.TextureLoader().loadAsync(url);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    return texture;
  }

  /** Otwiera panoramę; `heading` – kierunek w rzucie (radiany, jak yaw gracza), w który patrzeć na start. */
  show(texture: THREE.Texture, view: PanoView, heading: number): void {
    this.transition = null;
    for (const s of this.spheres) this.release(s);
    this.current = this.spheres[0];
    this.attach(this.current, texture, view.point);
    this.current.mesh.material.opacity = 1;
    this.lon = lonOf(heading);
    this.lat = 0;
    this.camera.fov = 75;
    this.camera.updateProjectionMatrix();
    this.setView(view);
    this.element.hidden = false;
    document.body.classList.add('pano-on');
  }

  /**
   * Przejście do innego miejsca: obraz „wjeżdża” w stronę wybranej kropki i przenika w nową panoramę,
   * a kamera po drodze obraca się w kierunek podany przy kropce.
   */
  moveTo(texture: THREE.Texture, view: PanoView): void {
    this.begin(texture, view, this.picked?.dir ?? null, MOVE_MS, this.picked?.heading);
  }

  /** Ta sama kamera, inny obraz (np. inny styl) – samo przenikanie. */
  swap(texture: THREE.Texture, view: PanoView): void {
    this.begin(texture, view, null, SWAP_MS);
  }

  close(): void {
    this.element.hidden = true;
    document.body.classList.remove('pano-on');
    if (this.gyro) void this.toggleGyro();
    this.transition = null;
    for (const s of this.spheres) this.release(s);
    this.onClose(Math.PI - this.lon);
  }

  render(renderer: THREE.WebGLRenderer): void {
    const { innerWidth: w, innerHeight: h } = window;
    if (this.camera.aspect !== w / h) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    this.aim();
    this.animate();
    renderer.render(this.scene, this.camera);
    this.placeSpots(w, h);
  }

  private begin(texture: THREE.Texture, view: PanoView, toward: THREE.Vector3 | null, duration: number, heading?: number): void {
    if (this.transition) this.finish();
    const to = this.spheres[0] === this.current ? this.spheres[1] : this.spheres[0];
    this.attach(to, texture, view.point);
    to.mesh.material.opacity = 0;
    to.mesh.renderOrder = 1;
    this.current.mesh.renderOrder = 0;
    this.spotLayer.classList.add('hidden');
    const flat = toward && new THREE.Vector3(toward.x, 0, toward.z).normalize();
    // Obrót najkrótszą drogą (w przedziale −π…π).
    const by = heading === undefined ? 0 : THREE.MathUtils.euclideanModulo(lonOf(heading) - this.lon + Math.PI, 2 * Math.PI) - Math.PI;
    const turn = heading === undefined ? null : { lon: this.lon, lat: this.lat, by, offset: this.gyro ? this.gyroOffset : null };
    this.transition = { start: performance.now(), duration: duration + Math.abs(by) * 120, from: this.current, to, toward: flat, turn, view };
  }

  private animate(): void {
    const t = this.transition;
    if (!t) return;
    const p = Math.min((performance.now() - t.start) / t.duration, 1);
    const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    t.to.mesh.material.opacity = ease;
    t.from.mesh.material.opacity = 1 - ease;
    // Przy obracaniu telefonem kierunek wynika z czujnika: obracamy przesunięcie (lon = lon czujnika − przesunięcie).
    if (t.turn && t.turn.offset !== null) this.gyroOffset = t.turn.offset - t.turn.by * ease;
    else if (t.turn) {
      this.lon = t.turn.lon + t.turn.by * ease;
      this.lat = t.turn.lat * (1 - ease);
    }
    // Ruch kamery w stronę kropki = przesunięcie starej kuli w przeciwną stronę; nowa kula „dojeżdża” z daleka.
    if (t.toward) {
      t.from.mesh.position.copy(t.toward).multiplyScalar(-16 * ease);
      t.to.mesh.position.copy(t.toward).multiplyScalar(10 * (1 - ease));
    }
    if (p >= 1) this.finish();
  }

  private finish(): void {
    const t = this.transition!;
    this.transition = null;
    this.release(t.from);
    t.to.mesh.position.set(0, 0, 0);
    t.to.mesh.material.opacity = 1;
    this.current = t.to;
    this.setView(t.view);
    this.spotLayer.classList.remove('hidden');
  }

  private attach(s: Sphere, texture: THREE.Texture, point: PanoPoint): void {
    s.texture?.dispose();
    s.texture = texture;
    s.mesh.material.map = texture;
    s.mesh.material.needsUpdate = true;
    s.mesh.rotation.y = THREE.MathUtils.degToRad(point.yaw);
    s.mesh.position.set(0, 0, 0);
    s.mesh.visible = true;
  }

  private release(s: Sphere): void {
    s.mesh.visible = false;
    s.mesh.material.map = null;
    s.texture?.dispose();
    s.texture = null;
  }

  private setView(view: PanoView): void {
    this.caption.textContent = view.caption;
    for (const [row, choices] of [[this.choices, view.choices], [this.times, view.times]] as const) {
      row.replaceChildren(
        ...choices.map((c) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = c.label;
          b.classList.toggle('active', c.active);
          b.addEventListener('click', () => !c.active && !this.busy && c.pick());
          return b;
        }),
      );
      row.hidden = choices.length < 2;
    }
    const { x, y, z } = view.point;
    this.spots = view.spots.map((s) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'pano-spot';
      el.innerHTML = '<span class="ring"></span><span class="label"></span>';
      el.querySelector('.label')!.textContent = s.label;
      const dist = Math.hypot(s.x - x, s.y - y);
      const dir = direction(lonOf(Math.atan2(s.x - x, s.y - y)), Math.atan2(SPOT_HEIGHT - z, dist));
      el.style.setProperty('--size', `${THREE.MathUtils.clamp(9000 / dist, 40, 64)}px`);
      el.addEventListener('click', () => {
        if (this.busy) return;
        this.picked = { dir, heading: s.heading };
        s.go();
      });
      return { el, dir };
    });
    this.spotLayer.replaceChildren(...this.spots.map((s) => s.el));
  }

  /** Kropki przyklejone do miejsc w panoramie (drzwi, inne punkty pokoju). */
  private placeSpots(w: number, h: number): void {
    const forward = this.camera.getWorldDirection(new THREE.Vector3());
    for (const { el, dir } of this.spots) {
      const v = dir.clone().multiplyScalar(10).project(this.camera);
      const visible = forward.dot(dir) > 0.2 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1;
      el.hidden = !visible;
      if (!visible) continue;
      el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px)`;
    }
  }

  private aim(): void {
    if (this.gyro && this.orientation) {
      const q = deviceQuaternion(this.orientation, screenAngle());
      const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      const lonDevice = Math.atan2(f.z, f.x);
      if (this.gyroOffset === null) this.gyroOffset = lonDevice - this.lon;
      this.camera.quaternion.copy(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.gyroOffset).multiply(q));
      const look = this.camera.getWorldDirection(new THREE.Vector3());
      this.lon = Math.atan2(look.z, look.x);
      this.lat = Math.asin(THREE.MathUtils.clamp(look.y, -1, 1));
      return;
    }
    this.camera.lookAt(direction(this.lon, this.lat));
  }

  private async toggleGyro(): Promise<void> {
    if (this.gyro) {
      this.gyro = false;
      window.removeEventListener('deviceorientation', this.onOrientation);
      this.gyroButton.classList.remove('active');
      return;
    }
    // iPhone pyta o zgodę na czujnik ruchu – tylko po dotknięciu przycisku.
    const request = (DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> }).requestPermission;
    if (request && (await request().catch(() => 'denied')) !== 'granted') {
      this.gyroButton.textContent = 'Brak zgody na czujnik ruchu';
      setTimeout(() => (this.gyroButton.textContent = 'Obracaj telefonem'), 2500);
      return;
    }
    this.gyro = true;
    this.gyroOffset = null;
    this.orientation = null;
    window.addEventListener('deviceorientation', this.onOrientation);
    this.gyroButton.classList.add('active');
  }

  private zoom(delta: number): void {
    this.camera.fov = THREE.MathUtils.clamp(this.camera.fov + delta, 30, 90);
    this.camera.updateProjectionMatrix();
  }
}

/** Kąt obrotu ekranu (poziomo / pionowo) w radianach. */
function screenAngle(): number {
  return THREE.MathUtils.degToRad(screen.orientation?.angle ?? 0);
}

/** Orientacja telefonu (alpha, beta, gamma w stopniach) → obrót kamery; ekran telefonu = okno na panoramę. */
function deviceQuaternion(o: { alpha: number; beta: number; gamma: number }, screenRad: number): THREE.Quaternion {
  const d = THREE.MathUtils.degToRad;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(d(o.beta), d(o.alpha), -d(o.gamma), 'YXZ'));
  q.multiply(new THREE.Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2)); // kamera patrzy przez ekran, nie w sufit
  return q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -screenRad));
}
