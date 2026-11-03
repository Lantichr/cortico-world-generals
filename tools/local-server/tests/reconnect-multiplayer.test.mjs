import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, pair, startTwoPlayerGame } from './support/harness.mjs';
import { defaultMapFactory, mapSizeForPlayers, matchKindForPlayers, normalizeMapSpec } from '../referee-adapter.mjs';
import { Referee } from '../referee-adapter.mjs';
import { createPolicy } from '../practice/profiles.mjs';
import { playServerGame, freezeTournament } from '../tournament.mjs';
import { buildSummary } from '../referee/standings.mjs';
import { startCompanion } from '../practice/companion.mjs';

async function until(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function reconnect(server, room, privateId, label = 'reconnect') {
  const client = await server.connect(label);
  const joined = client.waitFor('joined');
  const start = client.waitFor('game_start');
  const update = client.waitFor('game_update');
  client.send('join_private', room, privateId);
  await joined;
  return { client, start, update };
}
async function control(harness, room, action) {
  const response = await fetch(`${harness.address.url}api/rooms/${room}/control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a', action }),
  });
  assert.equal(response.status, 200);
}

test('network loss preserves a playing seat and the same identity reclaims it with a full current frame', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 500 });
  t.after(() => h.stop());
  const { players, room } = await startTwoPlayerGame(h, { room: 'reconnect-playing' });
  const [a, b] = players;
  const replayId = h.server.state.rooms.get('reconnect-playing').game.replayId;
  b.ws.terminate();
  await until(() => h.server.state.rooms.get('reconnect-playing').players[1].socket === null, 'seat retained');
  assert.equal(h.server.state.rooms.get('reconnect-playing').players[1].surrendered, false);

  const { client, start, update } = await reconnect(h, 'reconnect-playing', 'private-b', 'b-reconnect');
  t.after(() => client.close());
  const startData = (await start).args[0], updateData = (await update).args[0];
  assert.equal(startData.playerIndex, 1);
  assert.equal(startData.replay_id, replayId);
  assert.equal(startData.options.matchKind, 'duel');
  assert.equal(updateData.turn, 1);
  assert.equal(h.server.state.rooms.get('reconnect-playing').game.replayId, replayId);
  assert.equal(h.server.state.rooms.get('reconnect-playing').players[1].connected, true);
  assert.ok(h.server.state.rooms.get('reconnect-playing').players[1].socket);
  const controlEvent = await client.waitFor('game_control');
  assert.equal(controlEvent.args[0].gameId, replayId);
  h.server.tick();
  await client.waitFor('game_update', (event) => event.args[0].turn >= 2);
});

test('a disconnected identity cannot take a second room seat before reclaiming the original', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 1000 });
  t.after(() => h.stop());
  const { players } = await startTwoPlayerGame(h, { room: 'identity-original' });
  const [a] = players;
  a.ws.terminate();
  await until(() => h.server.state.rooms.get('identity-original').players[0].socket === null, 'original seat held');
  const client = await h.connect('identity-other-room');
  t.after(() => client.close());
  client.send('join_private', 'identity-other-room', 'private-a');
  const rejected = await client.waitFor('gio_error');
  assert.equal(rejected.args[1]?.reason, 'reconnect_other_room');
  assert.equal(h.server.state.rooms.has('identity-other-room'), false);
  const joined = client.waitFor('joined');
  const start = client.waitFor('game_start');
  const update = client.waitFor('game_update');
  client.send('join_private', 'identity-original', 'private-a');
  await joined; await start; await update;
  assert.equal(h.server.state.rooms.get('identity-original').players[0].connected, true);
});

test('lobby disconnect keeps the seat but clears readiness until grace expiry', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 500 });
  t.after(() => h.stop());
  const [a, b] = await pair(h, 'reconnect-lobby');
  b.send('set_force_start', 'reconnect-lobby', true);
  await a.waitFor('queue_update', (event) => event.args[0].numForce.length === 1);
  b.ws.terminate();
  await until(() => h.server.state.rooms.get('reconnect-lobby').players[1].socket === null, 'lobby seat retained');
  const room = h.server.state.rooms.get('reconnect-lobby');
  assert.equal(room.players.length, 2);
  assert.equal(room.players[1].ready, false);
  const client = await h.connect('b-lobby-reconnect');
  t.after(() => client.close());
  const joined = client.waitFor('joined');
  const lobbyUpdate = client.waitFor('queue_update');
  client.send('join_private', 'reconnect-lobby', 'private-b');
  await joined;
  const update = await lobbyUpdate;
  assert.equal(update.args[0].lobbyIndex, 1);
  assert.equal(update.args[0].isForcing, false);
});

test('a paused game survives reconnect and returns the paused control state', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 500 });
  t.after(() => h.stop());
  const { players } = await startTwoPlayerGame(h, { room: 'reconnect-paused' });
  const [, b] = players;
  await control(h, 'reconnect-paused', 'pause');
  b.ws.terminate();
  await until(() => h.server.state.rooms.get('reconnect-paused').players[1].socket === null, 'paused seat retained');
  const { client } = await reconnect(h, 'reconnect-paused', 'private-b', 'b-paused-reconnect');
  t.after(() => client.close());
  const event = await client.waitFor('game_control');
  assert.equal(event.args[0].paused, true);
  assert.equal(event.args[0].gameId, h.server.state.rooms.get('reconnect-paused').game.replayId);
});

test('queued moves and a high accepted attack index are discarded without replay', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 500 });
  t.after(() => h.stop());
  const { players, room } = await startTwoPlayerGame(h, { room: 'reconnect-queue' });
  const [, b] = players;
  b.attack(24, 23, false, 10);
  await until(() => h.server.state.rooms.get('reconnect-queue').players[1].lastAccepted === 10, 'move accepted');
  b.ws.terminate();
  await until(() => h.server.state.rooms.get('reconnect-queue').players[1].socket === null, 'queue seat retained');
  assert.equal(h.server.state.rooms.get('reconnect-queue').players[1].queue.length, 0);
  const { client, update } = await reconnect(h, 'reconnect-queue', 'private-b', 'b-queue-reconnect');
  t.after(() => client.close());
  const frame = await update;
  assert.equal(frame.args[0].attackIndex, 10);
  assert.equal(h.server.state.rooms.get('reconnect-queue').players[1].queue.length, 0);
  client.attack(24, 23, false, 11);
  await until(() => h.server.state.rooms.get('reconnect-queue').players[1].lastAccepted === 11, 'new index accepted');
  h.server.tick();
  assert.equal(h.server.state.rooms.get('reconnect-queue').players[1].lastConsumed, 11);
});

test('a live duplicate identity is rejected and an expired playing seat cannot be reclaimed', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 200 });
  t.after(() => h.stop());
  const { players } = await startTwoPlayerGame(h, { room: 'reconnect-expiry' });
  const [a, b] = players;
  const duplicate = await h.connect('duplicate');
  t.after(() => duplicate.close());
  duplicate.send('join_private', 'reconnect-expiry', 'private-a');
  const error = await duplicate.waitFor('gio_error');
  assert.match(String(error.args[0]), /该身份|当前房间/);
  assert.equal(h.server.state.rooms.get('reconnect-expiry').players[0].connected, true);
  b.ws.terminate();
  await until(() => h.server.state.rooms.get('reconnect-expiry')?.players[1]?.surrendered === true, 'grace expiry queues surrender', 3000);
  h.server.tick();
  await until(() => h.server.state.rooms.get('reconnect-expiry')?.phase === 'ended', 'surrender settles', 3000);
  const expired = await h.connect('expired');
  t.after(() => expired.close());
  expired.send('join_private', 'reconnect-expiry', 'private-b');
  const rejected = await expired.waitFor('gio_error');
  assert.equal(rejected.args[1]?.reason, 'reconnect_expired');
});

test('explicit leave still surrenders immediately and does not arm a reconnect timer', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 500 });
  t.after(() => h.stop());
  const { players } = await startTwoPlayerGame(h, { room: 'reconnect-leave' });
  const [, b] = players;
  b.send('leave_game');
  await b.waitFor('queue_left');
  const room = h.server.state.rooms.get('reconnect-leave');
  assert.equal(room.players[1].surrendered, true);
  assert.equal(room.players[1].reconnectTimer, null);
  h.server.tick();
  await until(() => room.phase === 'ended', 'explicit leave settled');
});

test('reconnecting to an eliminated seat is rejected instead of starting a dead worker', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 1000, defaultPlayers: 3 });
  t.after(() => h.stop());
  const clients = [];
  for (let index = 0; index < 3; index++) {
    const client = await h.connect(`dead-${index}`);
    clients.push(client);
    await client.joinAndName('dead-seat', `private-dead-${index}`, `P${index}`);
  }
  for (const client of clients) client.send('set_force_start', 'dead-seat', true);
  await Promise.all(clients.map((client) => client.waitFor('game_start')));
  const room = h.server.state.rooms.get('dead-seat');
  room.game.referee.step(Array(3).fill(null), [1]);
  clients[1].ws.terminate();
  await until(() => room.players[1].socket === null, 'dead seat disconnected');
  const client = await h.connect('dead-reconnect');
  t.after(() => client.close());
  client.send('join_private', 'dead-seat', 'private-dead-1');
  const error = await client.waitFor('gio_error');
  assert.equal(error.args[1]?.reason, 'reconnect_dead');
  assert.equal(room.phase, 'playing');
});

test('3, 5 and 8-player rooms start, settle and expose matchKind and player counts', async (t) => {
  for (const count of [3, 5, 8]) {
    const h = await launch({ autoTick: false, defaultPlayers: count });
    const clients = [];
    try {
      for (let index = 0; index < count; index++) {
        const client = await h.connect(`p${index}`);
        clients.push(client);
        await client.joinAndName(`multi-${count}`, `private-${index}`, `P${index}`);
      }
      for (const client of clients) client.send('set_force_start', `multi-${count}`, true);
      const starts = await Promise.all(clients.map((client) => client.waitFor('game_start')));
      const updates = await Promise.all(clients.map((client) => client.waitFor('game_update')));
      assert.equal(starts[0].args[0].options.players, count);
      assert.equal(starts[0].args[0].options.matchKind, count === 2 ? 'duel' : 'ffa');
      assert.equal(updates[0].args[0].matchKind, count === 2 ? 'duel' : 'ffa');
      const room = h.server.state.rooms.get(`multi-${count}`);
      assert.equal(room.game.referee.playerCount, count);
      h.server.tick();
      assert.equal(h.server.state.rooms.get(`multi-${count}`).phase, 'playing');
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await h.stop();
    }
  }
});

test('multi maps are deterministic, connected and preserve 2/4 benchmark generation', () => {
  for (const count of [3, 5, 6, 8]) {
    const first = defaultMapFactory({ seed: 991, players: count });
    const second = defaultMapFactory({ seed: 991, players: count });
    assert.deepEqual(first, second);
    const map = normalizeMapSpec(first, count);
    assert.equal(map.generals.length, count);
    assert.equal(map.width, mapSizeForPlayers(count));
    const occupied = [...map.generals, ...map.mountains, ...map.cities.map((city) => city.index)];
    assert.equal(new Set(occupied).size, occupied.length);
    const passable = new Set(Array.from({ length: map.width * map.height }, (_, index) => index)
      .filter((index) => !map.mountains.includes(index)));
    const seen = new Set([map.generals[0]]), queue = [map.generals[0]];
    for (const index of queue) for (const next of [index % map.width ? index - 1 : -1, index % map.width < map.width - 1 ? index + 1 : -1,
      index >= map.width ? index - map.width : -1, index < map.width * map.height - map.width ? index + map.width : -1]) {
      if (next >= 0 && passable.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
    }
    assert.equal(seen.size, passable.size);
    assert.ok(map.generals.every((general) => seen.has(general)));
  }
  for (const [count, width, height] of [[3, 15, 11], [5, 17, 13], [8, 19, 15]]) {
    const map = normalizeMapSpec(defaultMapFactory({ seed: 77, players: count, width, height }), count);
    assert.deepEqual(map, normalizeMapSpec(defaultMapFactory({ seed: 77, players: count, width, height }), count));
    assert.equal(map.generals.length, count);
  }
  for (const [count, mode, terrain] of [[3, 'city-state', []], [5, 'standard', ['swamps', 'deserts']]]) {
    const map = normalizeMapSpec(defaultMapFactory({ seed: 12, players: count, mode, terrain }), count);
    assert.equal(map.mode, mode);
    const referee = new Referee(map);
    assert.doesNotThrow(() => referee.observe(count - 1));
    assert.doesNotThrow(() => referee.step(Array(count).fill(null)));
  }
  for (const count of [2, 4]) {
    const merged = defaultMapFactory({ seed: 17317, players: count, width: mapSizeForPlayers(count), height: mapSizeForPlayers(count) });
    assert.equal(merged.width, mapSizeForPlayers(count));
  }
  const map32 = normalizeMapSpec(defaultMapFactory({ seed: 32, players: 32 }), 32);
  assert.equal(map32.generals.length, 32);
  assert.doesNotThrow(() => new Referee(map32));
  const referee32 = new Referee(map32);
  assert.doesNotThrow(() => referee32.observe(31));
  assert.doesNotThrow(() => referee32.step(Array(32).fill(null)));
  const special32 = normalizeMapSpec(defaultMapFactory({ seed: 32, players: 32, mode: 'city-state' }), 32);
  const specialReferee = new Referee(special32);
  const fog0 = specialReferee.observe(0), fog31 = specialReferee.observe(31);
  assert.notDeepEqual(fog0.terrain, fog31.terrain);
  assert.ok([-3, -4].includes(fog0.terrain[special32.generals[31]]));
  assert.ok([-3, -4].includes(fog31.terrain[special32.generals[0]]));
  assert.throws(() => normalizeMapSpec(defaultMapFactory({ seed: 33, players: 33 }), 33), /engine supports/);
  assert.throws(() => matchKindForPlayers(1));
  assert.equal(matchKindForPlayers(2), 'duel');
  assert.equal(matchKindForPlayers(33), 'ffa');
});

test('every practice profile takes a real decision and settles at a non-benchmark player count', async (t) => {
  for (const [profile, count] of [['naive', 3], ['easy', 5], ['medium', 6], ['hard', 8], ['city-half-1', 8]]) {
    const map = defaultMapFactory({ seed: 77, players: count });
    const referee = new Referee(map);
    const policy = await createPolicy(profile, { gameId: `multi-${profile}`, playerCount: count, playerIndex: 0,
      width: map.width, height: map.height, mode: 'standard', matchKind: matchKindForPlayers(count), modifiers: [],
      teams: Array.from({ length: count }, (_, index) => index), seed: 77 });
    try {
      const reply = await policy.step({ ...referee.observe(0), attackIndex: 0 });
      assert.ok(reply.move === null || (Number.isSafeInteger(reply.move.from) && Number.isSafeInteger(reply.move.to)), profile);
      const moves = Array(count).fill(null);
      moves[0] = reply.move;
      assert.doesNotThrow(() => referee.step(moves));
      assert.equal(referee.playerCount, count);
    } finally { await policy.close(); }
  }
});

test('a practice companion reconnects with the same identity and continues the game', async (t) => {
  const h = await launch({ autoTick: false, reconnectGraceMs: 1000, defaultPlayers: 2 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-companion-reconnect-'));
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const human = await h.connect('human');
  await human.joinAndName('companion-reconnect', 'private-human', 'Human');
  companion = await startCompanion({ serverUrl: h.address.url, room: 'companion-reconnect', profile: 'easy', logDir: dir });
  human.send('set_force_start', 'companion-reconnect', true);
  await human.waitFor('game_start');
  const room = h.server.state.rooms.get('companion-reconnect');
  await until(() => room.players.length === 2 && room.players[1].socket, 'companion joined');
  await until(() => companion.state.playing, 'companion playing');
  const old = room.players[1].socket;
  old.ws.terminate();
  await until(() => room.players[1].socket && room.players[1].socket !== old, 'companion reconnected', 5000);
  await until(() => companion.state.playing, 'companion game restored', 5000);
  assert.equal(h.server.state.rooms.get('companion-reconnect').players[1].surrendered, false);
});

test('naive/easy/medium/hard decide at 33 seats without a policy-side cap or truncation', async (t) => {
  const width = 12, height = 3, count = 33;
  const terrain = Array.from({ length: width * height }, (_, index) => index < count ? index : -1);
  const armies = Array.from({ length: width * height }, (_, index) => index < count ? 10 : 0);
  const observation = { width, height, playerIndex: 0, playerCount: count, turn: 1, attackIndex: 0,
    armies, terrain, cities: [], generals: Array.from({ length: count }, (_, index) => index),
    scores: Array.from({ length: count }, (_, i) => ({ i, total: 1, tiles: 1, dead: false })),
    teams: Array.from({ length: count }, (_, index) => index), modifiers: [] };
  for (const profile of ['naive', 'easy', 'medium', 'hard']) {
    const policy = await createPolicy(profile, { gameId: `33-${profile}`, playerCount: count, playerIndex: 0,
      width, height, mode: 'standard', matchKind: 'ffa', modifiers: [], teams: observation.teams, seed: 33 });
    try {
      const reply = await policy.step(observation);
      assert.ok(reply && Object.hasOwn(reply, 'move'), profile);
      assert.equal(policy.metadata.profile, profile);
    } finally { await policy.close(); }
  }
});

test('a practice companion submits a new move and settles it after reconnecting', async (t) => {
  const map = { width: 7, height: 5, generals: [8, 26], mountains: [], cities: [{ index: 0, armies: 0 }],
    initialTiles: [{ index: 8, owner: 0, armies: 100 }, { index: 26, owner: 1, armies: 100 }], mode: 'standard' };
  const h = await launch({ autoTick: false, reconnectGraceMs: 1500, defaultPlayers: 2, mapFactory: () => map });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-companion-settle-'));
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const human = await h.connect('settle-human');
  await human.joinAndName('companion-settle', 'private-settle-human', 'Human');
  companion = await startCompanion({ serverUrl: h.address.url, room: 'companion-settle', profile: 'naive', logDir: dir });
  human.send('set_force_start', 'companion-settle', true);
  await human.waitFor('game_start');
  const room = h.server.state.rooms.get('companion-settle');
  const seat = room.players.find((player) => player.privateId !== 'private-settle-human');
  for (let i = 0; i < 30 && companion.stats.sent === 0; i++) { h.server.tick(); await new Promise((r) => setTimeout(r, 15)); }
  assert.ok(companion.stats.sent > 0, 'companion sent before reconnect');
  h.server.tick();
  await until(() => seat.lastConsumed > 0, 'pre-reconnect settlement');
  const sent = companion.stats.sent, consumed = seat.lastConsumed;
  seat.socket.ws.terminate();
  await until(() => companion.stats.reconnects > 0 && seat.connected, 'companion reconnected', 4000);
  for (let i = 0; i < 40 && companion.stats.sent === sent; i++) { h.server.tick(); await new Promise((r) => setTimeout(r, 15)); }
  assert.ok(companion.stats.sent > sent, 'companion sent through new socket');
  h.server.tick();
  await until(() => seat.lastConsumed > consumed, 'post-reconnect settlement', 4000);
  assert.equal(room.players.filter((player) => player.privateId).length, 2);
});

test('an explicit 3-player FFA schedule freezes and settles through the real tournament path', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-multi-tournament-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const map = { id: 'three', seed: 20261103, width: 7, height: 7, generals: [1, 3, 45], mountains: [], cities: [],
    initialTiles: [{ index: 1, owner: 0, armies: 30 }, { index: 3, owner: 1, armies: 30 }, { index: 45, owner: 2, armies: 30 }] };
  const roster = ['a', 'b', 'c'].map((id) => ({ id, modes: ['ffa'], command: [process.execPath, 'tests/support/route-agent.mjs'] }));
  fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify(roster));
  fs.writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify([{ id: 'three-ffa-freeze', format: 'ffa', seed: 20261103, players: ['a', 'b', 'c'], map }]));
  const frozen = freezeTournament({ rosterFile: 'roster.json', scheduleFile: 'schedule.json', runDir: 'frozen' }, dir);
  assert.equal(frozen.manifest.schedule.length, 1);
  assert.equal(frozen.manifest.schedule[0].format, 'ffa');
  assert.equal(frozen.manifest.schedule[0].players.length, 3);
  const result = await playServerGame({ id: 'three-ffa', format: 'ffa', seed: 20261103, players: ['a', 'b', 'c'], map },
    roster, dir, { policy: { maxTurns: 12 } });
  assert.equal(result.valid, true, result.error);
  assert.equal(result.matchKind, 'ffa');
  assert.equal(result.players.length, 3);
  const summary = buildSummary({ roster, schedule: [{ id: 'three-ffa' }] }, [result]);
  assert.equal(summary.ffa.length, 3);
  assert.equal(summary.ffa[0].games, 1);
});
