import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EditorChangeError, GROUND_LABELS, MAX_PLAYERS, MODE_LABELS, OWNER_PALETTE, RULE_MODES,
  createEditorModel, createEmptyDraft, loadEditorScenario, matchKindForPlayers, ownerColor,
  parseEditorScenario,
} from '../public/editor-model.mjs';
import { normalizeScenario, presetScenario } from '../scenarios.mjs';
import { Referee } from '../referee-adapter.mjs';

function completeDraft(options = {}) {
  const model = createEmptyDraft({ players: 2, width: 9, height: 9, id: 'editor-test', title: '编辑测试', ...options });
  if (model.players >= 2) {
    model.placeGeneral(0, 10);
    model.placeGeneral(1, 70);
  }
  return model;
}

function mapFields(scenario, fields) {
  return Object.fromEntries(fields.map((field) => [field, scenario.map[field]]));
}

test('empty drafts start incomplete, expose duel/FFA by seat count and enforce 2-32 seats and 64x64 cells', () => {
  const model = createEmptyDraft({ players: 2, width: 15, height: 15 });
  assert.equal(model.players, 2);
  assert.equal(model.matchKind, 'duel');
  assert.deepEqual(model.getDraft().map.generals, [null, null]);
  assert.deepEqual(model.validate().errors.map((error) => error.code), ['general-missing', 'general-missing']);
  assert.equal(createEmptyDraft({ players: 3 }).matchKind, 'ffa');
  assert.equal(matchKindForPlayers(2), 'duel');
  assert.equal(matchKindForPlayers(3), 'ffa');
  assert.equal(matchKindForPlayers(32), 'ffa');
  assert.equal(matchKindForPlayers(100), 'ffa', 'the pure classifier has no engine cap');
  assert.throws(() => createEmptyDraft({ players: 1 }), /players must be 2-32/);
  assert.throws(() => createEmptyDraft({ players: 33 }), /players must be 2-32/);
  assert.throws(() => createEmptyDraft({ width: 65, height: 8 }), /width\/height must be 2-64/);
  const max = createEmptyDraft({ width: 64, height: 64 });
  assert.equal(max.width * max.height, 4096);
  assert.equal(max.validate().errors.some((error) => error.code === 'size'), false);
  const many = createEmptyDraft({ players: 32, width: 8, height: 8, id: 'many-player', title: '32 人' });
  for (let seat = 0; seat < 32; seat++) many.placeGeneral(seat, seat);
  const manyScenario = many.toScenario();
  assert.equal(manyScenario.map.generals.length, 32);
  assert.doesNotThrow(() => normalizeScenario(manyScenario));
});

test('placing seats, cities, ownership and armies exports a scenario normalizeScenario and Referee accept', () => {
  const model = completeDraft();
  assert.equal(model.validate().ok, true);
  model.setTerrain(30, 'city');
  model.setCityArmies(30, 25);
  model.setOwner(30, 0);
  model.setInitialArmies(30, 40);
  model.setOwner(11, 0);
  model.setInitialArmies(11, 7);
  model.setInitialArmies(10, 12);
  const scenario = model.toScenario();
  assert.doesNotThrow(() => normalizeScenario(scenario));
  assert.deepEqual(scenario.map.cities, [{ index: 30, armies: 25 }]);
  assert.deepEqual(scenario.map.initialTiles, [
    { index: 10, owner: 0, armies: 12 },
    { index: 11, owner: 0, armies: 7 },
    { index: 30, owner: 0, armies: 40 },
  ]);
  const referee = new Referee(scenario.map);
  const observation = referee.observe(0);
  assert.equal(observation.armies[10], 12);
  assert.equal(observation.armies[30], 40);
  assert.equal(observation.cities.includes(30), true);
  const parsed = parseEditorScenario(model.exportJSON());
  assert.deepEqual(parsed.toScenario(), scenario);
});

test('loading a fixed scenario preserves city garrisons and initialTiles ownership after unrelated edits', () => {
  const original = presetScenario('city-general-return');
  const model = loadEditorScenario(original);
  const fields = ['width', 'height', 'generals', 'mountains', 'cities', 'initialTiles', 'mode'];
  assert.deepEqual(mapFields(model.getDraft(), fields), mapFields(original, fields));
  model.setTerrain(0, 'mountain');
  model.setTerrain(0, 'flat');
  model.setTerrain(5, 'flat');
  const exported = model.toScenario();
  const normalized = normalizeScenario(exported);
  assert.deepEqual(mapFields(normalized, fields), mapFields(original, fields));
  assert.deepEqual(normalized.map.cities, [{ index: 11, armies: 0 }]);
  assert.equal(normalized.map.initialTiles.find((tile) => tile.index === 11).armies, 80);
  assert.equal(normalized.map.initialTiles.find((tile) => tile.index === 11).owner, 0);
  assert.doesNotThrow(() => new Referee(exported.map));
});

test('resize remaps every object by x/y instead of truncating the flat array', () => {
  const model = createEmptyDraft({ players: 2, width: 5, height: 5, id: 'resize-map', title: '尺寸' });
  model.placeGeneral(0, 0);
  model.placeGeneral(1, 24);
  model.setTerrain(6, 'city');
  model.setCityArmies(6, 11);
  model.setOwner(6, 0);
  model.setInitialArmies(6, 9);
  model.setTerrain(7, 'swamp');
  model.setTerrain(8, 'desert');
  model.resize(10, 5);
  const draft = model.getDraft();
  assert.equal(draft.map.width, 10);
  assert.deepEqual(draft.map.generals, [0, 44]);
  assert.deepEqual(draft.map.cities, [{ index: 11, armies: 11 }]);
  assert.deepEqual(draft.map.initialTiles, [{ index: 11, owner: 0, armies: 9 }]);
  assert.deepEqual(draft.map.swamps, [12]);
  assert.deepEqual(draft.map.deserts, [13]);
  assert.equal(draft.map.cities[0].index, 1 * 10 + 1);
  model.resize(5, 5);
  assert.deepEqual(model.getDraft().map.generals, [0, 24]);
  assert.deepEqual(model.getDraft().map.swamps, [7]);
});

test('shrinking refuses out-of-bounds objects unless removal is confirmed, then keeps survivors aligned', () => {
  const model = createEmptyDraft({ players: 2, width: 6, height: 6, id: 'shrink-map', title: '缩小' });
  model.placeGeneral(0, 0);
  model.placeGeneral(1, 35);
  model.setTerrain(7, 'city');
  model.setCityArmies(7, 3);
  model.setOwner(7, 0);
  model.setInitialArmies(7, 8);
  model.setTerrain(8, 'swamp');
  const before = model.getDraft();
  assert.throws(() => model.resize(4, 4), (error) => {
    assert.ok(error instanceof EditorChangeError);
    assert.equal(error.code, 'resize-removal');
    assert.ok(error.details.removals.some((removal) => removal.kind === 'general' && removal.seat === 1));
    return true;
  });
  assert.deepEqual(model.getDraft(), before, 'the refused resize must not mutate the draft');
  const result = model.resize(4, 4, { force: true });
  assert.equal(result.removed.some((removal) => removal.kind === 'general' && removal.seat === 1), true);
  const draft = model.getDraft();
  assert.equal(draft.map.width, 4);
  assert.deepEqual(draft.map.generals, [0, null]);
  assert.deepEqual(draft.map.cities, [{ index: 5, armies: 3 }]);
  assert.deepEqual(draft.map.initialTiles, [{ index: 5, owner: 0, armies: 8 }]);
  assert.deepEqual(draft.map.swamps, [6]);
  assert.equal(model.validate().errors.some((error) => error.code === 'general-missing'), true);
});

test('reducing seats reports and then removes only the retired generals and their initial tiles', () => {
  const model = createEmptyDraft({ players: 4, width: 5, height: 5, id: 'seats-map', title: '人数' });
  model.placeGeneral(0, 0);
  model.placeGeneral(1, 4);
  model.placeGeneral(2, 20);
  model.placeGeneral(3, 24);
  model.setTerrain(12, 'city');
  model.setOwner(12, 2);
  model.setInitialArmies(12, 30);
  model.setOwner(3, 1);
  model.setInitialArmies(3, 6);
  model.setOwner(21, 3);
  model.setInitialArmies(21, 9);
  assert.throws(() => model.setPlayers(2), (error) => {
    assert.equal(error.code, 'players-removal');
    assert.deepEqual(error.details.removals.map((removal) => removal.kind), ['general', 'general', 'initialTile', 'initialTile']);
    return true;
  });
  assert.equal(model.players, 4);
  const result = model.setPlayers(2, { force: true });
  assert.equal(result.removed.length, 4);
  assert.equal(model.players, 2);
  assert.deepEqual(model.getDraft().map.generals, [0, 4]);
  assert.deepEqual(model.getDraft().map.initialTiles, [{ index: 3, owner: 1, armies: 6 }]);
  assert.deepEqual(model.getDraft().map.cities, [{ index: 12, armies: 0 }]);
  model.setPlayers(3);
  assert.deepEqual(model.getDraft().map.generals, [0, 4, null]);
  assert.equal(model.validate().errors.some((error) => error.message.includes('玩家 3')), true);
  const thirtyTwo = createEmptyDraft({ players: MAX_PLAYERS, width: 8, height: 8 });
  for (let seat = 0; seat < MAX_PLAYERS; seat++) thirtyTwo.placeGeneral(seat, seat);
  assert.equal(thirtyTwo.players, 32);
  assert.throws(() => thirtyTwo.setPlayers(33), /2-32/);
});

test('undo/redo treats a pointer stroke as one step and dirty tracks the last applied content', () => {
  const model = completeDraft();
  model.markApplied();
  assert.equal(model.dirty, false);
  model.setTerrain(1, 'mountain');
  assert.equal(model.dirty, true);
  assert.equal(model.undo(), true);
  assert.equal(model.dirty, false, 'undo back to the applied content is clean');
  assert.equal(model.redo(), true);
  assert.equal(model.dirty, true);
  assert.equal(model.undo(), true);
  model.beginStroke();
  const beforeStroke = model.getDraft().map;
  model.setTerrain(1, 'mountain');
  model.setTerrain(2, 'swamp');
  model.setTerrain(3, 'desert');
  model.endStroke();
  assert.deepEqual(model.getDraft().map.mountains, [1]);
  assert.deepEqual(model.getDraft().map.swamps, [2]);
  assert.deepEqual(model.getDraft().map.deserts, [3]);
  assert.equal(model.undo(), true);
  assert.deepEqual(model.getDraft().map, beforeStroke, 'a stroke is one undo step');
  assert.equal(model.redo(), true);
  assert.deepEqual(model.getDraft().map.mountains, [1]);
  assert.deepEqual(model.getDraft().map.swamps, [2]);
});

test('validation names missing seats, overlaps, owner ranges, army ranges and blocked starting troops', () => {
  const missing = createEmptyDraft({ players: 2, width: 5, height: 5 });
  assert.equal(missing.validate().errors[0].message, '王城未放置：玩家 1');

  const duplicate = completeDraft();
  assert.throws(() => duplicate.placeGeneral(1, 10), (error) => {
    assert.equal(error.code, 'general-taken');
    return true;
  });

  const base = presetScenario('city-general-return');
  const generalOwner = structuredClone(base);
  generalOwner.map.initialTiles = generalOwner.map.initialTiles.map((tile) =>
    tile.index === 10 ? { ...tile, owner: 1 } : tile);
  assert.equal(loadEditorScenario(generalOwner).validate().errors.some((error) => error.code === 'general-owner'), true);

  const blocked = structuredClone(base);
  blocked.map.mountains = [4];
  blocked.map.initialTiles.push({ index: 4, owner: 0, armies: 4 });
  assert.equal(loadEditorScenario(blocked).validate().errors.some((error) => error.code === 'initial-blocked'), true);

  const ownerRange = structuredClone(base);
  ownerRange.map.initialTiles = [{ index: 11, owner: 5, armies: 1 }];
  assert.equal(loadEditorScenario(ownerRange).validate().errors.some((error) => error.code === 'initial-owner'), true);

  const armies = structuredClone(base);
  armies.map.cities = [{ index: 11, armies: -1 }];
  assert.equal(loadEditorScenario(armies).validate().errors.some((error) => error.code === 'city-armies'), true);
  armies.map.initialTiles = [{ index: 11, owner: 0, armies: -3 }];
  assert.equal(loadEditorScenario(armies).validate().errors.some((error) => error.code === 'initial-armies'), true);

  const model = completeDraft();
  model.setTerrain(30, 'city');
  assert.throws(() => model.setCityArmies(30, 10_001), /0-10000/);
  assert.throws(() => model.setCityArmies(30, -1), /0-10000/);
  assert.throws(() => model.setInitialArmies(10, 1_000_001), /0-1000000/);
  assert.throws(() => model.setInitialArmies(10, 1.5), /整数/);
  assert.throws(() => model.setInitialArmies(30, 1), /中立格/);
  assert.throws(() => model.setOwner(30, 2), /0-1/);
  assert.throws(() => model.setTerrain(10, 'city'), /该格是王城/);
  assert.throws(() => model.placeGeneral(0, 999), /超出地图范围/);
  assert.throws(() => model.setOwner(999, 0), /超出地图范围/);
  assert.throws(() => model.setInitialArmies(999, 1), /超出地图范围/);

  const tinyMap = { version: 1, id: 'overlap', title: '重叠', map: { width: 5, height: 5, generals: [0, 24], mountains: [], cities: [], mode: 'standard' } };
  const duplicateGenerals = structuredClone(tinyMap);
  duplicateGenerals.map.generals = [0, 0];
  assert.equal(loadEditorScenario(duplicateGenerals).validate().errors.some((error) => error.code === 'general-duplicate'), true);
  const duplicateMountain = structuredClone(tinyMap);
  duplicateMountain.map.mountains = [4, 4];
  assert.equal(loadEditorScenario(duplicateMountain).validate().errors.some((error) => error.code === 'overlap'), true);
  const cityOnGeneral = structuredClone(tinyMap);
  cityOnGeneral.map.cities = [{ index: 0, armies: 0 }];
  assert.equal(loadEditorScenario(cityOnGeneral).validate().errors.some((error) => error.code === 'overlap'), true);
  const groundOnMountain = structuredClone(tinyMap);
  groundOnMountain.map.mountains = [4];
  groundOnMountain.map.swamps = [4];
  assert.equal(loadEditorScenario(groundOnMountain).validate().errors.some((error) => error.code === 'ground-overlap'), true);
  const duplicateInitial = structuredClone(tinyMap);
  duplicateInitial.map.initialTiles = [{ index: 1, owner: 0, armies: 1 }, { index: 1, owner: 0, armies: 2 }];
  assert.equal(loadEditorScenario(duplicateInitial).validate().errors.some((error) => error.code === 'initial-duplicate'), true);
});

test('mode switches retain special terrain and report the incompatibility instead of deleting it', () => {
  const model = loadEditorScenario(presetScenario('rules-terrain'));
  assert.equal(model.toScenario().map.lookouts.length, 2);
  model.setMode('leapfrog');
  const errors = model.validate().errors;
  const conflict = errors.find((error) => error.code === 'mode-terrain');
  assert.ok(conflict);
  assert.match(conflict.message, /Leapfrog/);
  assert.match(conflict.message, /瞭望塔 2/);
  assert.deepEqual(model.getDraft().map.lookouts, [33, 101], 'switching mode must not delete terrain');
  assert.throws(() => model.toScenario(), (error) => error.code === 'invalid-draft');
  model.setMode('standard');
  assert.equal(model.validate().ok, true);
  const terrainScenario = model.toScenario();
  assert.doesNotThrow(() => normalizeScenario(terrainScenario));
  assert.doesNotThrow(() => new Referee(terrainScenario.map));
  const count = model.clearSpecialTerrain();
  assert.equal(count, 8);
  assert.deepEqual(model.getDraft().map.lookouts, []);
});

test('City-State free cities accept -1 only in City-State and default new cities accordingly', () => {
  const model = createEmptyDraft({ players: 2, width: 9, height: 9, mode: 'city-state', id: 'free-city', title: '免费城' });
  model.placeGeneral(0, 10);
  model.placeGeneral(1, 70);
  model.setTerrain(30, 'city');
  assert.equal(model.getCell(30).cityArmies, -1);
  assert.equal(model.validate().ok, true);
  const scenario = model.toScenario();
  assert.deepEqual(scenario.map.cities, [{ index: 30, armies: -1 }]);
  assert.doesNotThrow(() => normalizeScenario(scenario));
  model.setMode('standard');
  assert.equal(model.validate().errors.some((error) => error.code === 'city-armies'), true);
  model.setCityArmies(30, 0);
  assert.equal(model.validate().ok, true);
  model.setOwner(30, 0);
  model.setInitialArmies(30, 40);
  assert.equal(model.getCell(30).cityArmies, 0);
  assert.equal(model.getCell(30).initialArmies, 40);
  assert.equal(model.validate().ok, true);
});

test('ground overlays on cities/generals are preserved and exportable, while blockers reject ownership and troops', () => {
  const model = completeDraft();
  model.setTerrain(30, 'city');
  model.setTerrain(30, 'swamp');
  assert.equal(model.getCell(30).surface, 'city');
  assert.equal(model.getCell(30).ground, 'swamp');
  assert.equal(model.validate().ok, true);
  assert.deepEqual(model.toScenario().map.swamps, [30]);
  model.setTerrain(30, 'mountain');
  assert.equal(model.getCell(30).surface, 'mountain');
  assert.equal(model.getCell(30).ground, null);
  assert.throws(() => model.setOwner(30, 0), /不能有玩家归属/);
  assert.throws(() => model.setInitialArmies(30, 1), /阻挡物/);
  model.setTerrain(30, 'flat');
  assert.equal(model.validate().ok, true);
});

test('moving a seat keeps its starting army and clearing a cell erases ownership', () => {
  const model = completeDraft();
  model.setInitialArmies(10, 55);
  model.placeGeneral(0, 11);
  assert.equal(model.getCell(10).surface, 'flat');
  assert.equal(model.getCell(10).initialArmies, null);
  assert.equal(model.getCell(11).surface, 'general');
  assert.equal(model.getCell(11).initialArmies, 55);
  model.setOwner(11, 0);
  model.setInitialArmies(11, 20);
  model.setTerrain(11, 'erase');
  assert.equal(model.getCell(11).surface, 'flat');
  assert.equal(model.getCell(11).owner, null);
  assert.equal(model.getCell(11).initialArmies, null);
  assert.equal(model.validate().errors.some((error) => error.code === 'general-missing'), true);
});

test('reachability is checked between final generals with a specific error', () => {
  const model = createEmptyDraft({ players: 2, width: 5, height: 5, id: 'reach-map', title: '可达' });
  model.placeGeneral(0, 0);
  model.placeGeneral(1, 24);
  for (let y = 0; y < 5; y++) model.setTerrain(y * 5 + 2, 'mountain');
  const conflict = model.validate().errors.find((error) => error.code === 'reachability');
  assert.ok(conflict);
  assert.match(conflict.message, /王城之间不可达/);
  assert.match(conflict.message, /玩家 2/);
  model.setTerrain(2 * 5 + 2, 'flat');
  assert.equal(model.validate().ok, true);
});

test('import/export accepts 2x2 through 64x64 scenarios and rejects unsupported shapes', () => {
  const tiny = {
    version: 1, id: 'tiny', title: '2x2',
    map: { width: 2, height: 2, generals: [0, 3], mountains: [], cities: [], mode: 'standard' },
  };
  const tinyModel = loadEditorScenario(tiny);
  assert.equal(tinyModel.validate().ok, true);
  assert.doesNotThrow(() => normalizeScenario(tinyModel.toScenario()));
  tinyModel.resize(8, 8);
  assert.equal(tinyModel.width, 8);
  assert.doesNotThrow(() => normalizeScenario(tinyModel.toScenario()));

  assert.throws(() => parseEditorScenario('{'), /JSON 解析失败/);
  assert.throws(() => loadEditorScenario({ version: 2, id: 'x', title: 'x', map: tiny.map }), /version/);
  assert.throws(() => loadEditorScenario({ ...tiny, map: { ...tiny.map, modifiers: [1] } }), /不支持地图字段/);
  assert.throws(() => loadEditorScenario({ ...tiny, map: { ...tiny.map, width: 65 } }), /2-64/);
  assert.throws(() => loadEditorScenario({ ...tiny, map: { ...tiny.map, height: 65 } }), /2-64/);
  assert.doesNotThrow(() => loadEditorScenario({ ...tiny, map: { ...tiny.map, width: 64, height: 64 } }));
  const many = { ...tiny, map: { ...tiny.map, generals: Array.from({ length: 33 }, (_, index) => index) } };
  assert.throws(() => loadEditorScenario(many), /2-32/);
});

test('owner colors stay unique beyond the 16 fixed palette entries', () => {
  const colors = Array.from({ length: MAX_PLAYERS }, (_, owner) => ownerColor(owner));
  assert.equal(new Set(colors).size, MAX_PLAYERS);
  assert.equal(colors.slice(0, OWNER_PALETTE.length).every((color) => OWNER_PALETTE.includes(color)), true);
  assert.match(ownerColor(16), /^hsl\(/);
  assert.match(ownerColor(31), /^hsl\(/);
  assert.equal(ownerColor(null), ownerColor(-1));
  assert.equal(RULE_MODES.length, 4);
  assert.equal(MODE_LABELS['city-state'], 'City-State');
  assert.equal(GROUND_LABELS.swamp, '沼泽');
  assert.equal(createEditorModel({ scenario: { version: 1, id: 'tiny-model', title: '小图', map: { width: 2, height: 2, generals: [0, 3], mountains: [], cities: [], mode: 'standard' } } }).id, 'tiny-model');
  assert.equal(createEditorModel({ players: 4, width: 6, height: 6 }).players, 4);
});
