import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launch, observation, pair } from './support/harness.mjs';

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
        ...(options.headers ?? {}),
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

test('per-player frames and HTTP routes expose no hidden map, general, seed or private identity', async (t) => {
  const map = {
    width: 5, height: 5, generals: [0, 24],
    cities: [{ index: 12, armies: 40 }], mountains: [13], mode: 'standard',
  };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const players = await harness.connect('p0');
  const opponent = await harness.connect('p1');
  clients.push(players, opponent);
  await players.joinAndName('fog-room', 'private-a', 'Alice');
  await opponent.joinAndName('fog-room', 'private-b', 'Bob');
  players.drain('queue_update'); opponent.drain('queue_update'); players.drain('joined'); opponent.drain('joined');

  const lobby = JSON.parse((await request(harness.address, '/api/rooms/fog-room')).body);
  assert.equal(lobby.phase, 'lobby');
  assert.equal(Number.isInteger(lobby.seed), true);
  assert.equal(Number.isInteger(lobby.roomNumber), true);
  assert.equal(lobby.lobbyIndex, undefined);

  players.send('set_force_start', 'fog-room', true);
  opponent.send('set_force_start', 'fog-room', true);
  const [, , initialA] = await Promise.all([
    players.waitFor('game_start'), opponent.waitFor('game_start'),
    players.waitFor('game_update'), opponent.waitFor('game_update'),
  ]);
  const initial = observation(initialA.args[0]);
  assert.equal(initial.width, 5);
  assert.equal(initial.height, 5);
  assert.equal(initial.terrain[24], -3, 'hidden enemy general is fog, not an owner');
  assert.equal(initial.armies[24], 0, 'hidden armies are zero');
  assert.equal(initial.terrain[12], -4, 'hidden city is a hidden obstacle');
  assert.equal(initial.terrain[13], -4, 'hidden mountain is a hidden obstacle');
  assert.deepEqual(initial.cities, []);
  assert.equal(initial.generals[1], -1);
  assert.equal(initial.terrain[0], 0);
  assert.equal(initial.armies[0] > 0, true);

  const allPackets = [...players.raw, ...opponent.raw].join('\n');
  assert.equal(allPackets.includes('private-a'), false);
  assert.equal(allPackets.includes('private-b'), false);
  const gameStartPackets = allPackets.split('\n').filter((line) => line.includes('"game_start"'));
  assert.equal(gameStartPackets.length > 0, true);
  for (const packet of gameStartPackets) assert.equal(packet.includes('"seed"'), false);

  const publicRoom = JSON.parse((await request(harness.address, '/api/rooms/fog-room')).body);
  assert.equal(publicRoom.phase, 'playing');
  assert.equal('seed' in publicRoom, false, 'seed is hidden after the map exists');
  assert.equal(JSON.stringify(publicRoom).includes('private-a'), false);
  assert.equal(JSON.stringify(publicRoom).includes('private-b'), false);
  assert.equal('game' in publicRoom, false);

  const page = await request(harness.address, '/games/fog-room');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.body, /\/public\/app\.js/);
  assert.equal((await request(harness.address, '/public/app.js')).status, 200);
  assert.equal((await request(harness.address, '/public/styles.css')).status, 200);
  assert.equal((await request(harness.address, '/api/map/fog-room')).status, 404);
  assert.equal((await request(harness.address, '/api/game/fog-room')).status, 404);
  assert.equal((await request(harness.address, '/games/..%2F..%2Fetc')).status, 404);
  const polling = await request(harness.address, '/socket.io/?EIO=4&transport=polling');
  assert.equal(polling.status, 400);
  assert.match(polling.body, /Transport unknown/);

  const badHost = await request(harness.address, '/healthz', { headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  const crossOrigin = await request(harness.address, '/api/rooms/fog-room/options', {
    method: 'POST',
    headers: { Origin: 'http://evil.example' },
    body: JSON.stringify({ privateId: 'private-a', seed: 3 }),
  });
  assert.equal(crossOrigin.status, 403);
});

test('room options require the owner and are only accepted in the lobby', async (t) => {
  const harness = await launch();
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const [owner, guest] = await pair(harness, 'owner-room');
  clients.push(owner, guest);
  const forbidden = await request(harness.address, '/api/rooms/owner-room/options', {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-b', players: 4 }),
  });
  assert.equal(forbidden.status, 403);
  const accepted = await request(harness.address, '/api/rooms/owner-room/options', {
    method: 'POST',
    body: JSON.stringify({ privateId: 'private-a', players: 4, seed: 77, tickMs: 250 }),
  });
  assert.equal(accepted.status, 200);
  const body = JSON.parse(accepted.body);
  assert.equal(body.room.maxPlayers, 4);
  assert.equal(body.room.seed, 77);
  assert.equal(body.room.tickMs, 250);
  const queue = await owner.waitFor('queue_update');
  assert.equal(queue.args[0].playerCap, 4);
  assert.equal(queue.args[0].options.seed, 77);
});
