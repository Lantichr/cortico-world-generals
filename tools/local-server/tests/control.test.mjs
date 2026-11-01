import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Referee } from '../referee-adapter.mjs';
import { launch, startTwoPlayerGame, observation, assertObservation } from './support/harness.mjs';

async function game(t, options = {}) {
  const map = { width: 5, height: 5, generals: [0, 24], mountains: [], cities: [],
    initialTiles: [{ index: 0, owner: 0, armies: 30 }], mode: 'standard' };
  const harness = await launch({ tickMs: 100, mapFactory: () => map, ...options });
  const { players } = await startTwoPlayerGame(harness, { room: 'clock' });
  t.after(async () => { await Promise.allSettled(players.map((p) => p.close())); await harness.stop(); });
  const post = (body) => fetch(`${harness.address.url}api/rooms/clock/control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-a', ...body }),
  });
  return { harness, players, post, room: harness.server.state.rooms.get('clock'), map };
}

test('pause freezes growth and consumption while queued moves execute exactly once on a single step', async (t) => {
  const { harness, players, post, room, map } = await game(t, { autoTick: true });
  assert.equal((await post({ action: 'pause' })).status, 200);
  const initial = room.game.referee.snapshot();
  const barrier = new Promise((resolve) => harness.server.events.once('command', resolve));
  players[0].attack(0, 1, true, 1); await barrier;
  await new Promise((resolve) => setTimeout(resolve, 240));
  assert.deepEqual(room.game.referee.snapshot(), initial);
  assert.equal(room.players[0].queue.length, 1);
  assert.equal(harness.server.tick(), 0);
  const response = await (await post({ action: 'step' })).json();
  assert.equal(response.advanced, 1); assert.equal(response.control.paused, true);
  const reference = new Referee(map); reference.step([{ from: 0, to: 1, half: true }, null]);
  assertObservation(observation((await players[0].waitFor('game_update')).args[0]), reference.observe(0));
  assert.equal(room.players[0].queue.length, 0);
  assert.equal(room.players[0].lastConsumed, 1);
  const view = await fetch(`${harness.address.url}api/rooms/clock/view?player=1`).then((r) => r.json());
  assert.equal(view.control.paused, true); assert.equal(view.frame.turn, reference.turn);
  assert.equal((await players[1].waitFor('game_control', (e) => e.args[0].paused)).args[0].paused, true);
});

test('control rejects nonowners and invalid steps without mutating the running clock', async (t) => {
  const { post, room } = await game(t);
  for (const body of [{ privateId: 'private-b', action: 'pause' }, { privateId: 'unknown', action: 'pause' }]) {
    assert.equal((await post(body)).status, 403);
  }
  assert.equal((await post({ action: 'step' })).status, 400);
  assert.equal((await post({ action: 'speed', tickMs: 1 })).status, 400);
  assert.equal(room.game.paused, false); assert.equal(room.game.referee.turn, 1);
  await post({ action: 'pause' });
  for (const count of [0, 101, 1.5]) assert.equal((await post({ action: 'step', count })).status, 400);
  assert.equal(room.game.referee.turn, 1);
  const result = await (await post({ action: 'step', count: 3 })).json();
  assert.equal(result.advanced, 3); assert.equal(room.game.referee.turn, 4);
});

test('speed changes do not advance the game and repeated resume creates no extra tick loop', async (t) => {
  const { post, room, players } = await game(t, { autoTick: true });
  await post({ action: 'pause' });
  await post({ action: 'speed', tickMs: 200 });
  assert.equal(room.game.tickTimer, null); assert.equal(room.game.referee.turn, 1);
  await post({ action: 'resume' });
  const timer = room.game.tickTimer;
  await post({ action: 'resume' });
  assert.equal(room.game.tickTimer, timer, 'an already-running clock keeps its one scheduled timer');
  await players[0].waitFor('game_update', (e) => e.args[0].turn === 2);
  await post({ action: 'pause' });
  assert.equal(room.game.tickTimer, null);
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal(room.game.referee.turn, 2);
});

test('a paused game handles surrender on the next step and never schedules another tick after ending', async (t) => {
  const { harness, post, room, players } = await game(t, { autoTick: true });
  await post({ action: 'pause' });
  const barrier = new Promise((resolve) => harness.server.events.once('command', resolve));
  players[1].send('leave_game'); await barrier;
  assert.equal(room.phase, 'playing');
  const value = await (await post({ action: 'step', count: 100 })).json();
  assert.equal(value.advanced, 1); assert.equal(room.phase, 'ended');
  assert.equal(room.game.tickTimer, null);
  assert.equal((await post({ action: 'resume' })).status, 403);
});

test('the next connected player can step a paused FFA after the original owner leaves', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 4, 20, 24], mountains: [], cities: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const players = [];
  t.after(async () => { await Promise.allSettled(players.map((p) => p.close())); await harness.stop(); });
  const post = (route, body) => fetch(`${harness.address.url}api/rooms/four/${route}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (let seat = 0; seat < 4; seat++) {
    const player = await harness.connect(`seat-${seat}`); players.push(player);
    await player.joinAndName('four', `identity-${seat}`, `Seat ${seat}`);
    if (seat === 0) await post('options', { privateId: 'identity-0', players: 4 });
  }
  for (const player of players) player.send('set_force_start', 'four', true);
  await Promise.all(players.map((p) => p.waitFor('game_start')));
  await post('control', { privateId: 'identity-0', action: 'pause' });
  players[0].leaveGame(); await players[0].waitFor('queue_left');
  const control = await players[1].waitFor('game_control', (e) => e.args[0].owner === 1);
  assert.equal(control.args[0].paused, true);
  assert.equal((await post('control', { privateId: 'identity-0', action: 'step' })).status, 403);
  const step = await (await post('control', { privateId: 'identity-1', action: 'step' })).json();
  assert.equal(step.advanced, 1); assert.equal(step.control.owner, 1);
  assert.equal(step.control.paused, true); assert.equal(step.phase, 'playing');
});

test('capturing the connected owner general transfers clock control to a surviving FFA player', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 4, 20, 24], mountains: [], cities: [], mode: 'standard',
    initialTiles: [{ index: 1, owner: 1, armies: 50 }] };
  const harness = await launch({ mapFactory: () => map });
  const players = [];
  t.after(async () => { await Promise.allSettled(players.map((p) => p.close())); await harness.stop(); });
  const post = (route, body) => fetch(`${harness.address.url}api/rooms/capture/${route}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (let seat = 0; seat < 4; seat++) {
    const player = await harness.connect(`seat-${seat}`); players.push(player);
    await player.joinAndName('capture', `identity-${seat}`, `Seat ${seat}`);
    if (seat === 0) await post('options', { privateId: 'identity-0', players: 4 });
  }
  for (const player of players) player.send('set_force_start', 'capture', true);
  await Promise.all(players.map((p) => p.waitFor('game_start')));
  await post('control', { privateId: 'identity-0', action: 'pause' });
  const barrier = new Promise((resolve) => harness.server.events.once('command', resolve));
  players[1].attack(1, 0, false, 1); await barrier;
  const step = await (await post('control', { privateId: 'identity-0', action: 'step' })).json();
  assert.equal(step.phase, 'playing'); assert.equal(step.control.owner, 1);
  assert.equal((await post('control', { privateId: 'identity-0', action: 'resume' })).status, 403);
  assert.equal((await post('control', { privateId: 'identity-1', action: 'step' })).status, 200);
  const ownerUpdate = await players[1].waitFor('game_control', (e) => e.args[0].owner === 1);
  assert.equal(ownerUpdate.args[0].paused, true);
});
