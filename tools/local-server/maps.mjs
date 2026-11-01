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
