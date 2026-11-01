import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScenario, presetScenario, scenarioPresets, scenarioSummary } from '../scenarios.mjs';
import { Referee } from '../referee-adapter.mjs';
import { launch, pair, observation, assertObservation } from './support/harness.mjs';

async function roomHarness(t) {
  const harness = await launch();
  const players = await pair(harness, 'scenario');
  t.after(async () => { await Promise.allSettled(players.map((player) => player.close())); await harness.stop(); });
  const url = `${harness.address.url}api/rooms/scenario`;
  const post = (path, body = {}) => fetch(`${url}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-a', ...body }) });
  return { harness, players, post, room: harness.server.state.rooms.get('scenario') };
}

test('scenario validation preserves explicit initial facts and rejects inconsistent ownership', () => {
  const original = presetScenario('city-general-return');
  assert.deepEqual(normalizeScenario(original), original);
  assert.equal(scenarioSummary(original).hash, scenarioSummary(JSON.parse(JSON.stringify(original))).hash);
  for (const change of [
    (scenario) => { scenario.version = 2; },
    (scenario) => { scenario.id = '../invalid'; },
    (scenario) => { scenario.map.initialTiles[0].owner = 1; },
    (scenario) => { scenario.map.initialTiles[0].armies = -1; },
    (scenario) => { scenario.map.initialTiles.push({ index: 10, owner: 0, armies: 2 }); },
    (scenario) => { scenario.map.mountains = [11]; },
    (scenario) => { scenario.map.initialTiles[0].owner = 7; },
  ]) {
    const value = structuredClone(original); change(value);
    assert.throws(() => normalizeScenario(value));
  }
  for (const summary of scenarioPresets()) assert.doesNotThrow(() => new Referee(presetScenario(summary.id).map));
});

test('only the lobby owner can import a scenario and changing the layout revokes readiness', async (t) => {
  const { harness, players, post, room } = await roomHarness(t);
  players[0].send('set_force_start', 'scenario', true);
  await players[0].waitFor('queue_update');
  assert.equal((await post('scenario', { privateId: 'private-b', preset: 'gather-choke' })).status, 403);
  const response = await post('scenario', { preset: 'gather-choke' });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.room.scenario.id, 'gather-choke');
  assert.equal('map' in value.room.scenario, false, 'public room carries the descriptor, not the map');
  assert.ok(room.players.every((player) => !player.ready));
  assert.equal(room.width, 9); assert.equal(room.height, 9);
  const before = JSON.stringify(room.scenario);
  const invalid = presetScenario('city-general-return'); invalid.map.initialTiles[0].owner = 1;
  assert.equal((await post('scenario', { scenario: invalid })).status, 400);
  assert.equal(JSON.stringify(room.scenario), before);
  assert.equal((await post('options', { width: 20 })).status, 400);
  assert.equal((await post('scenario/export', { privateId: 'private-b' })).status, 403);
  const exported = await (await post('scenario/export')).json();
  assert.deepEqual(exported.scenario, room.scenario);
  assert.equal((await post('scenario', { scenario: null })).status, 200);
  assert.equal(room.scenario, null); assert.equal(room.useDefaultMapSize, true);
  const list = await fetch(`${harness.address.url}api/scenarios`).then((response) => response.json());
  assert.equal(list.presets.length, scenarioPresets().length);
  assert.equal('map' in list.presets[0], false);
});

test('owned cities and starting armies survive real socket play and per-player replay reconstruction', async (t) => {
  const { harness, players, post, room } = await roomHarness(t);
  const scenario = presetScenario('city-general-return');
  await post('scenario', { scenario });
  for (const player of players) { player.drain('queue_update'); player.send('set_force_start', 'scenario', true); }
  const starts = await Promise.all(players.map((player) => player.waitFor('game_start')));
  const updates = await Promise.all(players.map((player) => player.waitFor('game_update')));
  const reference = new Referee(scenario.map);
  assert.equal(starts[0].args[0].options.localScenario.hash, scenarioSummary(scenario).hash);
  assert.equal(starts[0].args[0].options.map, null);
  const initial = observation(updates[0].args[0]);
  assert.equal(initial.terrain[11], 0); assert.equal(initial.armies[11], 80);
  assert.equal(initial.armies[29], 0, 'hidden starting armies do not leak');
  assertObservation(initial, reference.observe(0));
  assert.equal((await post('scenario/export')).status, 403, 'full layout cannot be exported during play');
  assert.equal((await post('scenario', { scenario: null })).status, 403);
  for (const [index, from, to] of [[1, 11, 20], [2, 20, 29]]) {
    const barrier = new Promise((resolve) => harness.server.events.once('command', resolve));
    players[0].attack(from, to, false, index); await barrier;
    harness.server.tick(); reference.step([{ from, to, half: false }, null]);
    assertObservation(observation((await players[0].waitFor('game_update')).args[0]), reference.observe(0));
  }
  const leave = new Promise((resolve) => harness.server.events.once('command', resolve));
  players[1].send('leave_game'); await leave;
  harness.server.tick(); reference.step([null, null], [1]);
  await players[0].waitFor('game_won');
  const id = starts[0].args[0].replay_id;
  const replay = await fetch(`${harness.address.url}api/replays/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-a' }) }).then((response) => response.json());
  assert.equal(replay.frames[0].armies[11], 80);
  assertObservation(replay.frames.at(-1), reference.observe(0));
  assert.equal(room.game.mapSpec.initialTiles.length, scenario.map.initialTiles.length);
});

test('a generated rectangular map exports and imports into the identical starting layout', async (t) => {
  const { players, post, room } = await roomHarness(t);
  assert.equal((await post('options', { seed: 42, width: 21, height: 13 })).status, 200);
  const exported = await (await post('scenario/export')).json();
  const original = normalizeScenario(JSON.parse(JSON.stringify(exported.scenario)));
  assert.equal(original.map.width, 21);
  assert.equal(original.map.height, 13);
  assert.equal((await post('options', { seed: 99, width: 15, height: 15 })).status, 200);
  assert.equal((await post('scenario', { scenario: original })).status, 200);
  assert.deepEqual(room.scenario, original);
  for (const player of players) player.send('set_force_start', 'scenario', true);
  const starts = await Promise.all(players.map((player) => player.waitFor('game_start')));
  const updates = await Promise.all(players.map((player) => player.waitFor('game_update')));
  assert.deepEqual(room.game.mapSpec, original.map);
  const reference = new Referee(original.map);
  for (let index = 0; index < players.length; index++) {
    assert.equal(starts[index].args[0].options.localScenario.hash, scenarioSummary(original).hash);
    assertObservation(observation(updates[index].args[0]), reference.observe(index));
  }
});

test('a four-player scenario initializes each seat with its own fog and explicit army facts', async (t) => {
  const { harness, players, post, room } = await roomHarness(t);
  const scenario = normalizeScenario({ version: 1, id: 'four-seat', title: 'Four seats', map: {
    width: 9, height: 9, generals: [0, 8, 72, 80], mountains: [40], cities: [{ index: 1, armies: 0 }],
    initialTiles: [{ index: 1, owner: 0, armies: 80 }, { index: 7, owner: 1, armies: 60 },
      { index: 73, owner: 2, armies: 40 }, { index: 79, owner: 3, armies: 20 }],
  } });
  assert.equal((await post('scenario', { scenario })).status, 200);
  for (let index = 2; index < 4; index++) {
    const player = await harness.connect(`p${index}`);
    players.push(player);
    await player.joinAndName('scenario', `private-${index}`, `Player ${index}`);
  }
  for (const player of players) player.send('set_force_start', 'scenario', true);
  await Promise.all(players.map((player) => player.waitFor('game_start')));
  const updates = await Promise.all(players.map((player) => player.waitFor('game_update')));
  const reference = new Referee(scenario.map);
  for (let index = 0; index < players.length; index++) {
    assertObservation(observation(updates[index].args[0]), reference.observe(index));
  }
  assert.equal(room.game.mapSpec.initialTiles.length, 4);
});
