import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalServer } from '../server.mjs';
import { launch, startTwoPlayerGame } from './support/harness.mjs';

test('auto tick advances on its own and stop releases timers, sockets and the port', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ autoTick: true, tickMs: 100, mapFactory: () => map });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
  });
  const { players } = await startTwoPlayerGame(harness, { room: 'timer-room', map });
  clients.push(...players);
  const update = await players[0].waitFor('game_update', (event) => event.args[0].turn >= 2, 2000);
  assert.equal(update.args[0].turn >= 2, true);
  const port = harness.address.port;
  await harness.stop();
  assert.equal(harness.server.address(), null);
  assert.equal(harness.server.state.rooms.size, 0);
  assert.equal(harness.server.state.sockets.size, 0);
  const replacement = createLocalServer({ port, logger: { info() {}, warn() {}, error() {} } });
  await replacement.start();
  assert.equal(replacement.address().port, port);
  await replacement.stop();
});
