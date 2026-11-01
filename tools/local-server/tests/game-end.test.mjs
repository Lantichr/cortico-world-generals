import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, observation } from './support/harness.mjs';

async function startTwo(harness, map, room) {
  const a = await harness.connect('p0');
  const b = await harness.connect('p1');
  await a.joinAndName(room, 'private-a', 'Alice');
  await b.joinAndName(room, 'private-b', 'Bob');
  a.drain('queue_update'); b.drain('queue_update'); a.drain('joined'); b.drain('joined');
  a.send('set_force_start', room, true);
  b.send('set_force_start', room, true);
  const starts = await Promise.all([a.waitFor('game_start'), b.waitFor('game_start')]);
  const updates = await Promise.all([a.waitFor('game_update'), b.waitFor('game_update')]);
  return { a, b, starts, updates };
}

async function tickAndUpdate(server, clients) {
  server.tick();
  return Promise.all(clients.map((client) => client.waitFor('game_update')));
}

test('a captured general ends a two-player game with game_won and game_lost only for the real outcome', async (t) => {
  const map = { width: 2, height: 2, generals: [0, 1], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { a, b } = await startTwo(harness, map, 'duel-end');
  clients.push(a, b);
  await tickAndUpdate(harness.server, [a, b]); // turn 1 -> 2
  b.attack(1, 3, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, [a, b]); // turn 2 -> 3
  await tickAndUpdate(harness.server, [a, b]); // turn 3 -> 4
  b.attack(1, 3, false, 2);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, [a, b]); // turn 4 -> 5
  a.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  harness.server.tick();
  const finalUpdates = await Promise.all([a.waitFor('game_update'), b.waitFor('game_update')]);
  assert.equal(observation(finalUpdates[0].args[0]).scores.find((score) => score.i === 1).dead, true);
  const [won, lost] = await Promise.all([a.waitFor('game_won'), b.waitFor('game_lost')]);
  assert.ok(won);
  assert.equal(lost.args[0].killer, 0);
  assert.equal(lost.args[0].finished, true);
  assert.deepEqual(a.drain('game_lost'), []);
  assert.deepEqual(b.drain('game_won'), []);
  const room = harness.server.state.rooms.get('duel-end');
  assert.equal(room.phase, 'ended');
  assert.equal(room.result.winner, 0);
  assert.equal(room.result.reason, 'winner');
  const over = await a.waitFor('game_over');
  assert.equal(over.args[0].winner, 0);
  const resetResponse = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/duel-end/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(resetResponse.status, 200);
  const resetBody = await resetResponse.json();
  assert.equal(resetBody.lobby.lobbyIndex, 0);
  assert.equal(resetBody.lobby.numPlayers, 2);
  const [resetA, resetB] = await Promise.all([a.waitFor('room_reset'), b.waitFor('room_reset')]);
  assert.equal(resetA.args[0].room, 'duel-end');
  assert.equal(resetA.args[0].lobby.lobbyIndex, 0);
  assert.equal(resetB.args[0].lobby.lobbyIndex, 1);
  assert.equal(resetA.args[0].lobby.numPlayers, 2);
  assert.deepEqual(resetA.args[0].lobby.numForce, []);
  const lobbyUpdate = await a.waitFor('queue_update', (event) => event.args[0].isForcing === false);
  assert.equal(lobbyUpdate.args[0].numPlayers, 2);
  assert.equal(harness.server.state.rooms.get('duel-end').phase, 'lobby');
  const oldReplay = over.args[0].replay_id;
  a.send('set_force_start', 'duel-end', true);
  b.send('set_force_start', 'duel-end', true);
  const restarted = await a.waitFor('game_start');
  assert.notEqual(restarted.args[0].replay_id, oldReplay);
});

test('the ended-room owner can leave, the survivor resets, and the old player rejoins', async (t) => {
  const map = { width: 2, height: 2, generals: [0, 1], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { a, b } = await startTwo(harness, map, 'owner-reset');
  clients.push(a, b);
  await tickAndUpdate(harness.server, [a, b]);
  b.attack(1, 3, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, [a, b]);
  await tickAndUpdate(harness.server, [a, b]);
  b.attack(1, 3, false, 2);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, [a, b]);
  a.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  harness.server.tick();
  await Promise.all([a.waitFor('game_update'), b.waitFor('game_update'), a.waitFor('game_won'), b.waitFor('game_lost')]);
  a.leaveGame();
  const [, ownerChange] = await Promise.all([a.waitFor('queue_left'), b.waitFor('room_update')]);
  assert.equal(ownerChange.args[0].owner, 1);
  b.drain('queue_update');
  b.drain('joined');
  const response = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/owner-reset/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-b' }),
  });
  assert.equal(response.status, 200);
  const lobbyUpdate = await b.waitFor('queue_update');
  assert.equal(lobbyUpdate.args[0].lobbyIndex, 0);
  assert.equal(lobbyUpdate.args[0].numPlayers, 1);
  await a.joinAndName('owner-reset', 'private-a', 'Alice');
  await b.waitFor('queue_update');
  a.send('set_force_start', 'owner-reset', true);
  b.send('set_force_start', 'owner-reset', true);
  await Promise.all([a.waitFor('game_start'), b.waitFor('game_start')]);
  assert.equal(harness.server.state.rooms.get('owner-reset').phase, 'playing');
});

test('four-player elimination continues, then the sole survivor wins', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 1, 20, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const p0 = await harness.connect('p0');
  await p0.joinAndName('ffa-end', 'private-0', 'P0');
  const response = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/ffa-end/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-0', players: 4 }),
  });
  assert.equal(response.ok, true);
  const players = [p0];
  for (let i = 1; i < 4; i++) {
    const client = await harness.connect(`p${i}`);
    await client.joinAndName('ffa-end', `private-${i}`, `P${i}`);
    players.push(client);
  }
  clients.push(...players);
  for (const client of players) {
    client.drain('queue_update');
    client.drain('joined');
  }
  for (const client of players) client.send('set_force_start', 'ffa-end', true);
  await Promise.all(players.map((client) => client.waitFor('game_start')));
  await Promise.all(players.map((client) => client.waitFor('game_update')));
  const [p1, p2, p3] = players.slice(1);
  await tickAndUpdate(harness.server, players); // turn 1 -> 2
  p1.attack(1, 2, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, players); // turn 2 -> 3
  await tickAndUpdate(harness.server, players); // turn 3 -> 4
  p1.attack(1, 2, false, 2);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, players); // turn 4 -> 5
  p0.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  harness.server.tick();
  const eliminationUpdates = await Promise.all(players.map((client) => client.waitFor('game_update')));
  assert.equal(observation(eliminationUpdates[0].args[0]).scores.find((score) => score.i === 1).dead, true);
  const eliminated = await p1.waitFor('game_lost');
  assert.equal(eliminated.args[0].killer, 0);
  assert.equal(eliminated.args[0].finished, false);
  assert.equal(harness.server.state.rooms.get('ffa-end').phase, 'playing');
  assert.equal(harness.server.state.rooms.get('ffa-end').result, null);

  // The remaining two seats surrender; the next settlement awards the sole survivor.
  p2.leaveGame();
  p3.leaveGame();
  await Promise.all([p2.waitFor('queue_left'), p3.waitFor('queue_left')]);
  harness.server.tick();
  const survivorUpdate = await p0.waitFor('game_update');
  assert.equal(observation(survivorUpdate.args[0]).scores.find((score) => score.i === 2).dead, true);
  const won = await p0.waitFor('game_won');
  assert.ok(won);
  assert.equal(harness.server.state.rooms.get('ffa-end').result.winner, 0);
  const over = await p0.waitFor('game_over');
  assert.equal(over.args[0].winner, 0);
});

test('idle censor aborts with gio_error and game_aborted, never a fabricated result', async (t) => {
  const map = {
    width: 5, height: 5, generals: [0, 24], cities: [{ index: 1, armies: 0 }], mountains: [], mode: 'standard',
  };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { a, b } = await startTwo(harness, map, 'censor-room');
  clients.push(a, b);
  await tickAndUpdate(harness.server, [a, b]); // turn 1 -> 2
  a.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  await tickAndUpdate(harness.server, [a, b]); // capture the free city
  let scoreUpdate = null;
  for (let i = 0; i < 4; i++) {
    const updates = await tickAndUpdate(harness.server, [a, b]);
    scoreUpdate = updates[0];
  }
  const scores = observation(scoreUpdate.args[0]).scores;
  assert.ok(scores.find((score) => score.i === 0).total > scores.find((score) => score.i === 1).total);
  const room = harness.server.state.rooms.get('censor-room');
  for (let i = 0; i < 1100 && room.phase === 'playing'; i++) harness.server.tick();
  assert.equal(room.phase, 'ended');
  assert.equal(room.result.winner, null);
  assert.equal(room.result.reason, 'aborted');
  assert.equal(room.result.censorReason, '1000_ticks_without_effective_moves');
  const [error, aborted] = await Promise.all([a.waitFor('gio_error', () => true, 5000), a.waitFor('game_aborted', () => true, 5000)]);
  assert.match(String(error.args[0]), /对局中止/);
  assert.equal(aborted.args[0].reason, '1000_ticks_without_effective_moves');
  assert.deepEqual(a.drain('game_won'), []);
  assert.deepEqual(a.drain('game_lost'), []);
  assert.deepEqual(b.drain('game_won'), []);
  assert.deepEqual(b.drain('game_lost'), []);
});
