import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateMap } from '../referee/maps.mjs';
import { generateLocalMap, MIN_MAP_SIDE, MAX_MAP_SIDE } from '../maps.mjs';
import { defaultMapFactory, normalizeMapSpec, mapSizeForPlayers } from '../referee-adapter.mjs';
import { launch, pair, observation } from './support/harness.mjs';

test('default and custom square maps preserve the benchmark generation exactly', () => {
  for (const players of [2, 4]) {
    const side = mapSizeForPlayers(players);
    assert.deepEqual(defaultMapFactory({ seed: 42, players }), generateMap(42, side, players));
    assert.deepEqual(defaultMapFactory({ seed: 42, players, width: 21, height: 21 }), generateMap(42, 21, players));
  }
});

test('rectangular maps reproduce seeds, preserve symmetric terrain and armies and connect every passable tile', () => {
  for (const players of [2, 4]) {
    for (const [width, height] of [[MIN_MAP_SIDE, 13], [13, MIN_MAP_SIDE], [9, 15], [15, 9], [MIN_MAP_SIDE, MAX_MAP_SIDE], [MAX_MAP_SIDE, MIN_MAP_SIDE]]) {
      for (const seed of [1, 42]) {
        const map = generateLocalMap(seed, width, height, players);
        normalizeMapSpec(map, players);
        assert.deepEqual(map, generateLocalMap(seed, width, height, players));
        assert.equal(map.generals.length, players);
        const mountains = new Set(map.mountains);
        const cityArmies = new Map(map.cities.map(({ index, armies }) => [index, armies]));
        const transforms = [(index) => width * height - 1 - index];
        if (players === 4) transforms.push((index) => Math.floor(index / width) * width + width - 1 - index % width);
        for (const transform of transforms) {
          for (let index = 0; index < width * height; index++) {
            assert.equal(mountains.has(index), mountains.has(transform(index)));
            assert.equal(cityArmies.get(index), cityArmies.get(transform(index)));
          }
          assert.deepEqual([...map.generals].sort((a, b) => a - b), map.generals.map(transform).sort((a, b) => a - b));
        }
        const reached = new Set([map.generals[0]]), queue = [map.generals[0]];
        for (const index of queue) {
          const x = index % width, y = Math.floor(index / width);
          for (const next of [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, y > 0 ? index - width : -1, y < height - 1 ? index + width : -1]) {
            if (next >= 0 && !mountains.has(next) && !reached.has(next)) { reached.add(next); queue.push(next); }
          }
        }
        assert.equal(reached.size, width * height - mountains.size);
        for (const general of map.generals) {
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const index = general + dy * width + dx;
            assert.equal(mountains.has(index), false);
            assert.equal(cityArmies.has(index), false);
          }
        }
      }
    }
  }
});

test('room dimensions validate atomically, persist across seat changes and drive real frames and replays', async (t) => {
  const harness = await launch();
  const clients = await pair(harness, 'size-test');
  t.after(async () => { await Promise.allSettled(clients.map((client) => client.close())); await harness.stop(); });
  const url = `${harness.address.url}api/rooms/size-test`;
  const options = (body) => fetch(`${url}/options`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-a', ...body }) });
  assert.equal((await options({ width: 21, height: 13, seed: 123 })).status, 200);
  const settings = await fetch(url).then((response) => response.json());
  assert.equal(settings.width, 21); assert.equal(settings.height, 13); assert.equal(settings.useDefaultMapSize, false);
  assert.equal((await options({ privateId: 'private-b', width: 30 })).status, 403);
  for (const body of [{ width: MIN_MAP_SIDE - 1 }, { height: MAX_MAP_SIDE + 1 }, { width: 12.5 }, { height: '20' }, { width: null }, { width: 21, height: null }]) {
    assert.equal((await options({ ...body, seed: 987 })).status, 400);
    assert.equal(harness.server.state.rooms.get('size-test').seed, 123, 'invalid dimensions do not partially change settings');
  }
  await options({ players: 4 });
  assert.equal(harness.server.state.rooms.get('size-test').width, 21, 'custom dimensions survive a seat change');
  await options({ width: null, height: null });
  assert.equal(harness.server.state.rooms.get('size-test').width, mapSizeForPlayers(4));
  await options({ players: 2 });
  assert.equal(harness.server.state.rooms.get('size-test').height, mapSizeForPlayers(2));
  await options({ width: 21, height: 13 });
  for (const client of clients) { client.drain('queue_update'); client.drain('joined'); client.send('set_force_start', 'size-test', true); }
  const starts = await Promise.all(clients.map((client) => client.waitFor('game_start')));
  const updates = await Promise.all(clients.map((client) => client.waitFor('game_update')));
  for (let index = 0; index < clients.length; index++) {
    assert.equal(starts[index].args[0].width, 21); assert.equal(starts[index].args[0].height, 13);
    const frame = observation(updates[index].args[0]);
    assert.equal(frame.width, 21); assert.equal(frame.height, 13); assert.equal(frame.armies.length, 21 * 13);
    assert.equal(frame.generals[1 - index], -1, 'rectangular generation retains fog');
  }
  assert.equal((await options({ width: 30 })).status, 403, 'dimensions cannot change during play');
  const replay = [...harness.server.state.replays.values()][0];
  assert.equal(replay.mapSpec.width, 21); assert.equal(replay.mapSpec.height, 13);
});

test('four clients receive independent fog frames on the configured rectangular FFA map', async (t) => {
  const harness = await launch();
  const clients = [];
  t.after(async () => { await Promise.allSettled(clients.map((client) => client.close())); await harness.stop(); });
  for (let index = 0; index < 4; index++) {
    const client = await harness.connect(`p${index}`);
    clients.push(client);
    await client.joinAndName('rect-ffa', `identity-${index}`, `Player ${index}`);
    if (index === 0) {
      const response = await fetch(`${harness.address.url}api/rooms/rect-ffa/options`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'identity-0', players: 4, width: 13, height: 21 }) });
      assert.equal(response.status, 200);
    }
  }
  for (const client of clients) client.send('set_force_start', 'rect-ffa', true);
  const starts = await Promise.all(clients.map((client) => client.waitFor('game_start')));
  const updates = await Promise.all(clients.map((client) => client.waitFor('game_update')));
  for (let index = 0; index < clients.length; index++) {
    assert.equal(starts[index].args[0].playerIndex, index);
    assert.equal(starts[index].args[0].options.map, null);
    const frame = observation(updates[index].args[0]);
    assert.equal(frame.width, 13); assert.equal(frame.height, 21);
    assert.equal(frame.generals.filter((general) => general >= 0).length, 1);
    assert.equal(frame.terrain[frame.generals[index]], index);
  }
  harness.server.tick();
  for (const client of clients) assert.equal(observation((await client.waitFor('game_update')).args[0]).turn, 2);
});
