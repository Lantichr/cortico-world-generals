/**
 * Browser-side scenario draft model for the standalone map editor.
 *
 * The draft mirrors the scenario version 1 map schema accepted by
 * `scenarios.mjs`/`referee-adapter.mjs`; it never talks to the server and never
 * writes a live room. `toScenario()` returns JSON that `normalizeScenario`
 * reads back, and `validate()` reports the same facts the server would reject
 * before the host is asked to apply anything.
 *
 * Seats are identified by their `map.generals` position (0-based). A draft may
 * hold unplaced seats (`null`) while it is being edited; only a complete draft
 * can be exported or applied. Team assignments are preserved on import/export; the lobby edits random-map teams.
 */

export const MIN_PLAYERS = 2;
/** The server packs visibility/teams into 1 << playerIndex, so 32 is the platform cap. */
export const MAX_PLAYERS = 32;
export const MIN_MAP_SIZE = 2;
export const MAX_MAP_SIZE = 64;
/** A new draft starts at the lobby's editable range; imported maps may be 2-64. */
export const MIN_EDIT_SIZE = 8;
export const MAX_CELLS = 4096;
export const MAX_INITIAL_ARMIES = 1_000_000;
export const MAX_CITY_ARMIES = 10_000;
export const MAX_SCENARIO_BYTES = 512 * 1024;
export const FREE_CITY_ARMIES = -1;

export const RULE_MODES = Object.freeze(['standard', 'city-state', 'leapfrog', 'defection']);
export const MODE_LABELS = Object.freeze({
  standard: '标准',
  'city-state': 'City-State',
  leapfrog: 'Leapfrog',
  defection: 'Defection',
});

export const SURFACE_KINDS = Object.freeze(['flat', 'mountain', 'city', 'general', 'lookout', 'observatory']);
export const GROUND_KINDS = Object.freeze(['swamp', 'desert']);
export const SURFACE_LABELS = Object.freeze({
  flat: '平地', mountain: '山地', city: '城市', general: '王城', lookout: '瞭望塔', observatory: '天文台',
});
export const GROUND_LABELS = Object.freeze({ swamp: '沼泽', desert: '沙漠' });
export const TERRAIN_TOOLS = Object.freeze([
  { id: 'flat', label: '平地' },
  { id: 'mountain', label: '山' },
  { id: 'city', label: '城市' },
  { id: 'general', label: '王城' },
  { id: 'lookout', label: '瞭望塔' },
  { id: 'observatory', label: '天文台' },
  { id: 'swamp', label: '沼泽' },
  { id: 'desert', label: '沙漠' },
  { id: 'erase', label: '擦除' },
]);

/** Same 16 stable colors as the game page; later seats get a stable HSL hue. */
export const OWNER_PALETTE = Object.freeze([
  '#ff0000', '#2792ff', '#008000', '#008080', '#fa8c01', '#f032e6', '#800080', '#9b0101',
  '#b3ac32', '#9a5e24', '#1031ff', '#594ca5', '#85a91c', '#ff6668', '#b47fca', '#b49971',
]);
const NEUTRAL_COLOR = '#4b4f58';

export function ownerColor(owner) {
  if (!Number.isInteger(owner) || owner < 0) return NEUTRAL_COLOR;
  if (owner < OWNER_PALETTE.length) return OWNER_PALETTE[owner];
  const hue = (owner * 137.508) % 360;
  return `hsl(${hue.toFixed(1)} 68% ${44 + (owner % 3) * 6}%)`;
}

export function playerLabel(owner) {
  return Number.isInteger(owner) && owner >= 0 ? `玩家 ${owner + 1}` : '中立';
}

export function matchKindForPlayers(players) {
  if (!Number.isSafeInteger(players) || players < MIN_PLAYERS) throw new Error('players must be a safe integer >= 2');
  return players === 2 ? 'duel' : 'ffa';
}

export class EditorChangeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EditorChangeError';
    this.code = code;
    this.details = details;
  }
}

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertInteger(value, label) {
  if (!Number.isSafeInteger(value)) throw new Error(`${label}必须是整数`);
  return value;
}

function inBounds(index, size) {
  return Number.isInteger(index) && index >= 0 && index < size;
}

function coordinate(index, width) {
  return { x: index % width, y: Math.floor(index / width), row: Math.floor(index / width), col: index % width };
}

export function describeRemoval(removal) {
  const where = removal.index === undefined ? '' : ` #${removal.index}`;
  const at = removal.row === undefined ? '' : `（行 ${removal.row}，列 ${removal.col}）`;
  switch (removal.kind) {
    case 'general': return `玩家 ${removal.seat + 1} 的王城${where}${at}`;
    case 'city': return `城市${where}${at}（守军 ${removal.armies}）`;
    case 'initialTile': return `玩家 ${removal.owner + 1} 的初始兵力${where}${at}（${removal.armies} 兵）`;
    case 'mountain': return `山地${where}${at}`;
    case 'lookout': return `瞭望塔${where}${at}`;
    case 'observatory': return `天文台${where}${at}`;
    case 'swamp': return `沼泽${where}${at}`;
    case 'desert': return `沙漠${where}${at}`;
    default: return `${removal.kind}${where}${at}`;
  }
}

export function removalSummary(removals) {
  const labels = {
    general: '王城', city: '城市', initialTile: '初始兵力', mountain: '山地',
    lookout: '瞭望塔', observatory: '天文台', swamp: '沼泽', desert: '沙漠',
  };
  const counts = new Map();
  for (const removal of removals) counts.set(removal.kind, (counts.get(removal.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${labels[kind] ?? kind} ${count}`).join('、');
}

export class EditorModel {
  #draft;
  #history = [];
  #future = [];
  #stroke = null;
  #revision = 0;
  #appliedFingerprint = null;

  constructor(draft) {
    if (!draft || typeof draft !== 'object' || !draft.map || typeof draft.map !== 'object')
      throw new Error('地图草稿结构无效');
    this.#draft = clone(draft);
    for (const key of ['mountains', 'cities', 'initialTiles', 'lookouts', 'observatories', 'swamps', 'deserts'])
      if (!Array.isArray(this.#draft.map[key])) this.#draft.map[key] = [];
    if (!Array.isArray(this.#draft.map.generals)) throw new Error('地图缺少王城数组');
  }

  get id() { return this.#draft.id; }
  get title() { return this.#draft.title; }
  get width() { return this.#draft.map.width; }
  get height() { return this.#draft.map.height; }
  get mode() { return this.#draft.map.mode; }
  get players() { return this.#draft.map.generals.length; }
  get matchKind() { return this.#draft.map.teams && new Set(this.#draft.map.teams).size < this.players ? 'team' : matchKindForPlayers(this.players); }
  get revision() { return this.#revision; }
  get canUndo() { return this.#history.length > 0; }
  get canRedo() { return this.#future.length > 0; }
  get dirty() {
    return this.#appliedFingerprint === null || this.#appliedFingerprint !== this.#fingerprint();
  }

  getDraft() {
    const map = this.#draft.map;
    return {
      version: 1,
      id: this.#draft.id,
      title: this.#draft.title,
      players: map.generals.length,
      matchKind: this.matchKind,
      dirty: this.dirty,
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      map: {
        width: map.width,
        height: map.height,
        generals: [...map.generals],
        ...(map.teams ? { teams: [...map.teams] } : {}),
        mountains: [...map.mountains],
        cities: map.cities.map((city) => ({ ...city })),
        initialTiles: map.initialTiles.map((tile) => ({ ...tile })),
        mode: map.mode,
        lookouts: [...map.lookouts],
        observatories: [...map.observatories],
        swamps: [...map.swamps],
        deserts: [...map.deserts],
      },
    };
  }

  getCell(index) {
    if (!inBounds(index, this.width * this.height)) return null;
    const map = this.#draft.map;
    const seatAt = map.generals.indexOf(index);
    const local = coordinate(index, this.width);
    let surface = 'flat';
    if (seatAt >= 0) surface = 'general';
    else if (map.lookouts.includes(index)) surface = 'lookout';
    else if (map.observatories.includes(index)) surface = 'observatory';
    else if (map.mountains.includes(index)) surface = 'mountain';
    else if (map.cities.some((city) => city.index === index)) surface = 'city';
    const ground = map.swamps.includes(index) ? 'swamp' : map.deserts.includes(index) ? 'desert' : null;
    const city = map.cities.find((entry) => entry.index === index) ?? null;
    const initial = map.initialTiles.find((entry) => entry.index === index) ?? null;
    const owner = seatAt >= 0 ? seatAt : initial ? initial.owner : null;
    return {
      index,
      x: local.x,
      y: local.y,
      row: local.row,
      col: local.col,
      surface,
      ground,
      seat: seatAt >= 0 ? seatAt : null,
      owner,
      initialArmies: initial ? initial.armies : null,
      cityArmies: city ? city.armies : null,
      armies: initial ? initial.armies : city ? city.armies : null,
      blocker: surface === 'mountain' || surface === 'lookout' || surface === 'observatory',
      label: SURFACE_LABELS[surface] + (ground ? ` + ${GROUND_LABELS[ground]}` : ''),
    };
  }

  setTitle(title) {
    if (typeof title !== 'string') throw new EditorChangeError('title', '标题必须是文本');
    return this.#mutate(() => { this.#draft.title = title; });
  }

  setId(id) {
    if (typeof id !== 'string') throw new EditorChangeError('id', '场景 ID 必须是文本');
    return this.#mutate(() => { this.#draft.id = id; });
  }

  setMode(mode) {
    if (!RULE_MODES.includes(mode)) throw new EditorChangeError('mode', '不支持的规则模式');
    return this.#mutate(() => { this.#draft.map.mode = mode; });
  }

  clearSpecialTerrain() {
    return this.#mutate(() => {
      const map = this.#draft.map;
      const count = map.lookouts.length + map.observatories.length + map.swamps.length + map.deserts.length;
      map.lookouts = []; map.observatories = []; map.swamps = []; map.deserts = [];
      return count;
    });
  }

  setTerrain(index, kind, { seat = null } = {}) {
    this.#assertCell(index);
    const known = ['flat', 'mountain', 'city', 'general', 'lookout', 'observatory', 'swamp', 'desert', 'erase'];
    if (!known.includes(kind)) throw new EditorChangeError('terrain', '未知地形工具');
    if (kind === 'general') this.#assertSeat(seat);
    return this.#mutate(() => {
      const map = this.#draft.map;
      const remove = (key) => { map[key] = map[key].filter((value) => value !== index); };
      const removeInitial = () => { map.initialTiles = map.initialTiles.filter((tile) => tile.index !== index); };
      const removeGeneral = () => {
        const ownerSeat = map.generals.indexOf(index);
        if (ownerSeat >= 0) map.generals[ownerSeat] = null;
        return ownerSeat;
      };
      const removeCity = () => {
        const city = map.cities.find((entry) => entry.index === index);
        if (city) map.cities = map.cities.filter((entry) => entry.index !== index);
        return city;
      };
      const removeBlockers = () => { remove('mountains'); remove('lookouts'); remove('observatories'); };
      const removeGround = () => { remove('swamps'); remove('deserts'); };

      switch (kind) {
        case 'erase':
          removeGeneral(); removeCity(); removeBlockers(); removeGround(); removeInitial();
          break;
        case 'flat':
          removeGeneral(); removeCity(); removeBlockers(); removeGround();
          break;
        case 'mountain': case 'lookout': case 'observatory': {
          removeGeneral(); removeCity(); removeGround(); removeBlockers(); removeInitial();
          const key = kind === 'mountain' ? 'mountains' : kind === 'lookout' ? 'lookouts' : 'observatories';
          map[key].push(index);
          break;
        }
        case 'city': {
          if (map.generals.includes(index)) throw new EditorChangeError('cell-general', '该格是王城；先移动或擦除王城');
          removeBlockers();
          if (!map.cities.some((entry) => entry.index === index))
            map.cities.push({ index, armies: map.mode === 'city-state' ? FREE_CITY_ARMIES : 0 });
          break;
        }
        case 'swamp': case 'desert': {
          const current = map.swamps.includes(index) ? 'swamp' : map.deserts.includes(index) ? 'desert' : null;
          if (current === kind) {
            removeGround();
          } else {
            removeBlockers(); removeGround();
            map[kind === 'swamp' ? 'swamps' : 'deserts'].push(index);
          }
          break;
        }
        case 'general':
          this.#placeGeneralInto(seat, index);
          break;
      }
    });
  }

  placeGeneral(seat, index) {
    this.#assertSeat(seat);
    this.#assertCell(index);
    return this.#mutate(() => this.#placeGeneralInto(seat, index));
  }

  setOwner(index, owner) {
    this.#assertCell(index);
    if (owner !== null && (!Number.isSafeInteger(owner) || owner < 0 || owner >= this.players))
      throw new EditorChangeError('owner', `归属必须在 0-${this.players - 1} 之间，或为中立`);
    return this.#mutate(() => {
      const map = this.#draft.map;
      const seat = map.generals.indexOf(index);
      if (seat >= 0) {
        if (owner !== seat) throw new EditorChangeError('general-owner', '王城归属由座位决定');
        return;
      }
      if (this.#blockerAt(index)) throw new EditorChangeError('owner-blocker', '山地、瞭望塔和天文台不能有玩家归属');
      if (owner === null) {
        map.initialTiles = map.initialTiles.filter((tile) => tile.index !== index);
        return;
      }
      const initial = map.initialTiles.find((tile) => tile.index === index);
      const city = map.cities.find((entry) => entry.index === index);
      if (initial) initial.owner = owner;
      else map.initialTiles.push({ index, owner, armies: city && city.armies > 0 ? city.armies : 0 });
    });
  }

  setInitialArmies(index, armies) {
    this.#assertCell(index);
    if (!Number.isSafeInteger(armies) || armies < 0 || armies > MAX_INITIAL_ARMIES)
      throw new EditorChangeError('initial-armies', `初始兵力必须是 0-${MAX_INITIAL_ARMIES} 的整数`);
    return this.#mutate(() => {
      const map = this.#draft.map;
      const seat = map.generals.indexOf(index);
      if (this.#blockerAt(index)) throw new EditorChangeError('initial-blocker', '阻挡物不能隐藏初始兵力');
      if (seat >= 0) {
        let initial = map.initialTiles.find((tile) => tile.index === index);
        if (!initial) { initial = { index, owner: seat, armies: 0 }; map.initialTiles.push(initial); }
        initial.owner = seat;
        initial.armies = armies;
        return;
      }
      const initial = map.initialTiles.find((tile) => tile.index === index);
      if (!initial) throw new EditorChangeError('initial-owner', '中立格不能设置初始兵力；请先选择归属');
      initial.armies = armies;
    });
  }

  setCityArmies(index, armies) {
    this.#assertCell(index);
    const city = this.#draft.map.cities.find((entry) => entry.index === index);
    if (!city) throw new EditorChangeError('city', '该格不是城市');
    const minimum = this.mode === 'city-state' ? FREE_CITY_ARMIES : 0;
    if (!Number.isSafeInteger(armies) || armies < minimum || armies > MAX_CITY_ARMIES)
      throw new EditorChangeError('city-armies', `城市守军必须是 ${minimum}-${MAX_CITY_ARMIES} 的整数`);
    return this.#mutate(() => { city.armies = armies; });
  }

  setPlayers(players, { force = false } = {}) {
    if (!Number.isSafeInteger(players) || players < MIN_PLAYERS || players > MAX_PLAYERS)
      throw new EditorChangeError('players', `人数必须是 ${MIN_PLAYERS}-${MAX_PLAYERS} 的整数`);
    const current = this.players;
    if (players === current) return { removed: [] };
    const removals = [];
    if (players < current) {
      for (let seat = players; seat < current; seat++) {
        const index = this.#draft.map.generals[seat];
        if (!Number.isInteger(index)) continue;
        removals.push({ kind: 'general', seat, index, ...coordinate(index, this.width) });
      }
      for (const tile of this.#draft.map.initialTiles) {
        if (tile.owner >= players) removals.push({ kind: 'initialTile', owner: tile.owner, index: tile.index, armies: tile.armies, ...coordinate(tile.index, this.width) });
      }
    }
    if (removals.length && !force) {
      throw new EditorChangeError('players-removal',
        `减少到 ${players} 人会移除 ${removals.length} 个对象（${removalSummary(removals)}）。先擦除这些对象，或确认移除。`,
        { removals, from: current, to: players });
    }
    this.#mutate(() => {
      delete this.#draft.map.teams;
      const generals = this.#draft.map.generals;
      if (players > current) {
        while (generals.length < players) generals.push(null);
      } else {
        generals.length = players;
        this.#draft.map.initialTiles = this.#draft.map.initialTiles.filter((tile) => tile.owner < players);
      }
    });
    return { removed: removals };
  }

  resize(width, height, { force = false } = {}) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || width < MIN_MAP_SIZE || width > MAX_MAP_SIZE || height < MIN_MAP_SIZE || height > MAX_MAP_SIZE)
      throw new EditorChangeError('size', `地图宽高必须是 ${MIN_MAP_SIZE}-${MAX_MAP_SIZE} 的整数`);
    if (width * height > MAX_CELLS)
      throw new EditorChangeError('size', `地图不能超过 ${MAX_CELLS} 格`);
    const oldWidth = this.width, oldHeight = this.height;
    if (width === oldWidth && height === oldHeight) return { removed: [] };
    const remap = (index) => {
      if (!Number.isInteger(index) || index < 0 || index >= oldWidth * oldHeight) return null;
      const x = index % oldWidth, y = Math.floor(index / oldWidth);
      return x < width && y < height ? y * width + x : null;
    };
    const removals = [];
    const collect = (list, kind, extra = (entry) => ({})) => {
      for (const entry of list) {
        const index = kind === 'general' ? entry.index : entry.index ?? entry;
        if (remap(index) === null) removals.push({ kind, index, ...extra(entry), ...coordinate(index, oldWidth) });
      }
    };
    for (let seat = 0; seat < this.players; seat++) {
      const index = this.#draft.map.generals[seat];
      if (Number.isInteger(index) && remap(index) === null) removals.push({ kind: 'general', seat, index, ...coordinate(index, oldWidth) });
    }
    collect(this.#draft.map.mountains, 'mountain');
    collect(this.#draft.map.lookouts, 'lookout');
    collect(this.#draft.map.observatories, 'observatory');
    collect(this.#draft.map.swamps, 'swamp');
    collect(this.#draft.map.deserts, 'desert');
    collect(this.#draft.map.cities, 'city', (city) => ({ armies: city.armies }));
    collect(this.#draft.map.initialTiles, 'initialTile', (tile) => ({ owner: tile.owner, armies: tile.armies }));
    if (removals.length && !force) {
      throw new EditorChangeError('resize-removal',
        `缩小地图到 ${width}×${height} 会移除 ${removals.length} 个对象（${removalSummary(removals)}）。先擦除越界对象，或确认移除。`,
        { removals, width, height, fromWidth: oldWidth, fromHeight: oldHeight });
    }
    this.#mutate(() => {
      const map = this.#draft.map;
      const remapList = (list) => list.map((index) => remap(index)).filter((index) => index !== null);
      map.width = width; map.height = height;
      map.generals = map.generals.map((index) => Number.isInteger(index) ? remap(index) : null);
      for (const key of ['mountains', 'lookouts', 'observatories', 'swamps', 'deserts']) map[key] = remapList(map[key]);
      map.cities = map.cities.map((city) => {
        const index = remap(city.index);
        return index === null ? null : { index, armies: city.armies };
      }).filter(Boolean);
      map.initialTiles = map.initialTiles.map((tile) => {
        const index = remap(tile.index);
        return index === null ? null : { index, owner: tile.owner, armies: tile.armies };
      }).filter(Boolean);
    });
    return { removed: removals };
  }

  beginStroke() {
    if (this.#stroke) return;
    this.#stroke = { before: null };
  }

  endStroke() {
    if (!this.#stroke) return;
    const before = this.#stroke.before;
    this.#stroke = null;
    if (before) { this.#pushHistory(before); this.#future = []; }
  }

  undo() {
    if (this.#stroke || this.#history.length === 0) return false;
    this.#future.push(clone(this.#draft));
    this.#draft = this.#history.pop();
    this.#revision++;
    return true;
  }

  redo() {
    if (this.#stroke || this.#future.length === 0) return false;
    this.#history.push(clone(this.#draft));
    this.#draft = this.#future.pop();
    this.#revision++;
    return true;
  }

  markApplied() {
    this.#appliedFingerprint = this.#fingerprint();
  }

  replaceScenario(scenario) {
    const next = loadEditorScenario(scenario);
    this.#draft = clone(next.#draft);
    this.#history = [];
    this.#future = [];
    this.#stroke = null;
    this.#revision++;
    this.#appliedFingerprint = null;
    return this;
  }

  validate() {
    const errors = [];
    const warnings = [];
    const map = this.#draft.map;
    const players = this.players;
    const size = map.width * map.height;
    const add = (code, message, extra = {}) => errors.push({ code, message, ...extra });

    if (!Number.isInteger(map.width) || !Number.isInteger(map.height)
      || map.width < MIN_MAP_SIZE || map.height < MIN_MAP_SIZE || map.width > MAX_MAP_SIZE || map.height > MAX_MAP_SIZE)
      add('size', `地图宽高必须是 ${MIN_MAP_SIZE}-${MAX_MAP_SIZE} 的整数`);
    else if (size > MAX_CELLS) add('size', `地图不能超过 ${MAX_CELLS} 格`);
    if (players < MIN_PLAYERS || players > MAX_PLAYERS) add('players', `人数必须是 ${MIN_PLAYERS}-${MAX_PLAYERS}`);
    if (!RULE_MODES.includes(map.mode)) add('mode', '不支持的规则模式');
    if (typeof this.#draft.id !== 'string' || !ID_PATTERN.test(this.#draft.id))
      add('id', '场景 ID 必须以字母或数字开头，只含字母、数字、下划线和连字符，最长 64');
    if (typeof this.#draft.title !== 'string' || !this.#draft.title.trim() || this.#draft.title.length > 120)
      add('title', '场景标题不能为空，最长 120 字');

    const seatByIndex = new Map();
    const placed = [];
    for (let seat = 0; seat < players; seat++) {
      const index = map.generals[seat];
      if (!Number.isInteger(index)) {
        add('general-missing', `王城未放置：玩家 ${seat + 1}`, { seat });
        continue;
      }
      if (!inBounds(index, size)) {
        add('general-bounds', `玩家 ${seat + 1} 的王城越界：index ${index}`, { seat, index });
        continue;
      }
      if (seatByIndex.has(index)) {
        add('general-duplicate', `王城重叠：玩家 ${seatByIndex.get(index) + 1} 与玩家 ${seat + 1} 都在 (${coordinate(index, map.width).x}, ${coordinate(index, map.width).y})`, { index, seats: [seatByIndex.get(index), seat] });
      } else {
        seatByIndex.set(index, seat);
      }
      placed.push(index);
    }

    const objectSeen = new Map();
    for (const [index, seat] of seatByIndex) objectSeen.set(index, `玩家 ${seat + 1} 的王城`);
    const blockerSet = new Set();
    const readObjects = (list, key, label) => {
      for (const index of list) {
        if (!inBounds(index, size)) { add(`${key}-bounds`, `${label}越界：index ${index}`, { index }); continue; }
        const occupied = objectSeen.get(index);
        if (occupied) add('overlap', `地图对象重叠：${label} #${index} 与 ${occupied} 位于同一格`, { index });
        else objectSeen.set(index, `${label} #${index}`);
        if (key === 'mountains' || key === 'lookouts' || key === 'observatories') blockerSet.add(index);
      }
    };
    readObjects(map.mountains, 'mountains', '山地');
    readObjects(map.lookouts, 'lookouts', '瞭望塔');
    readObjects(map.observatories, 'observatories', '天文台');

    const citySeen = new Set();
    for (const city of map.cities) {
      if (!city || !Number.isInteger(city.index) || !Number.isInteger(city.armies)) {
        add('city-invalid', '城市必须包含整数 index 和 armies');
        continue;
      }
      if (!inBounds(city.index, size)) { add('city-bounds', `城市越界：index ${city.index}`, { index: city.index }); continue; }
      if (citySeen.has(city.index)) add('city-duplicate', `城市重复：index ${city.index}`, { index: city.index });
      citySeen.add(city.index);
      const occupied = objectSeen.get(city.index);
      if (occupied) add('overlap', `地图对象重叠：城市 #${city.index} 与 ${occupied} 位于同一格`, { index: city.index });
      else objectSeen.set(city.index, `城市 #${city.index}`);
      const minimum = map.mode === 'city-state' ? FREE_CITY_ARMIES : 0;
      if (city.armies < minimum || city.armies > MAX_CITY_ARMIES)
        add('city-armies', `城市 #${city.index} 守军必须是 ${minimum}-${MAX_CITY_ARMIES} 的整数，当前 ${city.armies}`, { index: city.index });
    }

    const groundSeen = new Map();
    for (const key of ['swamps', 'deserts']) {
      const label = GROUND_LABELS[key === 'swamps' ? 'swamp' : 'desert'];
      for (const index of map[key]) {
        if (!inBounds(index, size)) { add(`${key}-bounds`, `${label}越界：index ${index}`, { index }); continue; }
        if (groundSeen.has(index)) add('ground-overlap', `${label}与${groundSeen.get(index)}重叠：index ${index}`, { index });
        else groundSeen.set(index, label);
        const occupied = objectSeen.get(index);
        if (occupied && (occupied.startsWith('山地') || occupied.startsWith('瞭望塔') || occupied.startsWith('天文台')))
          add('ground-overlap', `${label}不能与${occupied.split(' #')[0]}重叠：index ${index}`, { index });
      }
    }

    const initialSeen = new Set();
    for (const tile of map.initialTiles) {
      if (!tile || !Number.isInteger(tile.index) || !Number.isInteger(tile.owner) || !Number.isInteger(tile.armies)) {
        add('initial-invalid', '初始格必须包含整数 index、owner 和 armies');
        continue;
      }
      if (!inBounds(tile.index, size)) { add('initial-bounds', `初始格越界：index ${tile.index}`, { index: tile.index }); continue; }
      if (initialSeen.has(tile.index)) add('initial-duplicate', `初始格重复：index ${tile.index}`, { index: tile.index });
      initialSeen.add(tile.index);
      if (tile.owner < 0 || tile.owner >= players)
        add('initial-owner', `初始格 #${tile.index} 的归属 ${tile.owner} 超出 0-${players - 1}`, { index: tile.index, owner: tile.owner });
      if (tile.armies < 0 || tile.armies > MAX_INITIAL_ARMIES)
        add('initial-armies', `初始格 #${tile.index} 兵力必须是 0-${MAX_INITIAL_ARMIES} 的整数，当前 ${tile.armies}`, { index: tile.index });
      if (blockerSet.has(tile.index))
        add('initial-blocked', `阻挡物不能藏初始兵力：index ${tile.index}`, { index: tile.index });
      const seat = seatByIndex.get(tile.index);
      if (seat !== undefined && tile.owner !== seat)
        add('general-owner', `王城归属不能改变：index ${tile.index} 属于玩家 ${seat + 1}，初始格却写玩家 ${tile.owner + 1}`, { index: tile.index });
    }

    if (map.mode !== 'standard') {
      const counts = [['lookouts', '瞭望塔'], ['observatories', '天文台'], ['swamps', '沼泽'], ['deserts', '沙漠']]
        .filter(([key]) => map[key].length)
        .map(([key, label]) => `${label} ${map[key].length}`);
      if (counts.length)
        add('mode-terrain', `规则 ${MODE_LABELS[map.mode] ?? map.mode} 不能与特殊地形同时使用（${counts.join('、')}）；切回标准规则或清除这些地形`);
    }

    for (const city of map.cities) {
      if (city?.armies !== FREE_CITY_ARMIES) continue;
      const tile = map.initialTiles.find((entry) => entry.index === city.index);
      if (tile && Number.isInteger(tile.owner) && tile.owner >= 0)
        warnings.push({ code: 'free-city-owned', message: `免费城 #${city.index} 当前由玩家 ${tile.owner + 1} 占有；City-State 的免费城通常保持中立`, index: city.index });
    }

    const reachabilitySafe = players >= MIN_PLAYERS && placed.length === players
      && !errors.some((error) => ['general-bounds', 'general-duplicate', 'size'].includes(error.code));
    if (reachabilitySafe) {
      const visited = new Uint8Array(size);
      const queue = [placed[0]];
      visited[placed[0]] = 1;
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const index = queue[cursor];
        const x = index % map.width, y = Math.floor(index / map.width);
        for (const next of [x > 0 ? index - 1 : -1, x < map.width - 1 ? index + 1 : -1,
          y > 0 ? index - map.width : -1, y < map.height - 1 ? index + map.width : -1]) {
          if (next < 0 || visited[next] || blockerSet.has(next)) continue;
          visited[next] = 1;
          queue.push(next);
        }
      }
      for (let seat = 0; seat < players; seat++) {
        const index = map.generals[seat];
        if (!visited[index]) {
          const from = coordinate(placed[0], map.width);
          const to = coordinate(index, map.width);
          add('reachability', `王城之间不可达：玩家 ${seat + 1} (${to.x},${to.y}) 无法到达玩家 1 (${from.x},${from.y})；移除阻挡或改放王城`, { seat, index });
        }
      }
    }

    const json = JSON.stringify(this.#draft);
    const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(json).length : json.length;
    if (bytes > MAX_SCENARIO_BYTES)
      add('scenario-size', `场景 JSON 为 ${bytes} 字节，超过服务器 512 KiB 上限`);

    return { ok: errors.length === 0, errors, warnings };
  }

  toScenario() {
    const result = this.validate();
    if (!result.ok) {
      throw new EditorChangeError('invalid-draft', `地图有 ${result.errors.length} 个错误，不能应用：${result.errors.map((error) => error.message).join('；')}`,
        { errors: result.errors, warnings: result.warnings });
    }
    const map = this.#draft.map;
    const ascending = (left, right) => left - right;
    const scenario = {
      version: 1,
      id: this.#draft.id,
      title: this.#draft.title.trim(),
      map: {
        width: map.width,
        height: map.height,
        generals: [...map.generals],
        ...(map.teams ? { teams: [...map.teams] } : {}),
        mountains: [...map.mountains].sort(ascending),
        cities: map.cities.map((city) => ({ index: city.index, armies: city.armies })).sort((left, right) => left.index - right.index),
        mode: map.mode,
      },
    };
    if (map.initialTiles.length) {
      scenario.map.initialTiles = map.initialTiles
        .map((tile) => ({ index: tile.index, owner: tile.owner, armies: tile.armies }))
        .sort((left, right) => left.index - right.index);
    }
    for (const key of ['lookouts', 'observatories', 'swamps', 'deserts'])
      if (map[key].length) scenario.map[key] = [...map[key]].sort(ascending);
    return scenario;
  }

  exportJSON() {
    return `${JSON.stringify(this.toScenario(), null, 2)}\n`;
  }

  #assertIndex(index) {
    if (!Number.isInteger(index)) throw new EditorChangeError('cell', '格子编号必须是整数');
  }

  #assertCell(index) {
    this.#assertIndex(index);
    if (!inBounds(index, this.width * this.height)) throw new EditorChangeError('cell', '格子编号超出地图范围');
  }

  #assertSeat(seat) {
    if (!Number.isSafeInteger(seat) || seat < 0 || seat >= this.players)
      throw new EditorChangeError('seat', `王城座位必须在 0-${this.players - 1} 之间`);
  }

  #blockerAt(index) {
    const map = this.#draft.map;
    return map.mountains.includes(index) || map.lookouts.includes(index) || map.observatories.includes(index);
  }

  #placeGeneralInto(seat, index) {
    const map = this.#draft.map;
    const ownerSeat = map.generals.indexOf(index);
    if (ownerSeat >= 0 && ownerSeat !== seat)
      throw new EditorChangeError('general-taken', `该格已有玩家 ${ownerSeat + 1} 的王城`);
    if (map.generals[seat] === index) return;
    const old = map.generals[seat];
    let carried = null;
    if (Number.isInteger(old)) {
      carried = map.initialTiles.find((tile) => tile.index === old) ?? null;
      map.initialTiles = map.initialTiles.filter((tile) => tile.index !== old);
      map.generals[seat] = null;
    }
    for (const key of ['mountains', 'lookouts', 'observatories']) map[key] = map[key].filter((value) => value !== index);
    map.cities = map.cities.filter((city) => city.index !== index);
    map.generals[seat] = index;
    const target = map.initialTiles.find((tile) => tile.index === index);
    if (target) target.owner = seat;
    else if (carried) map.initialTiles.push({ index, owner: seat, armies: carried.armies });
  }

  #fingerprint() {
    return JSON.stringify(this.#draft);
  }

  #pushHistory(before) {
    this.#history.push(before);
    if (this.#history.length > 100) this.#history.shift();
    this.#future = [];
  }

  #mutate(mutator) {
    const before = clone(this.#draft);
    let result;
    try {
      result = mutator();
    } catch (error) {
      this.#draft = before;
      throw error;
    }
    if (JSON.stringify(before) === JSON.stringify(this.#draft)) return result;
    if (this.#stroke) {
      if (!this.#stroke.before) this.#stroke.before = before;
    } else {
      this.#pushHistory(before);
    }
    this.#revision++;
    return result;
  }
}

function readIndexList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label}必须是数组`);
  return value.map((index) => {
    if (!Number.isSafeInteger(index)) throw new Error(`${label}只能包含整数 index`);
    return index;
  });
}

function readCities(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('cities 必须是数组');
  return value.map((city) => {
    if (!city || typeof city !== 'object' || !Number.isSafeInteger(city.index) || !Number.isSafeInteger(city.armies))
      throw new Error('城市必须包含整数 index 和 armies');
    return { index: city.index, armies: city.armies };
  });
}

function readInitialTiles(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('initialTiles 必须是数组');
  return value.map((tile) => {
    if (!tile || typeof tile !== 'object'
      || !Number.isSafeInteger(tile.index) || !Number.isSafeInteger(tile.owner) || !Number.isSafeInteger(tile.armies))
      throw new Error('初始格必须包含整数 index、owner 和 armies');
    return { index: tile.index, owner: tile.owner, armies: tile.armies };
  });
}

export function createEmptyDraft({ players = MIN_PLAYERS, width = 15, height = 15, mode = 'standard', id = 'custom-map', title = '自定义地图' } = {}) {
  if (!Number.isSafeInteger(players) || players < MIN_PLAYERS || players > MAX_PLAYERS)
    throw new Error(`players must be ${MIN_PLAYERS}-${MAX_PLAYERS}`);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < MIN_MAP_SIZE || height < MIN_MAP_SIZE || width > MAX_MAP_SIZE || height > MAX_MAP_SIZE)
    throw new Error(`map width/height must be ${MIN_MAP_SIZE}-${MAX_MAP_SIZE}`);
  if (width * height > MAX_CELLS) throw new Error(`map cannot exceed ${MAX_CELLS} cells`);
  if (!RULE_MODES.includes(mode)) throw new Error('unsupported rule mode');
  return new EditorModel({
    version: 1,
    id,
    title,
    map: {
      width, height,
      generals: Array.from({ length: players }, () => null),
      mountains: [], cities: [], initialTiles: [], mode,
      lookouts: [], observatories: [], swamps: [], deserts: [],
    },
  });
}

export function loadEditorScenario(scenario) {
  if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario))
    throw new Error('场景必须是 JSON 对象');
  if (scenario.version !== 1) throw new Error('场景 version 必须为 1');
  const map = scenario.map;
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('场景缺少 map 对象');
  if (!Number.isSafeInteger(map.width) || !Number.isSafeInteger(map.height)
    || map.width < MIN_MAP_SIZE || map.height < MIN_MAP_SIZE || map.width > MAX_MAP_SIZE || map.height > MAX_MAP_SIZE)
    throw new Error(`地图宽高必须是 ${MIN_MAP_SIZE}-${MAX_MAP_SIZE} 的整数`);
  if (map.width * map.height > MAX_CELLS) throw new Error(`地图不能超过 ${MAX_CELLS} 格`);
  for (const key of ['modifiers', 'tunnels', 'strongholds', 'lights'])
    if (map[key] != null) throw new Error(`不支持地图字段 ${key}`);
  if (!Array.isArray(map.generals)) throw new Error('地图缺少 generals 数组');
  if (map.generals.length < MIN_PLAYERS || map.generals.length > MAX_PLAYERS)
    throw new Error(`地图必须包含 ${MIN_PLAYERS}-${MAX_PLAYERS} 个王城`);
  if (map.teams != null && (!Array.isArray(map.teams) || map.teams.length !== map.generals.length || map.teams.some(team => !Number.isSafeInteger(team) || team < 0 || team > 31) || new Set(map.teams).size < 2)) throw new Error('分队必须与席位一一对应且至少有两个对立队伍');
  const generals = map.generals.map((index) => {
    if (index === null) return null;
    if (!Number.isSafeInteger(index)) throw new Error('generals 只能包含整数 index 或 null');
    return index;
  });
  const mode = map.mode ?? 'standard';
  if (!RULE_MODES.includes(mode)) throw new Error('不支持的规则模式');
  return new EditorModel({
    version: 1,
    id: typeof scenario.id === 'string' ? scenario.id : 'imported-map',
    title: typeof scenario.title === 'string' ? scenario.title : '导入地图',
    map: {
      width: map.width,
      height: map.height,
      generals,
      ...(map.teams ? { teams: [...map.teams] } : {}),
      mountains: readIndexList(map.mountains, 'mountains'),
      cities: readCities(map.cities),
      initialTiles: readInitialTiles(map.initialTiles),
      mode,
      lookouts: readIndexList(map.lookouts, 'lookouts'),
      observatories: readIndexList(map.observatories, 'observatories'),
      swamps: readIndexList(map.swamps, 'swamps'),
      deserts: readIndexList(map.deserts, 'deserts'),
    },
  });
}

export function parseEditorScenario(text) {
  if (typeof text !== 'string') throw new Error('场景 JSON 必须是文本');
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 解析失败：${error.message}`);
  }
  return loadEditorScenario(value);
}

export function createEditorModel({ scenario = null, players, width, height, mode, id, title } = {}) {
  if (scenario) return loadEditorScenario(scenario);
  return createEmptyDraft({ players, width, height, mode, id, title });
}
