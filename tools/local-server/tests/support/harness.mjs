/** Shared real-server harness for protocol and differential tests. */

import { createLocalServer } from '../../server.mjs';
import { ProtocolClient } from './client.mjs';

export const silentLogger = { info() {}, warn() {}, error() {} };

export async function launch(options = {}) {
  const server = createLocalServer({
    port: 0,
    autoTick: false,
    logger: silentLogger,
    ...options,
  });
  const address = await server.start();
  const wsUrl = `ws://${address.host}:${address.port}/socket.io/?EIO=4&transport=websocket`;
  return {
    server,
    address,
    wsUrl,
    async connect(label) {
      const client = new ProtocolClient(wsUrl, label);
      await client.connect();
      return client;
    },
    async stop() {
      await server.stop();
    },
  };
}

export async function join(client, room, privateId, username) {
  return client.joinAndName(room, privateId, username);
}

export async function pair(harness, room = 'room-1') {
  const a = await harness.connect('p0');
  const b = await harness.connect('p1');
  await a.joinAndName(room, 'private-a', 'Alice');
  await b.joinAndName(room, 'private-b', 'Bob');
  // B's admission broadcasts a lobby snapshot to A; start each test after that snapshot.
  a.drain('queue_update');
  a.drain('joined');
  b.drain('queue_update');
  b.drain('joined');
  return [a, b];
}

export async function startTwoPlayerGame(harness, options = {}) {
  const room = options.room ?? 'room-1';
  const map = options.map ?? {
    width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard',
  };
  const server = options.server ?? harness.server;
  const players = options.players ?? await pair(harness, room);
  const [a, b] = players;
  a.send('set_force_start', room, true);
  b.send('set_force_start', room, true);
  const [startA, startB, updateA, updateB] = await Promise.all([
    a.waitFor('game_start'), b.waitFor('game_start'),
    a.waitFor('game_update'), b.waitFor('game_update'),
  ]);
  return { server, room, players, startA, startB, updateA, updateB, map };
}

export function decodeRuns(runs) {
  const values = [];
  for (let i = 0; i < runs.length;) {
    const matching = runs[i++];
    for (let j = 0; j < matching; j++) values.push(0);
    if (i === runs.length) break;
    const count = runs[i++];
    for (let end = i + count; i < end; i++) values.push(runs[i]);
  }
  return values;
}

/** Full-replacement frames are what this server sends; a matching run would mean the test decoded the wrong frame. */
export function observation(update) {
  const map = decodeRuns(update.map_diff);
  const width = map[0], height = map[1], size = width * height;
  if (map.length !== 2 + 2 * size) throw new Error(`unexpected map length ${map.length} for ${width}x${height}`);
  return {
    turn: update.turn,
    width,
    height,
    armies: map.slice(2, 2 + size),
    terrain: map.slice(2 + size, 2 + 2 * size),
    cities: decodeRuns(update.cities_diff),
    generals: [...update.generals],
    scores: update.scores.map((score) => ({ ...score })),
    attackIndex: update.attackIndex,
  };
}

export function assertObservation(actual, expected) {
  const fields = ['turn', 'width', 'height', 'armies', 'terrain', 'cities', 'generals', 'scores'];
  for (const field of fields) {
    const left = JSON.stringify(actual[field]);
    const right = JSON.stringify(expected[field]);
    if (left !== right) throw new Error(`observation ${field} differs:\nactual ${left}\nexpected ${right}`);
  }
}
