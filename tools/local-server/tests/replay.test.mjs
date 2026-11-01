import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launch, observation, startTwoPlayerGame } from './support/harness.mjs';

function request(address, path, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : Buffer.from(options.body);
    const req = http.request({
      host: address.host,
      port: address.port,
      path,
      method: options.method ?? 'GET',
      headers: {
        Host: `${address.host}:${address.port}`,
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': String(body.length) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('replay is per-player, fog-preserving and restricted to participants', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { players, startA } = await startTwoPlayerGame(harness, { room: 'replay-room', map });
  const [a, b] = players;
  clients.push(a, b);
  const replayId = startA.args[0].replay_id;
  assert.equal(typeof replayId, 'string');
  b.leaveGame();
  await b.waitFor('queue_left');
  harness.server.tick();
  await a.waitFor('game_update');
  await a.waitFor('game_won');
  await a.waitFor('game_over');
  assert.equal(harness.server.state.rooms.get('replay-room').phase, 'ended');

  const response = await request(harness.address, `/api/replays/${encodeURIComponent(replayId)}`, {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(response.status, 200);
  const replay = JSON.parse(response.body);
  assert.equal(replay.result.winner, 0);
  assert.equal(replay.frames.length >= 2, true);
  assert.equal(replay.frames[0].turn, 1);
  assert.equal(replay.frames[replay.frames.length - 1].turn, 2);
  for (const frame of replay.frames) {
    assert.equal(frame.generals[1], -1);
    assert.equal(frame.terrain[24], -3);
    assert.equal(frame.armies[24], 0);
    assert.equal(frame.terrain[0], 0);
  }
  const body = response.body;
  assert.equal(body.includes('private-a'), false);
  assert.equal(body.includes('private-b'), false);
  assert.equal(body.includes('"seed"'), false);
  assert.equal(body.includes('mapSpec'), false);
  assert.equal(body.includes('"moves"'), false);

  const guest = await request(harness.address, `/api/replays/${encodeURIComponent(replayId)}`, {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-other' }),
  });
  assert.equal(guest.status, 403);
  const get = await request(harness.address, `/api/replays/${encodeURIComponent(replayId)}`);
  assert.equal(get.status, 405);
  const missing = await request(harness.address, '/api/replays/not-a-replay', {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(missing.status, 404);
});

test('replay frames reconstruct the same per-player observations as the live game', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [{ index: 12, armies: 3 }], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { players, startA, updateA } = await startTwoPlayerGame(harness, { room: 'replay-live', map });
  const [a, b] = players;
  clients.push(a, b);
  const replayId = startA.args[0].replay_id;
  const live = [observation(updateA.args[0])];
  a.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  harness.server.tick();
  live.push(observation((await a.waitFor('game_update')).args[0]));
  b.leaveGame();
  await b.waitFor('queue_left');
  harness.server.tick();
  live.push(observation((await a.waitFor('game_update')).args[0]));
  await a.waitFor('game_won');
  const response = await request(harness.address, `/api/replays/${encodeURIComponent(replayId)}`, {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(response.status, 200);
  const replay = JSON.parse(response.body);
  assert.equal(replay.frames.length, live.length);
  for (let index = 0; index < live.length; index++) {
    assert.deepEqual(replay.frames[index].armies, live[index].armies);
    assert.deepEqual(replay.frames[index].terrain, live[index].terrain);
    assert.deepEqual(replay.frames[index].cities, live[index].cities);
    assert.deepEqual(replay.frames[index].generals, live[index].generals);
    assert.deepEqual(replay.frames[index].scores, live[index].scores);
    assert.equal(replay.frames[index].attackIndex, live[index].attackIndex);
  }
});
