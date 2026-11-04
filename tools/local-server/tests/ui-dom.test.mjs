import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { WebSocket } from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './support/harness.mjs';
import { presetScenario } from '../scenarios.mjs';

async function waitFor(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function visible(window, id) {
  return !window.document.getElementById(id).classList.contains('hidden');
}

test('the lobby saves per-seat teams and displays the assigned team without starting a game', async (t) => {
  const harness = await launch({ defaultPlayers: 4 });
  const url = `${harness.address.url}games/ui-team`;
  const html = await fetch(url).then(r => r.text()), app = await fetch(`${harness.address.url}public/app.js`).then(r => r.text());
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(async () => { window.close(); await harness.stop(); });
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.WebSocket = WebSocket;
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.eval(app);
  window.document.getElementById('name-input').value = 'Team host';
  window.document.getElementById('join-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'team lobby');
  const input = window.document.getElementById('teams-input');
  input.value = '1,1,2,2'; input.dispatchEvent(new window.Event('input'));
  window.document.getElementById('save-settings').click();
  await waitFor(() => harness.server.state.rooms.get('ui-team')?.matchKind === 'team', 'team options');
  await waitFor(() => window.document.getElementById('lobby-summary').textContent.includes('团队'), 'team label');
  assert.deepEqual(harness.server.state.rooms.get('ui-team').teams, [0, 0, 1, 1]);
  assert.match(window.document.getElementById('lobby-players').textContent, /队1/);
  assert.equal(harness.server.state.rooms.get('ui-team').phase, 'lobby');
});

test('players beyond the fixed palette get distinct stable colors and keep their numbers', async (t) => {
  const harness = await launch();
  t.after(() => harness.stop());
  const html = await fetch(`${harness.address.url}games/ui-colors`).then((response) => response.text());
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  const dom = new JSDOM(html, { url: `${harness.address.url}games/ui-colors`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.WebSocket = WebSocket;
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.eval(app);
  const zero = window.eval('playerColor(0)');
  const sixteen = window.eval('playerColor(16)');
  const seventeen = window.eval('playerColor(17)');
  assert.notEqual(sixteen, zero);
  assert.notEqual(seventeen, sixteen);
  assert.match(sixteen, /^hsl\(/);
  assert.match(seventeen, /^hsl\(/);
  window.close();
});

test('the real page script drives join, ready, selection, half, queue and leave over a real socket', async (t) => {
  const map = { width: 7, height: 5, generals: [8, 26], mountains: [17], cities: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const companion = await harness.connect('companion');
  t.after(async () => {
    await companion.close();
    await harness.stop();
    window.close();
  });
  const html = await fetch(`${harness.address.url}games/ui-test`).then((response) => response.text());
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  const dom = new JSDOM(html, {
    url: `${harness.address.url}games/ui-test`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.WebSocket = WebSocket;
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  const errors = [];
  window.addEventListener('error', (event) => errors.push(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
  window.eval(app);

  window.document.getElementById('name-input').value = '验收玩家';
  window.document.getElementById('join-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'join lobby');
  await companion.joinAndName('ui-test', 'private-companion', '陪练');
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('2/2'), 'two players');
  companion.send('set_force_start', 'ui-test', true);
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('已准备 1'), 'companion ready');
  window.document.getElementById('ready-button').click();
  await waitFor(() => visible(window, 'game-panel'), 'game panel');
  await waitFor(() => window.document.getElementById('board').childElementCount === 35, 'board cells');
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 1 回合'), 'initial turn');
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} });
  window.document.getElementById('board-wrap').getBoundingClientRect = () => rect(0, 0, 350, 250);
  for (const cell of window.document.querySelectorAll('#board .tile')) {
    const index = Number(cell.dataset.index);
    const x = (index % 7) * 50, y = Math.floor(index / 7) * 50;
    cell.getBoundingClientRect = () => rect(x, y, 50, 50);
  }

  harness.server.tick();
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 2 回合'), 'turn 2');
  const own = window.document.querySelector('.tile.selected');
  assert.ok(own, 'own general starts selected');
  assert.equal(own.dataset.index, '8');
  const target = window.document.querySelector('.tile[data-index="9"]');
  target.click();
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  assert.equal(harness.server.state.rooms.get('ui-test').players[0].queue.length, 1);
  assert.equal(target.classList.contains('target'), true, 'pending arrow target is marked');
  assert.equal(window.document.querySelectorAll('#arrows line.arrow').length, 1, 'pending arrow is drawn');
  const queued = harness.server.state.rooms.get('ui-test').players[0].queue[0];
  assert.equal(queued.half, false);

  harness.server.tick();
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 3 回合'), 'turn 3');
  assert.equal(harness.server.state.rooms.get('ui-test').players[0].queue.length, 0);
  assert.equal(target.classList.contains('target'), false, 'settled arrow target is removed');
  assert.equal(window.document.querySelectorAll('#arrows line.arrow').length, 0, 'settled arrow is removed');

  harness.server.tick();
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 4 回合'), 'turn 4');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  window.document.querySelector('.tile[data-index="8"]').click();
  window.document.getElementById('half-button').click();
  assert.match(window.document.getElementById('half-button').textContent, /开/);
  window.document.querySelector('.tile[data-index="9"]').click();
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  const halfQueued = harness.server.state.rooms.get('ui-test').players[0].queue[0];
  assert.equal(halfQueued.half, true);
  window.document.getElementById('clear-queue').click();
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  assert.equal(harness.server.state.rooms.get('ui-test').players[0].queue.length, 0);

  window.document.getElementById('leave-game').click();
  await waitFor(() => visible(window, 'join-panel'), 'join panel after leave');
  await waitFor(() => (window.document.getElementById('join-message').textContent || '').includes('离开'), 'leave explanation');
  assert.deepEqual(errors, []);
});

async function pageGame(t, { cities = [{ index: 0, armies: 99 }], mountains = [16], useGeneratedMap = false, configure, controlled = false, ...options } = {}) {
  const map = { width: 7, height: 5, generals: [8, 26], mountains, cities, mode: 'standard' };
  const harness = await launch({ mapFactory: useGeneratedMap ? undefined : () => map, ...options });
  const companion = await harness.connect('companion');
  const html = await fetch(`${harness.address.url}games/keys`).then((response) => response.text());
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  const dom = new JSDOM(html, { url: `${harness.address.url}games/keys`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const sockets = [];
  const barrier = { hold: false, queued: [] };
  window.WebSocket = class extends WebSocket {
    constructor(...args) { super(...args); this.index = sockets.length; sockets.push(this); }
    addEventListener(type, listener, options) {
      if (controlled && type === 'message' && this.index > 0) {
        return super.addEventListener(type, (event) => {
          if (barrier.hold && String(event.data).startsWith('42["game_update"')) {
            barrier.queued.push(() => listener.call(this, event));
          } else listener.call(this, event);
        }, options);
      }
      return super.addEventListener(type, listener, options);
    }
  };
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.eval(app);
  t.after(async () => {
    sockets.forEach((socket) => socket.close());
    await companion.close();
    await harness.stop();
    window.close();
  });
  const $ = (id) => window.document.getElementById(id);
  const key = (value) => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: value }));
  const tile = (index) => window.document.querySelector(`#board [data-index="${index}"]`);
  $('name-input').value = '玩家';
  $('join-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'lobby');
  if (configure) await configure({ $, window, harness });
  await companion.joinAndName('keys', 'other-identity', '对手');
  companion.send('set_force_start', 'keys', true);
  $('ready-button').click();
  await waitFor(() => $('turn-label').textContent.includes('第 1 回合'), 'start');
  $('name-input').blur();
  const room = harness.server.state.rooms.get('keys');
  async function advance(count = 1) {
    for (let i = 0; i < count; i++) harness.server.tick();
    const turn = room.game.referee.turn;
    await waitFor(() => $('turn-label').textContent.includes(`第 ${turn} 回合`), 'tick update');
  }
  return { harness, window, $, key, tile, room, advance, sockets, barrier };
}

for (const paused of [false, true]) test(`a real ws drop restores a ${paused ? 'paused' : 'running'} high-turn snapshot and accepts a new move`, async (t) => {
  const { harness, window: page, $, tile, room, advance, sockets, barrier } = await pageGame(t, { controlled: true });
  await advance(20);
  if (paused) {
    $('pause-game').click();
    await waitFor(() => $('clock-status').textContent.includes('已暂停'), 'paused');
  }
  const turn = room.game.referee.turn;
  tile(8).click();
  tile(9).click();
  await waitFor(() => room.players[0].queue.length === 1, 'queued before drop');
  barrier.hold = true;
  sockets[0].terminate();
  await waitFor(() => sockets.length === 2, 'second real socket');
  await waitFor(() => room.players[0].connected && room.players[0].socket, 'server join');
  await waitFor(() => barrier.queued.length > 0, 'game_update cached');
  await waitFor(() => $('queue-count').textContent.includes('待处理 0'), 'local queue cleared');
  tile(8).click();
  tile(9).click();
  assert.equal(room.players[0].queue.length, 0, 'input before snapshot does not reach server');
  barrier.hold = false;
  barrier.queued.splice(0).forEach((deliver) => deliver());
  await waitFor(() => $('turn-label').textContent.includes(`第 ${turn} 回合`), 'high turn');
  if (paused) assert.equal($('clock-status').textContent.includes('已暂停'), true, 'paused restored');
  const before = room.players[0].lastAccepted;
  tile(8).click();
  tile(9).click();
  await waitFor(() => room.players[0].lastAccepted > before, 'new move accepted');
  if (paused) $('step-game').click();
  else harness.server.tick();
  await waitFor(() => room.players[0].lastConsumed > before, 'new move settled');

  const latestTurn = room.game.referee.turn;
  const html = await fetch(`${harness.address.url}games/keys`).then((response) => response.text());
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  const storage = { id: page.localStorage.getItem('generals.local.privateId'), name: page.localStorage.getItem('generals.local.name') };
  sockets.at(-1).terminate();
  await waitFor(() => !room.players[0].connected, 'old page disconnected');
  page.close();
  const fresh = new JSDOM(html, { url: `${harness.address.url}games/keys`, runScripts: 'outside-only', pretendToBeVisual: true });
  const freshSockets = [], freshErrors = [];
  Object.defineProperty(fresh.window, 'crypto', { value: webcrypto, configurable: true });
  fresh.window.WebSocket = class extends WebSocket { constructor(...args) { super(...args); freshSockets.push(this); } };
  fresh.window.fetch = (input, init) => fetch(new URL(input, fresh.window.location.href), init);
  fresh.window.addEventListener('error', (event) => freshErrors.push(String(event.message)));
  fresh.window.addEventListener('unhandledrejection', (event) => freshErrors.push(String(event.reason)));
  fresh.window.localStorage.setItem('generals.local.privateId', storage.id);
  fresh.window.localStorage.setItem('generals.local.name', storage.name);
  fresh.window.sessionStorage.setItem('generals.sessionRoom', 'keys');
  fresh.window.eval(app);
  await waitFor(() => fresh.window.document.getElementById('turn-label').textContent.includes(`第 ${latestTurn} 回合`), 'refresh restores latest turn');
  assert.deepEqual(freshErrors, []);
  fresh.window.close();
});

test('active leave cancels reconnect backoff without racing a terminate click', async (t) => {
  const { harness, window, $, room, sockets } = await pageGame(t, { controlled: true });
  await waitFor(() => room.players[0].connected, 'initial seat');
  sockets[0].terminate();
  await waitFor(() => sockets.length === 2, 'reconnect attempted');
  await waitFor(() => room.players[0].connected, 'reconnected before leave');
  $('leave-game').click();
  await waitFor(() => visible(window, 'join-panel'), 'active leave');
  const count = sockets.length;
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(sockets.length, count, 'active leave cancels further retry');
});

test('rapid keys queue connected future moves into fog, preserve the cursor at mountains and settle one step per tick', async (t) => {
  const { $, key, tile, room, advance } = await pageGame(t);
  await advance(20);
  assert.equal(tile(0).querySelector('.army').textContent, '99', 'neutral city defenders are visible');
  assert.match($('scores').textContent, /可见/);
  assert.match($('scores').textContent, /城市/);
  key('ArrowRight'); // 8 -> 9
  key('ArrowDown'); // known mountain 16: rejected, cursor stays 9
  assert.equal(tile(9).classList.contains('selected'), true);
  key('ArrowRight'); // 9 -> 10, initially fog
  key('d'); // 10 -> 11, initially fog
  await waitFor(() => room.players[0].queue.length === 3, 'three queued keys');
  assert.deepEqual(room.players[0].queue.map(({ from, to }) => [from, to]), [[8, 9], [9, 10], [10, 11]]);
  assert.equal(tile(11).classList.contains('selected'), true);
  assert.equal($('arrows').querySelectorAll('line.arrow').length, 3);
  const size = $('board').style.getPropertyValue('--cell-size');
  for (let remaining = 2; remaining >= 0; remaining--) {
    await advance();
    assert.equal(room.players[0].queue.length, remaining);
    assert.equal($('arrows').querySelectorAll('line.arrow').length, remaining);
    assert.equal($('board').style.getPropertyValue('--cell-size'), size);
  }
  assert.equal(room.game.referee.observe(0).terrain[11], 0);
  assert.match($('board').style.gridTemplateColumns, /var\(--cell-size\)/);
  assert.match($('board').style.gridTemplateRows, /var\(--cell-size\)/);
  $('zoom-in').click();
  assert.ok(parseInt($('board').style.getPropertyValue('--cell-size')) > parseInt(size));
  $('fit-board').click();
  assert.equal($('board').style.getPropertyValue('--cell-size'), size);
});

test('the page caps rapid input and Q clears the server queue without moving the cursor past rejected input', async (t) => {
  const { $, key, tile, room, advance } = await pageGame(t);
  await advance(2);
  for (let i = 0; i < 64; i++) key(i % 2 ? 'a' : 'd');
  key('d');
  await waitFor(() => room.players[0].queue.length === 64, 'full queue');
  assert.equal(tile(8).classList.contains('selected'), true);
  assert.match($('game-message').textContent, /队列已满/);
  key('q');
  await waitFor(() => room.players[0].queue.length === 0, 'clear queue');
  assert.equal($('arrows').querySelectorAll('line.arrow').length, 0);
});

test('a server queue rejection clears dependent moves and restores a currently owned source', async (t) => {
  const { $, key, tile, room, advance } = await pageGame(t, { maxQueue: 1 });
  await advance(2);
  key('d'); key('d');
  await waitFor(() => $('game-message').textContent.includes('已满'), 'rejection');
  await waitFor(() => room.players[0].queue.length === 0, 'rejected chain cleared');
  assert.equal(tile(8).classList.contains('selected'), true);
  assert.equal($('arrows').querySelectorAll('line.arrow').length, 0);
});

test('an uncaptured city stops subsequent moves that require it as their source', async (t) => {
  const { $, key, room, advance } = await pageGame(t, { cities: [{ index: 9, armies: 99 }] });
  await advance(2);
  key('d'); key('d'); key('d');
  await waitFor(() => room.players[0].queue.length === 3, 'queued city route');
  await advance();
  await waitFor(() => room.players[0].queue.length === 0, 'broken route cleared');
  assert.match($('game-message').textContent, /未占领下一步兵源/);
  assert.equal($('arrows').querySelectorAll('line.arrow').length, 0);
});

test('city statistics update on ownership changes and exclude the general', async (t) => {
  const { $, key, room, advance } = await pageGame(t, { cities: [{ index: 9, armies: 0 }] });
  const ownCities = () => $('scores').querySelector('.score.self .score-stat:last-child').textContent;
  assert.equal(ownCities(), '0');
  await advance(4);
  key('d');
  await waitFor(() => room.players[0].queue.length === 1, 'capture city');
  await advance();
  assert.equal(ownCities(), '1');
});

test('right-click splits half the army and subsequent rapid movement uses the remaining column normally', async (t) => {
  const { $, window, key, tile, room, advance } = await pageGame(t);
  await advance(20);
  const originalArmy = room.game.referee.observe(0).armies[8];
  const context = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  tile(9).dispatchEvent(context);
  assert.equal(context.defaultPrevented, true);
  assert.match($('half-button').textContent, /关/);
  assert.equal($('arrows').querySelector('text.half-label').textContent, '50%');
  key('d');
  await waitFor(() => room.players[0].queue.length === 2, 'split then full movement');
  assert.deepEqual(room.players[0].queue.map((move) => move.half), [true, false]);
  await advance();
  const split = room.game.referee.observe(0);
  assert.equal(split.armies[9], Math.floor(originalArmy / 2));
  assert.ok(split.armies[8] >= originalArmy - Math.floor(originalArmy / 2), 'source keeps the other half');
  assert.equal($('arrows').querySelectorAll('text.half-label').length, 0, 'processed split label is removed');
  await advance();
  assert.equal(room.game.referee.observe(0).armies[10], Math.floor(originalArmy / 2) - 1);
});

test('reselecting the source arms half for only the first route step and rejected mountains preserve it', async (t) => {
  const { $, key, tile, room, advance } = await pageGame(t);
  await advance(20);
  tile(8).click();
  assert.equal(tile(8).classList.contains('half-selected'), true);
  $('path-button').click();
  tile(9).click();
  tile(16).click();
  assert.equal(tile(9).classList.contains('selected'), true, 'rejected mountain does not move selection');
  assert.match($('half-button').textContent, /开/);
  tile(10).click();
  $('submit-path').click();
  await waitFor(() => room.players[0].queue.length === 2, 'half route');
  assert.deepEqual(room.players[0].queue.map((move) => move.half), [true, false]);
  assert.match($('half-button').textContent, /关/);
  key('Escape');
  assert.equal($('board').querySelectorAll('.half-selected').length, 0);
});

test('unseen cities and mountains share a question mark until their actual terrain becomes visible', async (t) => {
  const { key, tile, room, advance } = await pageGame(t, { mountains: [5, 16], cities: [{ index: 6, armies: 40 }] });
  for (const index of [5, 6]) {
    assert.equal(tile(index).querySelector('.mark').textContent, '?');
    assert.equal(tile(index).querySelector('.mark svg'), null);
    assert.equal(tile(index).querySelector('.army').textContent, '');
    assert.match(tile(index).title, /未知（城市、山地或视野建筑）/);
  }
  await advance(20);
  for (let i = 0; i < 4; i++) key('d');
  await waitFor(() => room.players[0].queue.length === 4, 'reveal route');
  for (let i = 0; i < 4; i++) await advance();
  assert.equal(tile(5).querySelector('use').getAttribute('href'), '#terrain-mountain');
  assert.equal(tile(6).querySelector('use').getAttribute('href'), '#terrain-city');
  assert.equal(tile(6).querySelector('.army').textContent, '40');
});

test('the lobby saves custom width and height, preserves a draft across ready updates and starts a rectangular game', async (t) => {
  const { $, room } = await pageGame(t, {
    useGeneratedMap: true,
    configure: async ({ $, window, harness }) => {
      $('map-size-auto').checked = false;
      $('map-size-auto').dispatchEvent(new window.Event('change'));
      assert.equal($('width-input').disabled, false);
      for (const [id, value] of [['width-input', '21'], ['height-input', '13']]) {
        $(id).value = value;
        $(id).dispatchEvent(new window.Event('input'));
      }
      $('ready-button').click();
      await waitFor(() => $('lobby-summary').textContent.includes('已准备 1'), 'draft ready update');
      assert.equal($('width-input').value, '21');
      assert.equal($('height-input').value, '13');
      $('save-settings').click();
      await waitFor(() => $('lobby-message').textContent.includes('已保存'), 'saved dimensions');
      const room = harness.server.state.rooms.get('keys');
      assert.equal(room.width, 21); assert.equal(room.height, 13);
      $('ready-button').click();
      await waitFor(() => $('lobby-summary').textContent.includes('已准备 0'), 'ready revoked');
    },
  });
  assert.equal(room.game.mapSpec.width, 21);
  assert.equal(room.game.mapSpec.height, 13);
  assert.equal($('board').children.length, 21 * 13);
  assert.match($('board').style.gridTemplateColumns, /^repeat\(21,/);
  assert.match($('board').style.gridTemplateRows, /^repeat\(13,/);
});

test('history opens the same identity fog replay after restarting the server and supports seeking', async (t) => {
  const replayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-history-'));
  const { $, harness, window, room, advance } = await pageGame(t, { replayDir });
  const id = room.game.replayId;
  await advance(4);
  await fetch(`${harness.address.url}api/rooms/keys/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: window.localStorage.getItem('generals.local.privateId'), action: 'abort', reason: 'operator' }) });
  await harness.stop();
  const restarted = await launch({ port: harness.address.port, replayDir });
  t.after(async () => { await restarted.stop(); fs.rmSync(replayDir, { recursive: true, force: true }); });
  await waitFor(() => $('connection-label').textContent === '已断开' && visible(window, 'join-panel'), 'history after disconnect');
  $('history-button').click();
  await waitFor(() => $('archive-list').children.length || $('archive-message').textContent, 'archive response');
  assert.equal($('archive-list').children.length, 1, $('archive-message').textContent);
  $('archive-list').firstElementChild.click();
  await waitFor(() => $('replay-status').textContent.includes('共 5 帧'), 'saved replay');
  assert.equal($('replay-board').children[26].querySelector('.army').textContent, '');
  $('replay-frame-input').value = '4'; $('replay-seek').click();
  await waitFor(() => $('replay-turn').textContent.includes('（4/5）'), 'seek frame');
  $('replay-prev').click();
  await waitFor(() => $('replay-turn').textContent.includes('（3/5）'), 'previous page');
  $('replay-close').click();
  await waitFor(() => visible(window, 'archive-panel'), 'back to archive');
  await waitFor(() => $('archive-list').children.length === 1, 'archive reload completed');
  const saved = await fetch(`${restarted.address.url}api/replays/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: window.localStorage.getItem('generals.local.privateId') }) });
  assert.equal(saved.status, 200);
});

test('the player clock controls pause, step and change speed over HTTP', async (t) => {
  const { $, room } = await pageGame(t);
  await waitFor(() => !$('pause-game').disabled, 'owner clock control');
  $('pause-game').click();
  await waitFor(() => $('clock-status').textContent.includes('已暂停'), 'paused clock');
  const turn = room.game.referee.turn;
  $('step-game').click();
  await waitFor(() => room.game.referee.turn === turn + 1, 'one tick');
  assert.equal(room.game.paused, true);
  $('live-tick-input').value = '1200';
  $('set-live-speed').click();
  await waitFor(() => $('clock-status').textContent.includes('1200ms'), 'speed changed');
  assert.equal(room.game.referee.turn, turn + 1);
  $('pause-game').click();
  await waitFor(() => $('clock-status').textContent.includes('运行中'), 'resumed clock');
  assert.equal($('step-game').disabled, true);
});

test('the lobby applies a scenario preset and the player sees its initialized city and troops', async (t) => {
  const { $, tile, room } = await pageGame(t, {
    configure: async ({ $ }) => {
      await waitFor(() => $('scenario-select').options.length > 1, 'scenario presets');
      $('scenario-select').value = 'city-general-return';
      $('load-scenario').click();
      await waitFor(() => $('scenario-label').textContent.includes('王城与相邻城市'), 'scenario selected');
      assert.equal($('width-input').disabled, true);
      assert.equal($('seed-input').disabled, true);
      assert.equal($('clear-scenario').disabled, false);
    },
  });
  assert.equal(room.game.mapSpec.width, 9);
  assert.equal(tile(11).querySelector('.army').textContent, '80');
  assert.equal($('scores').querySelector('.score.self .score-stat:last-child').textContent, '1');
});

for (const mode of ['city-state', 'leapfrog', 'defection']) test(`the lobby saves ${mode}, disables incompatible terrain and displays its active rule`, async t => {
  const { $, room } = await pageGame(t, { useGeneratedMap: true, configure: async ({ $, window }) => {
    $('mode-select').value=mode; $('mode-select').dispatchEvent(new window.Event('input')); $('mode-select').dispatchEvent(new window.Event('change'));
    assert.equal($('terrain-lookouts').disabled,true);
    $('seed-input').value='17317';$('save-settings').click();
    await waitFor(()=>$('lobby-message').textContent.includes('已保存'),'saved rule');
  } });
  assert.equal(room.game.mapSpec.mode,mode);
  assert.equal($('rules-label').textContent,{'city-state':'City-State',leapfrog:'Leapfrog',defection:'Defection'}[mode]);
  if(mode==='city-state') assert.ok(Array.from($('board').querySelectorAll('.army')).some(el=>el.textContent==='免费'));
});

test('mixed terrain renders visible buildings, swamp and desert while blocking movement into a lookout',async t=>{
  const { $,tile,key,room }=await pageGame(t,{mapFactory:()=>presetScenario('rules-terrain').map});
  assert.equal(tile(33).querySelector('use').getAttribute('href'),'#terrain-lookout');
  assert.equal(tile(52).querySelector('use').getAttribute('href'),'#terrain-observatory');
  assert.equal(tile(101).querySelector('.mark').textContent,'?');
  assert.ok(tile(47).classList.contains('swamp'));assert.ok(tile(48).classList.contains('desert'));
  tile(32).click();key('ArrowRight');
  assert.equal(room.players[0].queue.length,0);assert.match($('game-message').textContent,/视野建筑/);
});
