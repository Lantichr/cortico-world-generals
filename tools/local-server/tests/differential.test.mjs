import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Referee } from '../referee-adapter.mjs';
import { generateMap, rng } from '../referee/maps.mjs';
import { assertObservation, launch, observation } from './support/harness.mjs';

function neighbours(width, height, index) {
  const x = index % width, y = Math.floor(index / width);
  const result = [];
  if (x > 0) result.push(index - 1);
  if (x + 1 < width) result.push(index + 1);
  if (y > 0) result.push(index - width);
  if (y + 1 < height) result.push(index + width);
  return result;
}

function chooseMove(reference, player, random) {
  if (!reference.alive[player]) return null;
  const width = reference.width, height = reference.height;
  const candidates = [];
  for (let from = 0; from < width * height; from++) {
    for (const to of neighbours(width, height, from)) {
      const move = { from, to, half: random() < 0.2 };
      if (reference.validate(player, move) === null) candidates.push(move);
    }
  }
  return candidates.length ? candidates[Math.floor(random() * candidates.length)] : null;
}

function commandBarrier(server, expected) {
  if (expected === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let count = 0;
    const listener = () => {
      count++;
      if (count < expected) return;
      server.events.off('command', listener);
      resolve();
    };
    server.events.on('command', listener);
  });
}

async function joinFour(harness, room) {
  const clients = [];
  const first = await harness.connect('p0');
  await first.joinAndName(room, 'private-0', 'Player 0');
  clients.push(first);
  const response = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/${room}/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-0', players: 4 }),
  });
  if (!response.ok) throw new Error(`could not set four seats: ${await response.text()}`);
  for (let i = 1; i < 4; i++) {
    const client = await harness.connect(`p${i}`);
    await client.joinAndName(room, `private-${i}`, `Player ${i}`);
    clients.push(client);
  }
  for (const client of clients) {
    client.drain('queue_update');
    client.drain('joined');
  }
  return clients;
}

async function startFour(clients, room) {
  for (const client of clients) client.send('set_force_start', room, true);
  const starts = await Promise.all(clients.map((client) => client.waitFor('game_start')));
  const updates = await Promise.all(clients.map((client) => client.waitFor('game_update')));
  return { starts, updates };
}

test('two-player play reproduces the independent referee every tick', async (t) => {
  const map = generateMap(17317, 15, 2, 'standard');
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const a = await harness.connect('p0');
  const b = await harness.connect('p1');
  clients.push(a, b);
  await a.joinAndName('room-2p', 'private-a', 'Alice');
  await b.joinAndName('room-2p', 'private-b', 'Bob');
  a.drain('queue_update'); b.drain('queue_update'); a.drain('joined'); b.drain('joined');
  a.send('set_force_start', 'room-2p', true);
  b.send('set_force_start', 'room-2p', true);
  const initialA = await a.waitFor('game_update');
  const initialB = await b.waitFor('game_update');
  await Promise.all([a.waitFor('game_start'), b.waitFor('game_start')]);
  const reference = new Referee(map);
  assertObservation(observation(initialA.args[0]), reference.observe(0));
  assertObservation(observation(initialB.args[0]), reference.observe(1));
  const random = rng(9917);
  const nextIndex = [1, 1];
  const lastConsumed = [0, 0];
  for (let tick = 0; tick < 30; tick++) {
    const moveA = chooseMove(reference, 0, random);
    const moveB = chooseMove(reference, 1, random);
    const expectedCommands = (moveA ? 1 : 0) + (moveB ? 1 : 0);
    const barrier = commandBarrier(harness.server, expectedCommands);
    if (moveA) {
      a.attack(moveA.from, moveA.to, moveA.half, nextIndex[0]);
      lastConsumed[0] = nextIndex[0]++;
    }
    if (moveB) {
      b.attack(moveB.from, moveB.to, moveB.half, nextIndex[1]);
      lastConsumed[1] = nextIndex[1]++;
    }
    await barrier;
    harness.server.tick();
    const [updateA, updateB] = await Promise.all([a.waitFor('game_update'), b.waitFor('game_update')]);
    reference.step([moveA, moveB]);
    const frameA = observation(updateA.args[0]);
    const frameB = observation(updateB.args[0]);
    assertObservation(frameA, reference.observe(0));
    assertObservation(frameB, reference.observe(1));
    assert.equal(frameA.attackIndex, lastConsumed[0]);
    assert.equal(frameB.attackIndex, lastConsumed[1]);
    if (reference.winner !== null || reference.censorReason) break;
  }
  assert.equal(reference.turn > 1, true);
});

test('four-player FFA play reproduces per-player fog views every tick', async (t) => {
  const map = generateMap(89107, 17, 4, 'standard');
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const players = await joinFour(harness, 'room-4p');
  clients.push(...players);
  const { updates } = await startFour(players, 'room-4p');
  const reference = new Referee(map);
  for (let player = 0; player < 4; player++) {
    assertObservation(observation(updates[player].args[0]), reference.observe(player));
  }
  const random = rng(4421);
  const nextIndex = [1, 1, 1, 1];
  const lastConsumed = [0, 0, 0, 0];
  for (let tick = 0; tick < 15; tick++) {
    const moves = players.map((_, player) => chooseMove(reference, player, random));
    const barrier = commandBarrier(harness.server, moves.filter(Boolean).length);
    moves.forEach((move, player) => {
      if (!move) return;
      players[player].attack(move.from, move.to, move.half, nextIndex[player]);
      lastConsumed[player] = nextIndex[player]++;
    });
    await barrier;
    harness.server.tick();
    const updates = await Promise.all(players.map((client) => client.waitFor('game_update')));
    reference.step(moves);
    for (let player = 0; player < 4; player++) {
      const frame = observation(updates[player].args[0]);
      assertObservation(frame, reference.observe(player));
      assert.equal(frame.attackIndex, lastConsumed[player]);
    }
    if (reference.winner !== null || reference.censorReason) break;
  }
});

test('queued illegal-at-snapshot moves report their attackIndex after one settlement', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const a = await harness.connect('p0');
  const b = await harness.connect('p1');
  clients.push(a, b);
  await a.joinAndName('room-q', 'private-a', 'Alice');
  await b.joinAndName('room-q', 'private-b', 'Bob');
  a.drain('queue_update'); b.drain('queue_update'); a.drain('joined'); b.drain('joined');
  a.send('set_force_start', 'room-q', true);
  b.send('set_force_start', 'room-q', true);
  await Promise.all([a.waitFor('game_start'), b.waitFor('game_start'), a.waitFor('game_update'), b.waitFor('game_update')]);
  // Player 0's home has one army; this is syntactically valid but illegal at the referee snapshot.
  a.attack(0, 1, false, 41);
  await commandBarrier(harness.server, 1);
  await a.noEvent('game_update', 100);
  harness.server.tick();
  const update = await a.waitFor('game_update');
  assert.equal(update.args[0].attackIndex, 41);
  const frame = observation(update.args[0]);
  assert.equal(frame.terrain[0], 0);
  assert.ok(frame.armies[0] >= 1, 'the invalid move must not remove the home army');
});
