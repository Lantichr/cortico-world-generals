import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, observation, startTwoPlayerGame } from './support/harness.mjs';

async function withGame(t, options = {}) {
  const harness = await launch(options);
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const game = await startTwoPlayerGame(harness, { room: options.room ?? 'queue-room' });
  clients.push(...game.players);
  return { harness, game, ...game };
}

async function command(server, fn) {
  const barrier = new Promise((resolve) => server.events.once('command', resolve));
  fn();
  await barrier;
}

test('attack is not acknowledged until one settlement, then its attackIndex is reported', async (t) => {
  const { server, players } = await withGame(t);
  const [a] = players;
  await command(server, () => a.attack(0, 1, false, 1));
  await a.noEvent('game_update', 100);
  server.tick();
  const update = await a.waitFor('game_update');
  assert.equal(update.args[0].attackIndex, 1);
  assert.equal(observation(update.args[0]).turn, 2);
});

test('clear_moves removes only unconsumed actions and never rewinds the reported index', async (t) => {
  const { server, players } = await withGame(t);
  const [a] = players;
  await command(server, () => a.attack(0, 1, false, 1));
  server.tick();
  const first = await a.waitFor('game_update');
  assert.equal(first.args[0].attackIndex, 1);
  await command(server, () => { a.attack(1, 6, false, 2); a.attack(1, 6, false, 3); });
  await command(server, () => a.clearMoves());
  assert.equal(server.state.rooms.get('queue-room').players[0].queue.length, 0);
  server.tick();
  const cleared = await a.waitFor('game_update');
  assert.equal(cleared.args[0].attackIndex, 1);
  await command(server, () => a.attack(0, 1, false, 4));
  server.tick();
  const after = await a.waitFor('game_update');
  assert.equal(after.args[0].attackIndex, 4);
});

test('attackIndex must be a positive increasing integer', async (t) => {
  const { server, players } = await withGame(t);
  const [a] = players;
  a.attack(0, 1, false, 0);
  const zero = await a.waitFor('gio_error');
  assert.equal(zero.args[1].reason, 'invalid_attack_index');
  a.attack(0, 1, false, 1.5);
  const float = await a.waitFor('gio_error');
  assert.equal(float.args[1].reason, 'invalid_attack_index');
  await command(server, () => a.attack(0, 1, false, 5));
  a.attack(0, 1, false, 5);
  const stale = await a.waitFor('gio_error');
  assert.equal(stale.args[1].reason, 'stale_attack_index');
  assert.equal(server.state.rooms.get('queue-room').players[0].queue.length, 1);
  server.tick();
  const update = await a.waitFor('game_update');
  assert.equal(update.args[0].attackIndex, 5);
});

test('network boundary rejects malformed, out-of-bounds, non-adjacent and non-boolean half moves', async (t) => {
  const { server, players } = await withGame(t);
  const [a] = players;
  const attempts = [
    [0.5, 1, false],
    [0, 999, false],
    [0, 2, false],
    [0, 1, 'false'],
  ];
  for (const [from, to, half] of attempts) {
    a.attack(from, to, half, 1);
    const error = await a.waitFor('gio_error');
    assert.equal(error.args[1]?.reason, 'invalid_move');
  }
  assert.equal(server.state.rooms.get('queue-room').players[0].queue.length, 0);
  await command(server, () => a.attack(0, 1, false, 9));
  server.tick();
  const update = await a.waitFor('game_update');
  assert.equal(update.args[0].attackIndex, 9);
});

test('the per-player queue has a hard cap and clear_moves releases it', async (t) => {
  const { server, players } = await withGame(t);
  const [a] = players;
  for (let index = 1; index <= 65; index++) a.attack(0, 1, false, index);
  await new Promise((resolve) => {
    let count = 0;
    const listener = () => {
      count++;
      if (count < 65) return;
      server.events.off('command', listener);
      resolve();
    };
    server.events.on('command', listener);
  });
  const room = server.state.rooms.get('queue-room');
  assert.equal(room.players[0].queue.length, 64);
  const error = await a.waitFor('gio_error');
  assert.equal(error.args[1]?.reason, 'queue_full');
  a.clearMoves();
  await new Promise((resolve) => {
    const listener = () => {
      server.events.off('command', listener);
      resolve();
    };
    server.events.on('command', listener);
  });
  assert.equal(room.players[0].queue.length, 0);
});
