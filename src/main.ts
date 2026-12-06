import * as THREE from 'three';
import { apartment, badge, DEFAULT_MODE, MODES, panoramas, siteId } from './site';
import { PanoramaViewer, type PanoSpot, type PanoView } from './ui/panorama';
import { inVariant, pointInPolygon, wallAxis, wallsFor } from './core/plan';
import type { ModeId } from './data/modes';
import type { Room, Variant } from './data/types';
import { buildApartmentModel, type ApartmentModel } from './geometry/apartmentModel';
import { createRenderer, bindResize } from './scene/renderer';
import { bakeLights, exportBakeScene, isBakeable, loadBake, setAmbientLight } from './scene/bake';
import { SKY_HDRI } from './data/materials';
import type { MaterialSet } from './scene/materials';
import { Lighting } from './scene/lighting';
import { buildEnvironment } from './scene/environment';
import { MockupViews } from './scene/views';
import { Player } from './controls/player';
import { DesktopControls } from './controls/desktop';
import { TouchControls } from './controls/touch';
import { segmentHitsRect, staticColliders, type Rect } from './controls/collisions';
import { wallBoxes } from './geometry/walls';
import { DoorController } from './interaction/doors';
import { placeFurniture, type PlacedFurniture } from './furniture/place';
import { ModelCache } from './furniture/gltf';
import { bulbLamps, coveringDepth } from './geometry/fixtures';
import { RoomLabels } from './ui/roomLabels';
import { RoomList } from './ui/roomList';
import { Minimap } from './ui/minimap';
import { WalkHud } from './ui/hud';
import { createViewPanel } from './ui/viewPanel';
import { Store, type AppState, type AppView } from './core/state';
import { MaterialLibrary } from './core/assets';
import { createFpsMeter, isDebug } from './core/debug';
import { AdaptiveQuality, isTouchDevice as isTouch, qualityProfile } from './core/quality';
import './styles/main.css';

const canvas = document.querySelector<HTMLCanvasElement>('#scene')!;
const hudRoot = document.querySelector<HTMLElement>('#hud')!;
document.title = `Spacer – ${apartment.name}`;
hudRoot.querySelector('.badge')!.textContent = badge;
const renderer = createRenderer({ canvas, maxPixelRatio: qualityProfile.maxPixelRatio });
const textureRes = qualityProfile.textureSize === 2048 ? '2k' : '1k';

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xd9e2ea);
const lighting = new Lighting(apartment, scene, renderer, qualityProfile.shadowMapSize);
scene.add(lighting.group);

const availableViews: AppView[] = ['walk', 'orbit', 'top'];
const store = new Store<AppState>({ mode: DEFAULT_MODE, view: 'walk', time: 'day', rebuild: false, ceiling: false, labels: true });
const variantOf = (s: AppState): Variant => MODES[s.mode].variant ?? (s.rebuild ? 'rebuild' : 'developer');

// Widoki: spacer (kamera na wysokości oczu) i makieta (orbita / z góry).
const walkCamera = new THREE.PerspectiveCamera(70, 1, 0.05, 100);
const views = new MockupViews(apartment, canvas);
const labels = new RoomLabels(document.querySelector('#app')!);
scene.add(labels.group);

const player = new Player();
const doors = new DoorController();
const hud = new WalkHud(hudRoot, isTouch, () => startWalk(), () => void openPanorama(tourStart()));
const MINIMAP_SIZES = isTouch ? [120, 240] : [170, 300];
let minimapBig = false;
const minimap = new Minimap(apartment, MINIMAP_SIZES[0]);
minimap.element.title = 'Powiększ / zmniejsz mapę';
minimap.element.addEventListener('click', () => {
  minimapBig = !minimapBig;
  minimap.resize(MINIMAP_SIZES[+minimapBig]);
  minimap.build(variantOf(store.get()));
});
const roomList = new RoomList(apartment, (room) => goToRoom(room));
const desktop = new DesktopControls(canvas, player, {
  onInteract: () => hoveredDoor && doors.toggle(hoveredDoor),
  onLockChange: (locked) => {
    if (store.get().view !== 'walk' || pano.active) return;
    hud.setActive(locked);
    if (!locked) hud.setPaused();
  },
});
// Na ekranie dotykowym spacer startuje bez blokady kursora i trwa do zmiany widoku.
let touchWalking = false;
const touch = new TouchControls(canvas, player, {
  onTap: (x, y) => {
    if (store.get().view !== 'walk' || !model) return;
    const ndc = new THREE.Vector2((x / window.innerWidth) * 2 - 1, -(y / window.innerHeight) * 2 + 1);
    const id = doors.pick(walkCamera, model.occluders, ndc);
    if (id) doors.toggle(id);
  },
});

function startWalk(): void {
  if (isTouch) {
    touchWalking = true;
    hud.setActive(true);
  } else {
    // Gdy przeglądarka nie pozwala zablokować kursora (np. podgląd w ramce), spacer i tak rusza – z przeciąganiem myszą.
    void desktop.lock().then((locked) => {
      if (locked || desktop.locked) return;
      desktop.free = true;
      hud.setActive(true);
    });
  }
}

const walkActive = () => desktop.locked || desktop.free || touchWalking;

const sidebar = document.createElement('div');
sidebar.className = 'sidebar';
// ── Panoramy 360° z Blendera: przycisk w pokoju, który ma render dla bieżącego stylu i pory dnia (też klawisz P).
// W panoramie wycieczka: kropki do innych miejsc, przełącznik stylu i pory dnia; po wyjściu gracz stoi w miejscu
// panoramy, a spacer przechodzi na wybrany styl i porę. ──
type PanoramaPoint = (typeof panoramas)[number];
const pano = new PanoramaViewer((heading) => closePanorama(heading));
document.querySelector('#app')!.appendChild(pano.element);
const panoButton = document.createElement('button');
panoButton.type = 'button';
panoButton.className = 'pano-open';
panoButton.textContent = '◉ Zdjęcie 360° (P)';
panoButton.hidden = true;

// Spis gotowych renderów (`<tryb>-<panorama>-<pora>`) zapisuje scripts/panoramas.ts.
let panoReady = new Set<string>();
fetch(`${import.meta.env.BASE_URL}pano/${siteId}/index.json`)
  .then((r) => (r.ok ? r.json() : []), () => [])
  .then((names: string[]) => {
    panoReady = new Set(names);
    hud.setTourAvailable(Boolean(tourStart()));
  });
type Time = AppState['time'];
const panoKey = (p: { id: string }, mode = loadedMode, time: Time = store.get().time) => `${mode}-${p.id}-${time}`;
const panoUrl = (p: PanoramaPoint, mode: ModeId, time: Time) => `${import.meta.env.BASE_URL}pano/${siteId}/${panoKey(p, mode, time)}.jpg`;
const roomName = (id: string) => apartment.rooms.find((r) => r.id === id)?.name ?? id;
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function currentPanorama(): PanoramaPoint | undefined {
  const room = apartment.rooms.find((r) => pointInPolygon(player.x, player.y, r.polygon));
  // Najbliższa gotowa panorama w pokoju, w którym stoi gracz.
  return panoramas.filter((p) => p.room === room?.id && panoReady.has(panoKey(p))).sort((a, b) => distance(a, player) - distance(b, player))[0];
}

/** Początek wycieczki: panorama w pokoju gracza, a gdy jej brak – najbliższa. */
function tourStart(): PanoramaPoint | undefined {
  const ready = panoramas.filter((p) => panoReady.has(panoKey(p, loadedMode ?? DEFAULT_MODE)));
  return currentPanorama() ?? ready.sort((a, b) => distance(a, player) - distance(b, player))[0];
}

/** Przejścia między pokojami (drzwi i otwory od podłogi): środek otworu i pokoje po obu jego stronach. */
function passages(): { x: number; y: number; rooms: [string, string] }[] {
  const variant = variantOf(store.get());
  const rooms = apartment.rooms.filter((r) => inVariant(r, variant));
  const roomAt = (x: number, y: number) => rooms.find((r) => pointInPolygon(x, y, r.polygon))?.id;
  const walls = wallsFor(apartment, variant);
  return apartment.openings.flatMap((o) => {
    const wall = walls.find((w) => w.id === o.wallId);
    if (!wall || o.sill > 0) return [];
    const c = (o.from + o.to) / 2;
    const alongX = wallAxis(wall) === 'x';
    const [x, y] = alongX ? [c, (wall.y0 + wall.y1) / 2] : [(wall.x0 + wall.x1) / 2, c];
    const reach = (alongX ? wall.y1 - wall.y0 : wall.x1 - wall.x0) / 2 + 25;
    const a = alongX ? roomAt(x, y - reach) : roomAt(x - reach, y);
    const b = alongX ? roomAt(x, y + reach) : roomAt(x + reach, y);
    return a && b && a !== b ? [{ x, y, rooms: [a, b] as [string, string] }] : [];
  });
}

/**
 * Kropki z panoramy `p`: inne miejsca w tym samym pokoju (po dojściu patrzymy w kierunku ruchu) i przejścia
 * do sąsiednich pokoi – do najbliższej tam panoramy, po wejściu patrzymy w jej główny kadr (`yaw`).
 */
function spotsFor(p: PanoramaPoint, mode: ModeId): PanoSpot[] {
  const blockers = wallBoxes(apartment, variantOf(store.get())).filter((b) => b.z0 < 100);
  const clear = (x: number, y: number) => !blockers.some((w) => segmentHitsRect(p.x, p.y, x, y, w));
  const ready = panoramas.filter((q) => q !== p && panoReady.has(panoKey(q, mode, panoTime)));
  const spots: PanoSpot[] = ready
    .filter((q) => q.room === p.room && clear(q.x, q.y))
    .map((q) => ({ label: q.label ?? roomName(q.room), x: q.x, y: q.y, heading: Math.atan2(q.x - p.x, q.y - p.y), go: () => void goToPanorama(q) }));
  const doorTo = new Map<string, { x: number; y: number }>();
  for (const pass of passages()) {
    if (!pass.rooms.includes(p.room) || !clear(pass.x, pass.y)) continue;
    const other = pass.rooms[0] === p.room ? pass.rooms[1] : pass.rooms[0];
    const known = doorTo.get(other);
    if (!known || distance(pass, p) < distance(known, p)) doorTo.set(other, pass);
  }
  for (const [room, door] of doorTo) {
    const target = ready.filter((q) => q.room === room).sort((a, b) => distance(a, door) - distance(b, door))[0];
    if (target) spots.push({ label: roomName(room), x: door.x, y: door.y, heading: THREE.MathUtils.degToRad(target.yaw), go: () => void goToPanorama(target) });
  }
  return spots;
}

let panoAt: PanoramaPoint | null = null;
let panoMode: ModeId = DEFAULT_MODE;
let panoTime: Time = 'day';
let panoLoading = false;
const TIMES: { id: Time; label: string }[] = [
  { id: 'day', label: '☀ Dzień' },
  { id: 'evening', label: '☾ Wieczór' },
];

function panoView(p: PanoramaPoint): PanoView {
  return {
    caption: `${p.label ?? roomName(p.room)} · ${MODES[panoMode].label}`,
    point: p,
    spots: spotsFor(p, panoMode),
    choices: Object.values(MODES)
      .filter((m) => panoReady.has(panoKey(p, m.id, panoTime)))
      .map((m) => ({ label: m.label, active: m.id === panoMode, pick: () => void switchPanorama(m.id, panoTime) })),
    times: TIMES.filter((t) => panoReady.has(panoKey(p, panoMode, t.id))).map((t) => ({
      label: t.label,
      active: t.id === panoTime,
      pick: () => void switchPanorama(panoMode, t.id),
    })),
  };
}

async function loadPanorama(p: PanoramaPoint, mode: ModeId, time = panoTime): Promise<THREE.Texture | null> {
  if (panoLoading) return null;
  panoLoading = true;
  try {
    return await pano.load(panoUrl(p, mode, time));
  } finally {
    panoLoading = false;
  }
}

async function openPanorama(p = currentPanorama()): Promise<void> {
  if (!p || !loadedMode || store.get().view !== 'walk' || pano.active) return;
  hud.setHint('Wczytywanie zdjęcia 360°…');
  panoMode = loadedMode;
  panoTime = store.get().time;
  const texture = await loadPanorama(p, panoMode);
  hud.setHint(null);
  if (!texture) return;
  panoAt = p;
  // Panorama otwiera się w kierunku, w który patrzy gracz.
  void hud.transition(() => {
    desktop.unlock();
    desktop.enabled = touch.enabled = false;
    hud.hideAll();
    sidebar.hidden = true;
    pano.show(texture, panoView(p), player.yaw);
  });
}

async function goToPanorama(q: PanoramaPoint): Promise<void> {
  if (pano.busy) return;
  const texture = await loadPanorama(q, panoMode);
  if (!texture) return;
  if (!pano.active) return texture.dispose();
  panoAt = q;
  pano.moveTo(texture, panoView(q));
}

/** Ta sama panorama w innym stylu albo o innej porze dnia. */
async function switchPanorama(mode: ModeId, time: Time): Promise<void> {
  if (!panoAt || pano.busy) return;
  const texture = await loadPanorama(panoAt, mode, time);
  if (!texture) return;
  if (!pano.active) return texture.dispose();
  panoMode = mode;
  panoTime = time;
  pano.swap(texture, panoView(panoAt));
}

/** Po wyjściu z panoramy gracz stoi w jej miejscu, patrzy tam, gdzie w panoramie, a spacer przechodzi na wybrany styl i porę. */
function closePanorama(heading: number): void {
  if (panoAt) {
    player.place(panoAt.x, panoAt.y, THREE.MathUtils.radToDeg(heading));
    player.settle([...colliders, ...doors.colliders()]);
  }
  panoAt = null;
  const { mode, time } = store.get();
  if (panoMode !== mode || panoTime !== time) store.set({ mode: panoMode, time: panoTime });
  applyView();
}

/** Punkty panoram dostępnych dla bieżącego stylu i pory dnia – na minimapę. */
const panoMarkers = () => panoramas.filter((p) => panoReady.has(panoKey(p)));

panoButton.addEventListener('click', () => void openPanorama());
window.addEventListener('keydown', (e) => e.code === 'KeyP' && void openPanorama());

sidebar.append(roomList.element, panoButton, minimap.element);
hudRoot.appendChild(sidebar);

bindResize(renderer, (w, h) => {
  walkCamera.aspect = w / h;
  // Na pionowym ekranie szerszy kąt w pionie, żeby w poziomie nie widzieć „przez dziurkę od klucza”.
  walkCamera.fov = w < h ? Math.min(90, THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(35)) / (w / h)))) : 70;
  walkCamera.updateProjectionMatrix();
  views.resize(w, h);
  labels.renderer.setSize(w, h);
});

// Materiały trybów (ładowane przy pierwszym użyciu) i niebo.
const library = new MaterialLibrary({ maxResolution: textureRes, anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()) });
const skyLoading = new THREE.LoadingManager();
lighting.loadSky(textureRes, skyLoading);

let materials: MaterialSet | null = null;
let loadedMode: ModeId | null = null;
let environment: THREE.Group | null = null;
let model: ApartmentModel | null = null;
let furniture: PlacedFurniture | null = null;
/** Lampy sceny: z mebli albo gołe żarówki stanu surowego – te same trafiają do eksportu dla Blendera. */
let lamps: ReturnType<typeof bulbLamps> = [];
const models = new ModelCache();
let colliders: Rect[] = [];
let hoveredDoor: string | null = null;
let modeRequest = 0;

/** Przełącza tryb: wczytuje jego materiały, przebudowuje scenę i zwalnia poprzedni zestaw. */
async function loadMode(mode: ModeId): Promise<void> {
  const request = ++modeRequest;
  const def = MODES[mode];
  const show = (p: number) => {
    const text = p < 1 ? `Wczytywanie: ${def.name}… ${Math.round(p * 100)}%` : null;
    hud.setLoading(text);
    hud.setStatus(text);
  };
  show(0);
  const next = await library.load(def, show);
  if (request !== modeRequest) {
    library.release(next, materials ?? next);
    return; // w międzyczasie wybrano inny tryb
  }
  const previous = materials;
  materials = next;
  loadedMode = mode;
  if (environment) {
    scene.remove(environment);
    environment.traverse((o) => o instanceof THREE.Mesh && o.geometry.dispose());
  }
  environment = buildEnvironment(apartment, materials);
  scene.add(environment);
  rebuild();
  if (previous) library.release(previous, materials);
  show(1);
  hud.setSubtitle(`${def.name} · ${apartment.name}`);
}

function rebuild(): void {
  if (!materials || !loadedMode) return;
  clearBake();
  if (model) {
    scene.remove(model.root);
    model.dispose();
  }
  if (furniture) {
    scene.remove(furniture.group);
    furniture.dispose();
    furniture = null;
  }
  const s = store.get();
  const def = MODES[loadedMode];
  const variant = variantOf(s);
  model = buildApartmentModel(
    apartment,
    { variant, interiorDoors: def.interiorDoors, ceilingFixture: def.ceilingFixture, fixtureDepth: (f) => coveringDepth(f, def.furniture) },
    materials,
  );
  scene.add(model.root);
  doors.setLeaves(model.leaves);
  colliders = staticColliders(apartment, variant);
  if (def.furniture.length) {
    const walls = wallBoxes(apartment, variant).filter((b) => b.z0 < 100);
    furniture = placeFurniture(def.furniture, materials, models, (ax, ay, bx, by) => !walls.some((w) => segmentHitsRect(ax, ay, bx, by, w)));
    scene.add(furniture.group);
    colliders.push(...furniture.colliders);
  }
  labels.build(apartment, variant);
  lamps = furniture ? furniture.lamps : def.ceilingFixture === 'bulb' ? bulbLamps(apartment, variant) : [];
  lighting.setLamps(lamps);
  minimap.build(variant);
  roomList.build(variant);
  // Gracz mógł stać w miejscu nowej ścianki – wypychamy go do najbliższego wolnego miejsca.
  player.settle([...colliders, ...doors.colliders()]);
  applyView();
}

// ── Wypalone światło: gdy w public/bake/<mieszkanie>/ jest lightmapa dla trybu i pory dnia, zastępuje bryły stałe ──
const bakeDir = `${import.meta.env.BASE_URL}bake/${siteId}/`;
// Na czas testów wypalone światło tylko z `?bake` w adresie; domyślnie światło na żywo.
const bakeIndex: Promise<string[]> = new URLSearchParams(location.search).has('bake')
  ? fetch(`${bakeDir}index.json`).then((r) => (r.ok ? r.json() : []), () => [])
  : Promise.resolve([]);
let baked: Awaited<ReturnType<typeof loadBake>> | null = null;
let bakedKey = '';
let bakeRequest = 0;

const bakeRoots = (): THREE.Object3D[] => [model?.root, furniture?.group].filter((r) => r !== undefined);

function setBakeableVisible(visible: boolean): void {
  for (const root of bakeRoots()) root.traverse((o) => isBakeable(o) && (o.visible = visible));
}

function clearBake(): void {
  bakeRequest++;
  if (!baked) return;
  baked.group.removeFromParent();
  baked.ceilings.forEach((c) => c.removeFromParent());
  baked.dispose();
  baked = null;
  bakedKey = '';
  setBakeableVisible(true);
  setAmbientLight(bakeRoots(), 0);
  lighting.setBaked(false);
}

async function syncBake(): Promise<void> {
  const key = `${loadedMode}-${store.get().time}`;
  if (baked && key === bakedKey) return;
  const request = ++bakeRequest;
  const available = (await bakeIndex).includes(key);
  if (request !== bakeRequest) return;
  if (!available) return clearBake();
  const next = await loadBake(bakeDir + key, materials!);
  if (request !== bakeRequest || !model) return next.dispose();
  clearBake();
  baked = next;
  bakedKey = key;
  scene.add(next.group);
  model.ceilings.add(...next.ceilings);
  setBakeableVisible(false);
  setAmbientLight(bakeRoots(), next.ambient);
  lighting.setBaked(true);
}

function applyView(): void {
  const s = store.get();
  const walk = s.view === 'walk';
  if (materials) lighting.setTime(s.time, materials);
  if (materials && model) void syncBake();
  if (environment) environment.visible = walk; // elewacja zasłaniałaby makietę
  if (model) model.ceilings.visible = walk || (s.ceiling && s.view === 'orbit');
  labels.setVisible(!walk && s.labels);
  views.setMode(walk ? 'off' : s.view === 'top' ? 'top' : 'orbit');
  desktop.enabled = walk;
  touch.enabled = walk;
  sidebar.hidden = !walk;
  if (walk) hud.setActive(walkActive());
  else {
    desktop.unlock();
    touch.reset();
    touchWalking = false;
    hud.hideAll();
  }
}

function goToRoom(room: Room): void {
  void hud.transition(() => {
    player.place(room.spawn.x, room.spawn.y, room.spawn.yaw);
    player.settle([...colliders, ...doors.colliders()]);
  });
}

let modeLoading = Promise.resolve();
store.subscribe((next, prev) => {
  if (next.mode !== prev.mode) modeLoading = loadMode(next.mode);
  else if (variantOf(next) !== variantOf(prev)) rebuild();
  else applyView();
});

hudRoot.appendChild(createViewPanel(store, availableViews, isTouch));

const start = apartment.rooms.find((r) => r.id === 'hol')!.spawn;
player.place(start.x, start.y, start.yaw);
applyView();
modeLoading = loadMode(store.get().mode);

const adaptive = new AdaptiveQuality(
  renderer,
  () => materials && Object.values(materials).forEach((mat) => (mat.needsUpdate = true)),
);
const tickFps = isDebug ? createFpsMeter() : null;
const filming = isDebug && new URLSearchParams(location.search).has('film');
if (isDebug) {
  // Pomoc do testów w konsoli: app.walk({ forward: 1, strafe: 0, run: false }, 2) symuluje 2 s chodu.
  const walk = (input: { forward: number; strafe: number; run: boolean }, seconds: number) => {
    for (let t = 0; t < seconds; t += 1 / 60) player.update(1 / 60, input, [...colliders, ...doors.colliders()]);
    return [Math.round(player.x * 10) / 10, Math.round(player.y * 10) / 10];
  };
  const pick = () => {
    player.applyToCamera(walkCamera);
    scene.updateMatrixWorld(); // gdy karta jest w tle, pętla renderowania nie biegnie
    walkCamera.updateMatrixWorld();
    return model ? doors.pick(walkCamera, model.occluders) : null;
  };
  const memory = () => ({ ...renderer.info.memory, textures: renderer.info.memory.textures, library: library.textureCount });
  const stats = () => ({ calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, lights: scene.children.length });
  // Czas klatki w ms (renderowanie synchroniczne, działa też w karcie w tle): app.bench(30).
  const bench = (frames = 30) => {
    const gl = renderer.getContext();
    const px = new Uint8Array(4);
    player.applyToCamera(walkCamera);
    scene.updateMatrixWorld();
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      renderWalk();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    }
    return Math.round(((performance.now() - t0) / frames) * 10) / 10;
  };
  // Eksport sceny bieżącego trybu do wypalenia światła: app.exportBake('day') → bake-work/<tryb>.glb + <tryb>-day.json.
  // `full`: cała widoczna scena (drzwi, szkło, lustra, rośliny) do renderu panoram 360° → bake-work/<tryb>-full.glb.
  const exportBake = async (time: 'day' | 'evening' = store.get().time, full = false) => {
    if (!model || !environment || !loadedMode) return 'brak sceny';
    const glb = await exportBakeScene([model.root, ...(furniture ? [furniture.group] : [])], environment, full);
    const lights = bakeLights(lamps, time, `public/assets/hdri/${SKY_HDRI.id}_2k.hdr`, lighting.sunDirection);
    const upload = (name: string, body: BodyInit) => fetch(`/__bake/upload?name=${name}`, { method: 'POST', body });
    await upload(`${loadedMode}${full ? '-full' : ''}.glb`, glb);
    await upload(`${loadedMode}-${time}.json`, JSON.stringify(lights));
    return `${loadedMode}: ${(glb.byteLength / 1e6).toFixed(1)} MB, lamp: ${lights.lamps.length}`;
  };
  // Klipy wideo do wizytówki i ogłoszeń (adres z ?debug&film – bez automatycznego obniżania jakości):
  // await app.film('spacer', 300, (t) => app.player.place(…)) → bake-work/film-spacer-0001.jpg…, potem scripts/film.swift składa MP4.
  // Każda klatka renderowana synchronicznie, więc ruch jest płynny niezależnie od FPS.
  const film = async (name: string, frames: number, shot: (t: number, i: number) => unknown) => {
    for (let i = 0; i < frames; i++) {
      await shot(frames > 1 ? i / (frames - 1) : 0, i);
      await modeLoading;
      const walk = store.get().view === 'walk';
      if (walk) player.applyToCamera(walkCamera);
      else views.update();
      scene.updateMatrixWorld();
      renderer.render(scene, walk ? walkCamera : views.camera);
      const jpg = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), 'image/jpeg', 0.92));
      await fetch(`/__bake/upload?name=film-${name}-${String(i + 1).padStart(4, '0')}.jpg`, { method: 'POST', body: jpg });
    }
    return `${name}: ${frames} klatek`;
  };
  Object.assign(window, { app: { player, doors, desktop, touch, apartment, store, views, walk, pick, adaptive, memory, stats, renderer, bench, exportBake, film, baked: () => baked } });
}

const renderWalk = () => renderer.render(scene, walkCamera);

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const frameTime = clock.getDelta();
  const dt = Math.min(frameTime, 0.05);
  doors.update(dt);
  if (pano.active) {
    pano.render(renderer);
    tickFps?.();
    return;
  }

  let camera: THREE.Camera;
  if (store.get().view === 'walk') {
    player.update(dt, touch.active ? touch.input : desktop.input, [...colliders, ...doors.colliders()]);
    player.applyToCamera(walkCamera);
    camera = walkCamera;
    hoveredDoor = model && (walkActive() || isDebug) ? doors.pick(walkCamera, model.occluders) : null;
    const action = hoveredDoor && (doors.isOpen(hoveredDoor) ? 'zamknij' : 'otwórz');
    hud.setHint(action && walkActive() ? (isTouch ? `Dotknij drzwi – ${action}` : `E / klik – ${action} drzwi`) : null);
    minimap.draw(player, doors.outlines(), panoMarkers());
    const hasPano = Boolean(currentPanorama());
    if (panoButton.hidden === hasPano) panoButton.hidden = !hasPano;
  } else {
    views.update();
    camera = views.camera;
  }

  if (camera === walkCamera) renderWalk();
  else renderer.render(scene, camera);
  if (labels.group.visible) labels.renderer.render(scene, camera);
  tickFps?.();
  if (!filming) adaptive.tick(frameTime);
});
