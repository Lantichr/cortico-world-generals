import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { launch, startTwoPlayerGame } from './support/harness.mjs';

async function waitFor(predicate, label) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out: ${label}`);
}

test('local display preserves the selected player fog, follows the queue and does not occupy a seat', async (t) => {
  const harness = await launch({ mapFactory: () => ({ width: 7, height: 5, generals: [8, 26], mountains: [], cities: [{ index: 5, armies: 77 }], mode: 'standard' }) });
  const { players } = await startTwoPlayerGame(harness, { room: 'display' });
  let dom;
  t.after(async () => { dom?.window.close(); await Promise.allSettled(players.map((player) => player.close())); await harness.stop(); });
  const url = `${harness.address.url}api/rooms/display/view?player=0`;
  const get = () => fetch(url).then((response) => response.json());
  const initial = await get();
  assert.equal(initial.frame.generals[1], -1);
  assert.equal(initial.frame.armies[26], 0);
  assert.equal(initial.frame.terrain[26], -3);
  assert.deepEqual(initial.frame.cities, []);
  assert.equal(initial.frame.terrain[5], -4);
  assert.equal(JSON.stringify(initial).includes('private-'), false);
  assert.equal('seed' in initial, false);
  assert.equal((await fetch(url, { headers: { Origin: 'http://other.example' } })).status, 403);
  assert.equal((await fetch(url.replace('player=0', 'player=-1'))).status, 400);
  assert.equal((await fetch(url.replace('player=0', 'player=2'))).status, 400);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);

  const html = await fetch(`${harness.address.url}viewer/display`).then((response) => response.text());
  const script = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  dom = new JSDOM(html, { url: `${harness.address.url}viewer/display`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const $ = (id) => window.document.getElementById(id);
  const errors = [];
  window.WebSocket = class { constructor() { throw new Error('display must not open a player connection'); } };
  window.addEventListener('error', (event) => errors.push(event.message));
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.eval(script);
  await waitFor(() => $('board').children.length === 35, 'display board');
  assert.equal($('board').querySelector('[data-index="5"] .mark').textContent, '?');
  assert.equal(harness.server.state.rooms.get('display').players.length, 2);
  harness.server.tick(); harness.server.tick();
  players[0].attack(8, 9, true, 1);
  await waitFor(() => harness.server.state.rooms.get('display').players[0].queue.length === 1, 'queued move');
  await waitFor(() => $('arrows').querySelectorAll('line.arrow').length === 1, 'display queued arrow');
  assert.equal($('board').querySelector('.selected').dataset.index, '9');
  assert.equal($('arrows').querySelector('text.half-label').textContent, '50%');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'd' }));
  assert.equal(harness.server.state.rooms.get('display').players[0].queue.length, 1, 'viewer cannot submit moves');
  harness.server.tick();
  await waitFor(() => $('arrows').querySelectorAll('line.arrow').length === 0, 'consumed arrow');

  $('viewpoint').value = '1';
  $('viewpoint').dispatchEvent(new window.Event('change'));
  await waitFor(() => $('player-label').textContent.includes('Bob'), 'changed viewpoint');
  assert.equal($('board').querySelector('[data-index="8"]').classList.contains('fog'), true);
  assert.equal($('board').querySelector('[data-index="26"]').classList.contains('own'), true);
  assert.equal(harness.server.state.rooms.get('display').players.length, 2);
  assert.deepEqual(errors, []);
});
