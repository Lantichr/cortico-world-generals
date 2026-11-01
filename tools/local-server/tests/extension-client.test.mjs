import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './support/harness.mjs';

const CLIENT_MODULE = new URL('../../../src/client.ts', import.meta.url).href;

async function waitFor(predicate, timeoutMs = 3000, label = 'event') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('the real city-half GeneralsClient completes the local handshake, lobby and tick', async (t) => {
  const { GeneralsClient } = await import(CLIENT_MODULE);
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const eventsA = [], eventsB = [];
  const a = new GeneralsClient((name, args) => eventsA.push([name, args]), () => {});
  const b = new GeneralsClient((name, args) => eventsB.push([name, args]), () => {});
  t.after(async () => {
    try { await a.stop(); } catch { /* closed */ }
    try { await b.stop(); } catch { /* closed */ }
    await harness.stop();
  });
  await a.start(harness.wsUrl, 3000);
  await b.start(harness.wsUrl, 3000);
  a.send('set_username', 'client-a', 'Client A');
  b.send('set_username', 'client-b', 'Client B');
  await waitFor(() => eventsA.some(([name]) => name === 'error_set_username') && eventsB.some(([name]) => name === 'error_set_username'), 3000, 'username confirmation');
  a.send('join_private', 'extension-room', 'client-a');
  b.send('join_private', 'extension-room', 'client-b');
  await waitFor(() => eventsA.some(([name]) => name === 'queue_update') && eventsB.some(([name]) => name === 'queue_update'), 3000, 'queue_update');
  a.send('set_force_start', 'extension-room', true);
  b.send('set_force_start', 'extension-room', true);
  const startA = await waitFor(() => eventsA.find(([name]) => name === 'game_start'), 3000, 'game_start A');
  const startB = await waitFor(() => eventsB.find(([name]) => name === 'game_start'), 3000, 'game_start B');
  assert.equal(startA[1][0].playerIndex, 0);
  assert.equal(startB[1][0].playerIndex, 1);
  const updateA = await waitFor(() => eventsA.find(([name]) => name === 'game_update'), 3000, 'game_update A');
  assert.equal(updateA[1][0].turn, 1);
  const attackBarrier = new Promise((resolve) => harness.server.events.once('command', resolve));
  a.send('attack', 0, 1, false, 1);
  await attackBarrier;
  harness.server.tick();
  const settled = await waitFor(() => eventsA.find(([name, args]) => name === 'game_update' && args[0].attackIndex === 1), 3000, 'settled update');
  assert.equal(settled[1][0].attackIndex, 1);
  a.send('clear_moves');
  a.send('leave_game');
  await waitFor(() => eventsA.some(([name]) => name === 'queue_left'), 3000, 'queue_left');
});
