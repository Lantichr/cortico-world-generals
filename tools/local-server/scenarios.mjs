/** Fixed layouts, rules and starting armies for local regression games. */
import { createHash } from 'node:crypto';
import { normalizeMapSpec } from './referee-adapter.mjs';

export const MAX_SCENARIO_BYTES = 512 * 1024;

export function normalizeScenario(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) throw new Error('scenario version must be 1');
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.id)) throw new Error('scenario id is invalid');
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 120) throw new Error('scenario title is invalid');
  const players = value.map?.generals?.length;
  if (!Number.isSafeInteger(players) || players < 2 || players > 32) throw new Error('scenario requires 2-32 generals');
  const map = normalizeMapSpec(value.map, players);
  return { version: 1, id: value.id, title: value.title.trim(), map };
}

export function scenarioSummary(scenario) {
  if (!scenario) return null;
  return { id: scenario.id, title: scenario.title,
    hash: createHash('sha256').update(JSON.stringify(scenario)).digest('hex') };
}

const presets = [
  { version: 1, id: 'gather-choke', title: '关口集兵', map: {
    width: 9, height: 9, generals: [10, 70], mountains: [4, 13, 22, 31, 49, 58, 67, 76],
    cities: [{ index: 28, armies: 20 }, { index: 52, armies: 20 }],
    initialTiles: [{ index: 10, owner: 0, armies: 10 }, { index: 11, owner: 0, armies: 40 }, { index: 19, owner: 0, armies: 20 },
      { index: 70, owner: 1, armies: 10 }, { index: 69, owner: 1, armies: 40 }, { index: 61, owner: 1, armies: 20 }],
  } },
  { version: 1, id: 'city-general-return', title: '王城与相邻城市往返回归', map: {
    width: 9, height: 9, generals: [10, 70], mountains: [], cities: [{ index: 11, armies: 0 }],
    initialTiles: [{ index: 10, owner: 0, armies: 12 }, { index: 11, owner: 0, armies: 80 },
      { index: 29, owner: 1, armies: 30 }, { index: 70, owner: 1, armies: 15 }],
  } },
  { version: 1, id: 'city-assault', title: '夺城与持续补兵', map: {
    width: 11, height: 9, generals: [12, 86], mountains: [27, 38, 60, 71], cities: [{ index: 15, armies: 40 }, { index: 83, armies: 40 }],
    initialTiles: [{ index: 12, owner: 0, armies: 15 }, { index: 13, owner: 0, armies: 25 }, { index: 23, owner: 0, armies: 35 },
      { index: 86, owner: 1, armies: 15 }, { index: 85, owner: 1, armies: 25 }, { index: 75, owner: 1, armies: 35 }],
  } },
];
for (const mode of ['city-state', 'leapfrog', 'defection']) {
  presets.push({ version: 1, id: `rules-${mode}`, title: `规则测试 · ${mode}`, map: {
    width: 11, height: 9, generals: [12, 86], mountains: [], mode,
    cities: [{ index: 13, armies: mode === 'city-state' ? -1 : 20 }, { index: 85, armies: mode === 'city-state' ? -1 : 20 }],
    initialTiles: [{ index: 12, owner: 0, armies: 30 }, { index: 86, owner: 1, armies: 30 },
      { index: 47, owner: 0, armies: 40 }, { index: 48, owner: 1, armies: 25 }],
  } });
}
presets.push({ version: 1, id: 'rules-terrain', title: '特殊地形 · 视野与损耗', map: {
  width: 15, height: 9, generals: [16, 118], mountains: [58, 76], cities: [{ index: 46, armies: 0 }, { index: 88, armies: 0 }],
  lookouts: [33, 101], observatories: [52, 82], swamps: [47, 87], deserts: [48, 86],
  initialTiles: [{ index: 16, owner: 0, armies: 30 }, { index: 118, owner: 1, armies: 30 },
    { index: 32, owner: 0, armies: 20 }, { index: 102, owner: 1, armies: 20 },
    { index: 51, owner: 0, armies: 10 }, { index: 83, owner: 1, armies: 10 },
    { index: 47, owner: 0, armies: 5 }, { index: 87, owner: 1, armies: 5 },
    { index: 48, owner: 0, armies: 5 }, { index: 86, owner: 1, armies: 5 }],
} });
for (let index = 0; index < presets.length; index++) presets[index] = normalizeScenario(presets[index]);

export function scenarioPresets() {
  return presets.map((scenario) => ({ ...scenarioSummary(scenario), players: scenario.map.generals.length,
    width: scenario.map.width, height: scenario.map.height }));
}

export function presetScenario(id) {
  const scenario = presets.find((entry) => entry.id === id);
  if (!scenario) throw new Error('unknown scenario preset');
  return structuredClone(scenario);
}
