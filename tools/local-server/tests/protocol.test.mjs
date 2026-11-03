import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, pair } from './support/harness.mjs';

async function withHarness(t, options = {}) {
  const harness = await launch(options);
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  return {
    harness,
    clients,
    async connect(label) {
      const client = await harness.connect(label);
      clients.push(client);
      return client;
    },
  };
}

test('two real clients see their own lobbyIndex and ready vote, not a shared payload', async (t) => {
  const env = await withHarness(t);
  const [a, b] = await pair(env.harness);
  env.clients.push(a, b);
  a.send('set_force_start', 'room-1', true);
  const [updateA, updateB] = await Promise.all([
    a.waitFor('queue_update'),
    b.waitFor('queue_update'),
  ]);
  assert.equal(updateA.args[0].lobbyIndex, 0);
  assert.equal(updateA.args[0].isForcing, true);
  assert.equal(updateB.args[0].lobbyIndex, 1);
  assert.equal(updateB.args[0].isForcing, false);
  assert.deepEqual(updateA.args[0].numForce, [0]);
  assert.deepEqual(updateB.args[0].numForce, [0]);
  assert.equal(updateA.args[0].numPlayers, 2);
  assert.equal(updateB.args[0].numPlayers, 2);
  await a.noEvent('game_start', 150);
  assert.equal(env.harness.server.state.rooms.get('room-1').phase, 'lobby');
});

test('ready can be revoked and the room does not start under strength', async (t) => {
  const env = await withHarness(t);
  const [a, b] = await pair(env.harness);
  env.clients.push(a, b);
  a.send('set_force_start', 'room-1', true);
  await Promise.all([a.waitFor('queue_update'), b.waitFor('queue_update')]);
  a.send('set_force_start', 'room-1', false);
  const [updateA, updateB] = await Promise.all([
    a.waitFor('queue_update'),
    b.waitFor('queue_update'),
  ]);
  assert.equal(updateA.args[0].isForcing, false);
  assert.equal(updateB.args[0].isForcing, false);
  assert.deepEqual(updateA.args[0].numForce, []);
  assert.deepEqual(updateB.args[0].numForce, []);
  await a.noEvent('game_start', 150);
});

test('a full and fully ready room starts once with per-player game_start and initial frame', async (t) => {
  const env = await withHarness(t);
  const [a, b] = await pair(env.harness);
  env.clients.push(a, b);
  a.send('set_force_start', 'room-1', true);
  b.send('set_force_start', 'room-1', true);
  const [startA, startB, updateA, updateB] = await Promise.all([
    a.waitFor('game_start'), b.waitFor('game_start'),
    a.waitFor('game_update'), b.waitFor('game_update'),
  ]);
  assert.equal(startA.args[0].playerIndex, 0);
  assert.equal(startB.args[0].playerIndex, 1);
  assert.deepEqual(startA.args[0].usernames, ['Alice', 'Bob']);
  assert.deepEqual(startA.args[0].playerColors, [0, 1]);
  assert.deepEqual(startA.args[0].teams, [0, 1]);
  assert.equal(typeof startA.args[0].replay_id, 'string');
  assert.equal(startA.args[0].options.seed, undefined, 'seed must not leak with the started game');
  assert.equal(startA.args[0].turn, 1);
  assert.equal(updateA.args[0].turn, 1);
  assert.equal(updateB.args[0].turn, 1);
  assert.equal(updateA.args[0].attackIndex, 0);
  assert.equal(updateB.args[0].attackIndex, 0);
  assert.equal(updateA.args[0].generals.length, 2);
  assert.equal(updateA.args[0].generals[1], -1);
  assert.equal(updateB.args[0].generals[0], -1);
  assert.equal(env.harness.server.state.rooms.get('room-1').phase, 'playing');
});

test('one player cannot start a room and disconnected lobby seats disappear at grace expiry', async (t) => {
  const env = await withHarness(t, { reconnectGraceMs: 0 });
  const a = await env.connect('p0');
  await a.joinAndName('room-1', 'private-a', 'Alice');
  a.send('set_force_start', 'room-1', true);
  await a.waitFor('queue_update');
  await a.noEvent('game_start', 150);
  const b = await env.connect('p1');
  await b.joinAndName('room-1', 'private-b', 'Bob');
  const joinedUpdate = await a.waitFor('queue_update');
  assert.equal(joinedUpdate.args[0].numPlayers, 2);
  await b.close();
  const update = await a.waitFor('queue_update', (event) => event.args[0].numPlayers === 1, 3000);
  assert.equal(update.args[0].numPlayers, 1);
  assert.deepEqual(update.args[0].usernames, ['Alice']);
  assert.deepEqual(update.args[0].numForce, [0]);
});

test('identity containing an equals sign can set a username and join', async (t) => {
  const env = await withHarness(t);
  const client = await env.connect('p0');
  await client.joinAndName('room-1', 'identity=example', 'Alice');
  const room = env.harness.server.state.rooms.get('room-1');
  assert.equal(room.players.length, 1);
  assert.equal(room.players[0].username, 'Alice');
});

test('parallel use of one private identity is rejected', async (t) => {
  const env = await withHarness(t);
  const a = await env.connect('p0');
  const b = await env.connect('p1');
  await a.joinAndName('room-1', 'private-a', 'Alice');
  b.setUsername('private-a', 'Mallory');
  const reply = await b.waitFor('error_set_username');
  assert.notEqual(reply.args[0], '');
  b.send('join_private', 'room-1', 'private-a');
  const error = await b.waitFor('gio_error');
  assert.match(String(error.args[0]), /身份/);
  assert.equal(env.harness.server.state.rooms.get('room-1').players.length, 1);
});

test('duplicate room usernames are rejected without killing either connection', async (t) => {
  const env = await withHarness(t);
  const [a, b] = await pair(env.harness);
  env.clients.push(a, b);
  b.setUsername('private-b', 'Alice');
  const reply = await b.waitFor('error_set_username');
  assert.notEqual(reply.args[0], '');
  a.send('set_force_start', 'room-1', true);
  const update = await b.waitFor('queue_update');
  assert.equal(update.args[0].isForcing, false);
  assert.equal(env.harness.server.state.rooms.get('room-1').phase, 'lobby');
});

test('unknown events and malformed arguments get error receipts and do not kill the connection', async (t) => {
  const env = await withHarness(t);
  const a = await env.connect('p0');
  a.send('not_a_protocol_event', { value: 1 });
  const unknown = await a.waitFor('gio_error');
  assert.match(String(unknown.args[0]), /未知事件/);
  a.send('join_private', 42, {});
  const malformed = await a.waitFor('gio_error');
  assert.match(String(malformed.args[0]), /join_private/);
  a.send('attack', 0, 1, false, 1);
  const noGame = await a.waitFor('gio_error');
  assert.match(String(noGame.args[0]), /对局/);
  await a.joinAndName('room-1', 'private-a', 'Alice');
  assert.equal(env.harness.server.state.rooms.get('room-1').players.length, 1);
});

test('leaving a lobby sends queue_left and updates remaining seats', async (t) => {
  const env = await withHarness(t);
  const [a, b] = await pair(env.harness);
  env.clients.push(a, b);
  a.leaveGame();
  const left = await a.waitFor('queue_left');
  assert.ok(left);
  const update = await b.waitFor('queue_update');
  assert.equal(update.args[0].numPlayers, 1);
  assert.deepEqual(update.args[0].usernames, ['Bob']);
  assert.equal(update.args[0].lobbyIndex, 0);
});
