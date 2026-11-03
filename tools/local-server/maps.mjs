/** Rectangular standard maps; square maps retain the benchmark generator. */
import { generateMap, rng } from './referee/maps.mjs';

export const MIN_MAP_SIDE = 8;
export const MAX_MAP_SIDE = 64;

function generateStandardMap(seed, width, height, players) {
  if (width === height) return generateMap(seed, width, players, 'standard');
  const random = rng(seed);
  const size = width * height;
  const mirrorX = (index) => Math.floor(index / width) * width + width - 1 - index % width;
  const mirrorY = (index) => (height - 1 - Math.floor(index / width)) * width + index % width;
  const orbit = (index) => [...new Set(players === 4
    ? [index, mirrorX(index), size - 1 - index, mirrorY(index)]
    : [index, size - 1 - index])];
  const generals = orbit(2 * width + 2);
  const protectedTiles = new Set();
  for (const general of generals) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) protectedTiles.add(general + dy * width + dx);
    }
  }
  const adjacent = (index) => [index % width > 0 ? index - 1 : -1, index % width < width - 1 ? index + 1 : -1,
    index >= width ? index - width : -1, index < size - width ? index + width : -1].filter((value) => value >= 0);
  const mountains = new Set();
  function connected() {
    const seen = new Set([generals[0]]);
    const queue = [generals[0]];
    for (const index of queue) {
      for (const next of adjacent(index)) {
        if (!mountains.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return seen.size === size - mountains.size;
  }
  for (let index = 0; index < size; index++) {
    const group = orbit(index);
    if (index !== Math.min(...group) || group.some((tile) => protectedTiles.has(tile)) || random() >= .13) continue;
    group.forEach((tile) => mountains.add(tile));
    if (!connected()) group.forEach((tile) => mountains.delete(tile));
  }
  const candidates = Array.from({ length: size }, (_, index) => index)
    .filter((index) => index === Math.min(...orbit(index)) && !orbit(index).some((tile) => protectedTiles.has(tile) || mountains.has(tile)));
  for (let index = candidates.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [candidates[index], candidates[other]] = [candidates[other], candidates[index]];
  }
  const cities = [];
  for (const index of candidates.slice(0, players === 4 ? 3 : 4)) {
    const armies = 40 + Math.floor(random() * 11);
    for (const tile of orbit(index)) cities.push({ index: tile, armies });
  }
  return { id: `local-rect-v1-${players}p-${width}x${height}-${seed}`, seed, width, height, generals,
    mountains: [...mountains].sort((a, b) => a - b), cities: cities.sort((a, b) => a.index - b.index), mode: 'standard' };
}

/** Rule generation preserves each base map's seat symmetry and passable connectivity. */
export function generateLocalMap(seed, width, height, players, mode = 'standard', terrain = []) {
  const map = generateStandardMap(seed, width, height, players);
  if (mode === 'standard' && !terrain.length) return map;
  map.mode = mode;
  map.id += `-${mode}-${terrain.join('-')}`;
  const size = width * height;
  const orbit = index => {
    if (players === 2) return [...new Set([index, size - 1 - index])];
    if (width === height) {
      const rotate = i => (i % width) * width + width - 1 - Math.floor(i / width);
      return [...new Set([index, rotate(index), rotate(rotate(index)), rotate(rotate(rotate(index)))])];
    }
    const x = index % width, y = Math.floor(index / width);
    return [...new Set([index, y * width + width - 1 - x, size - 1 - index, (height - 1 - y) * width + x])];
  };
  if (mode === 'city-state') {
    for (const index of orbit(map.generals[0] + 1)) map.cities.push({ index, armies: -1 });
    map.cities.sort((a, b) => a.index - b.index);
  }
  const used = new Set([...map.generals, ...map.cities.map(c => c.index)]);
  const safe = index => !used.has(index) && map.generals.every(g =>
    Math.max(Math.abs(index % width - g % width), Math.abs(Math.floor(index / width) - Math.floor(g / width))) > 1);
  for (const kind of terrain) {
    const obstacle = kind === 'lookouts' || kind === 'observatories';
    const candidates = obstacle ? map.mountains : Array.from({ length: size }, (_, i) => i).filter(i => !map.mountains.includes(i));
    const root = candidates.find(i => orbit(i).every(tile => safe(tile) && candidates.includes(tile)));
    if (root === undefined) throw new Error(`map has no symmetric space for ${kind}; change seed or size`);
    map[kind] = orbit(root).sort((a, b) => a - b);
    map[kind].forEach(i => used.add(i));
    if (obstacle) map.mountains = map.mountains.filter(i => !map[kind].includes(i));
  }
  return map;
}

/** Deterministic non-benchmark layouts for player counts outside the frozen 2/4 generator. */
export function generateMultiMap(seed, width, height, players, mode = 'standard', terrain = []) {
  if (!Number.isSafeInteger(players) || players < 2) throw new Error('players must be an integer >= 2');
  const size = width * height, random = rng(seed);
  const candidates = Array.from({ length: size }, (_, index) => index);
  for (let index = candidates.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [candidates[index], candidates[other]] = [candidates[other], candidates[index]];
  }
  const generals = [];
  for (const index of candidates) {
    if (generals.length >= players) break;
    const x = index % width, y = Math.floor(index / width);
    if (generals.some((tile) => Math.abs(tile % width - x) + Math.abs(Math.floor(tile / width) - y) < 2)) continue;
    generals.push(index);
  }
  if (generals.length !== players) throw new Error(`map ${width}x${height} cannot place ${players} generals`);
  const protectedTiles = new Set();
  for (const general of generals) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = general % width + dx, y = Math.floor(general / width) + dy;
    if (x >= 0 && x < width && y >= 0 && y < height) protectedTiles.add(y * width + x);
  }
  const adjacent = (index) => [index % width ? index - 1 : -1, index % width < width - 1 ? index + 1 : -1,
    index >= width ? index - width : -1, index < size - width ? index + width : -1].filter((tile) => tile >= 0);
  const connected = (mountains) => {
    const seen = new Set([generals[0]]), queue = [generals[0]];
    for (const tile of queue) for (const next of adjacent(tile))
      if (!mountains.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
    return seen.size === size - mountains.size;
  };
  const mountains = new Set();
  for (const index of candidates) {
    if (protectedTiles.has(index) || random() >= 0.1) continue;
    mountains.add(index);
    if (!connected(mountains)) mountains.delete(index);
  }
  const cities = [];
  for (const index of candidates) {
    if (cities.length >= Math.max(2, Math.ceil(players / 2))) break;
    if (protectedTiles.has(index) || mountains.has(index)) continue;
    cities.push({ index, armies: 30 + Math.floor(random() * 21) });
  }
  const used = new Set([...generals, ...mountains, ...cities.map((city) => city.index)]);
  const lookouts = [], observatories = [], swamps = [], deserts = [];
  const pick = (target, count) => {
    for (const index of candidates) {
      if (target.length >= count) break;
      if (used.has(index) || protectedTiles.has(index)) continue;
      target.push(index); used.add(index);
    }
  };
  if (mode === 'city-state') {
    for (const general of generals) {
      const free = adjacent(general).find((index) => !used.has(index));
      if (free === undefined) throw new Error('city-state requires an adjacent free tile for every general');
      cities.push({ index: free, armies: -1 }); used.add(free);
    }
  }
  if (mode === 'standard') {
    pick(lookouts, terrain.includes('lookouts') ? players : 0);
    pick(observatories, terrain.includes('observatories') ? players : 0);
    pick(swamps, terrain.includes('swamps') ? players : 0);
    pick(deserts, terrain.includes('deserts') ? players : 0);
  }
  return { id: `local-${players}p-${width}x${height}-${seed}-${mode}`, seed, width, height,
    generals: generals.sort((left, right) => left - right), mountains: [...mountains].sort((left, right) => left - right),
    cities: cities.sort((left, right) => left.index - right.index), mode,
    ...(lookouts.length ? { lookouts } : {}), ...(observatories.length ? { observatories } : {}),
    ...(swamps.length ? { swamps } : {}), ...(deserts.length ? { deserts } : {}) };
}
