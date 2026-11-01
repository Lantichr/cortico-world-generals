import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { WebSocket } from 'ws';
import { launch } from './support/harness.mjs';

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

async function openUi(harness, room) {
  const html = await fetch(`${harness.address.url}games/${room}`).then((response) => response.text());
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  const dom = new JSDOM(html, {
    url: `${harness.address.url}games/${room}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.WebSocket = WebSocket;
  const realFetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.fetch = realFetch;
  const errors = [];
  window.addEventListener('error', (event) => errors.push(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
  window.eval(app);
  return { window, dom, realFetch, errors };
}

async function startHostGame(harness, room, window) {
  window.document.getElementById('name-input').value = '验收玩家';
  window.document.getElementById('join-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'join lobby');
  const companion = await harness.connect('companion');
  await companion.joinAndName(room, 'private-companion', '陪练');
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('2/2'), 'two players');
  companion.send('set_force_start', room, true);
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('已准备 1'), 'companion ready');
  window.document.getElementById('ready-button').click();
  await waitFor(() => visible(window, 'game-panel'), 'game panel');
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 1 回合'), 'initial turn');
  return companion;
}

async function endBySurrender(harness, companion, window) {
  companion.leaveGame();
  await companion.waitFor('queue_left');
  harness.server.tick();
  await waitFor(() => visible(window, 'result-panel'), 'result panel');
  await waitFor(() => !window.document.getElementById('reset-button').classList.contains('hidden'), 'reset button');
}

function command(server, action) {
  const barrier = new Promise((resolve) => server.events.once('command', resolve));
  action();
  return barrier;
}

async function waitTurn(window, turn) {
  await waitFor(
    () => (window.document.getElementById('turn-label').textContent || '').includes(`第 ${turn} 回合`),
    `turn ${turn}`,
  );
}

/** Both seats stay online: player 1 spends its general army, player 0 captures it. */
async function captureDuel(harness, window, companion) {
  harness.server.tick();
  await waitTurn(window, 2);
  await command(harness.server, () => companion.attack(1, 3, false, 1));
  harness.server.tick();
  await waitTurn(window, 3);
  harness.server.tick();
  await waitTurn(window, 4);
  await command(harness.server, () => companion.attack(1, 3, false, 2));
  harness.server.tick();
  await waitTurn(window, 5);
  await command(harness.server, () => window.document.querySelector('.tile[data-index="1"]').click());
  harness.server.tick();
  await waitFor(() => visible(window, 'result-panel'), 'result panel');
  await waitFor(() => !window.document.getElementById('reset-button').classList.contains('hidden'), 'reset button');
}

function lobbySnapshot({ revision, playerCap, ready = false, seed }) {
  return {
    lobbyIndex: 0,
    owner: 0,
    lobbyRevision: revision,
    isForcing: ready,
    numPlayers: 1,
    numForce: ready ? [0] : [],
    playerCap,
    teamSize: 1,
    teams: [0],
    usernames: ['验收玩家'],
    options: {
      map: null, width: 5, height: 5, game_speed: 0.5, modifiers: [],
      mountain_density: 0.3, public: false, players: playerCap, seed, tickMs: 500,
    },
  };
}

const newerLobby = () => lobbySnapshot({ revision: 20, playerCap: 4, ready: true, seed: 99 });
const staleLobby = () => lobbySnapshot({ revision: 10, playerCap: 2, seed: 1 });
const overwriteLobby = () => lobbySnapshot({ revision: 999, playerCap: 4, ready: true, seed: 77 });

function sendRaw(ws, name, data) {
  ws.send('42' + JSON.stringify([name, data]));
}

test('a late room_reset cannot overwrite a newer lobby update after the event transition', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  const { window, dom, errors } = await openUi(harness, 'reset-event');
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    dom.window.close();
  });
  const companion = await startHostGame(harness, 'reset-event', window);
  clients.push(companion);
  await endBySurrender(harness, companion, window);

  const realFetch = window.fetch;
  let requested = false;
  window.fetch = (input, init) => {
    if (String(input).includes('/reset')) {
      requested = true;
      return new Promise(() => {});
    }
    return realFetch(input, init);
  };
  window.document.getElementById('reset-button').click();
  await waitFor(() => requested, 'reset HTTP request');
  const privateId = window.localStorage.getItem('generals.local.privateId');
  const response = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/reset-event/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId }),
  });
  assert.equal(response.status, 200);
  await waitFor(() => visible(window, 'lobby-panel'), 'lobby after room_reset');
  assert.equal(visible(window, 'result-panel'), false);

  const room = harness.server.state.rooms.get('reset-event');
  const host = room.players.find((player) => player.socket);
  const resetVersion = room.lobbyRevision;
  sendRaw(host.socket.ws, 'queue_update', newerLobby());
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('1/4'), 'newer lobby options');
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('已准备 1'), 'newer ready vote');
  assert.equal(window.document.getElementById('players-select').value, '4');
  assert.equal(window.document.getElementById('ready-button').textContent, '取消准备');

  sendRaw(host.socket.ws, 'room_reset', {
    room: 'reset-event',
    lobbyVersion: resetVersion,
    lobby: staleLobby(),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(window.document.getElementById('lobby-summary').textContent, /1\/4/);
  assert.match(window.document.getElementById('lobby-summary').textContent, /已准备 1/);
  assert.equal(window.document.getElementById('players-select').value, '4');
  assert.deepEqual(errors, []);
});

test('a late HTTP reset snapshot cannot overwrite a newer lobby update', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  const { window, dom, realFetch, errors } = await openUi(harness, 'reset-response');
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    dom.window.close();
  });
  const companion = await startHostGame(harness, 'reset-response', window);
  clients.push(companion);
  await endBySurrender(harness, companion, window);

  const room = harness.server.state.rooms.get('reset-response');
  const host = room.players.find((player) => player.socket);
  sendRaw(host.socket.ws, 'queue_update', newerLobby());
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(visible(window, 'result-panel'), true, 'ordinary queue_update is not a reset');
  assert.equal(visible(window, 'lobby-panel'), false, 'ordinary queue_update does not enter the lobby');

  window.fetch = async (input, init) => {
    if (String(input).includes('/reset')) {
      return new Response(JSON.stringify({ ok: true, lobbyVersion: 10, lobby: staleLobby() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return realFetch(input, init);
  };
  window.document.getElementById('reset-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'lobby from reset response');
  assert.equal(visible(window, 'result-panel'), false);
  assert.match(window.document.getElementById('lobby-summary').textContent, /1\/4/);
  assert.match(window.document.getElementById('lobby-summary').textContent, /已准备 1/);
  assert.equal(window.document.getElementById('players-select').value, '4');
  assert.equal(harness.server.state.rooms.get('reset-response').phase, 'ended');
  assert.deepEqual(errors, []);
});

test('an old reset response is ignored after rejoining the same existing room', async (t) => {
  const map = { width: 2, height: 2, generals: [0, 1], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  const { window, dom, realFetch, errors } = await openUi(harness, 'reset-rejoin');
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    dom.window.close();
  });
  const companion = await startHostGame(harness, 'reset-rejoin', window);
  clients.push(companion);
  await captureDuel(harness, window, companion);
  const roomNumber = harness.server.state.rooms.get('reset-rejoin').lobbyIndex;

  let resolveReset;
  const pending = new Promise((resolve) => { resolveReset = resolve; });
  let requested = false;
  window.fetch = (input, init) => {
    if (String(input).includes('/reset')) {
      requested = true;
      return pending;
    }
    return realFetch(input, init);
  };
  window.document.getElementById('reset-button').click();
  await waitFor(() => requested, 'reset HTTP request');
  window.document.getElementById('leave-result').click();
  await waitFor(() => visible(window, 'join-panel'), 'join panel after leave');

  // The other player remains online, takes ownership and resets; the room object and roomNumber stay the same.
  const resetResponse = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/reset-rejoin/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-companion' }),
  });
  assert.equal(resetResponse.status, 200);
  const room = harness.server.state.rooms.get('reset-rejoin');
  assert.equal(room.lobbyIndex, roomNumber);
  assert.equal(room.phase, 'lobby');

  window.document.getElementById('join-button').click();
  await waitFor(() => visible(window, 'lobby-panel'), 'lobby after rejoin');
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('2/2'), 'rejoined two players');
  assert.equal(window.document.getElementById('players-select').value, '2');
  assert.equal(window.document.getElementById('ready-button').textContent, '准备');

  resolveReset(new Response(JSON.stringify({
    ok: true,
    roomNumber,
    lobbyVersion: 999,
    lobby: overwriteLobby(),
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(visible(window, 'lobby-panel'), true);
  assert.match(window.document.getElementById('lobby-summary').textContent, /2\/2/);
  assert.equal(window.document.getElementById('players-select').value, '2');
  assert.equal(window.document.getElementById('ready-button').textContent, '准备');
  assert.deepEqual(errors, []);
});

test('an old reset response is ignored after a new game starts and ends', async (t) => {
  const map = { width: 2, height: 2, generals: [0, 1], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  const { window, dom, realFetch, errors } = await openUi(harness, 'reset-newgame');
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    dom.window.close();
  });
  const companion = await startHostGame(harness, 'reset-newgame', window);
  clients.push(companion);
  await captureDuel(harness, window, companion);

  let resolveReset;
  const pending = new Promise((resolve) => { resolveReset = resolve; });
  let requested = false;
  window.fetch = (input, init) => {
    if (String(input).includes('/reset')) {
      requested = true;
      return pending;
    }
    return realFetch(input, init);
  };
  window.document.getElementById('reset-button').click();
  await waitFor(() => requested, 'reset HTTP request');
  const privateId = window.localStorage.getItem('generals.local.privateId');
  const response = await fetch(`http://${harness.address.host}:${harness.address.port}/api/rooms/reset-newgame/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId }),
  });
  assert.equal(response.status, 200);
  const room = harness.server.state.rooms.get('reset-newgame');
  const resetVersion = room.lobbyRevision;
  await waitFor(() => visible(window, 'lobby-panel'), 'lobby after real reset');

  companion.send('set_force_start', 'reset-newgame', true);
  await waitFor(() => (window.document.getElementById('lobby-summary').textContent || '').includes('已准备 1'), 'new game ready');
  window.document.getElementById('ready-button').click();
  await waitFor(() => visible(window, 'game-panel'), 'new game panel');
  await waitFor(() => (window.document.getElementById('turn-label').textContent || '').includes('第 1 回合'), 'new game turn 1');

  companion.leaveGame();
  await companion.waitFor('queue_left');
  harness.server.tick();
  await waitFor(() => visible(window, 'result-panel'), 'new game result');
  const roomNumber = room.lobbyIndex;
  resolveReset(new Response(JSON.stringify({
    ok: true,
    roomNumber,
    lobbyVersion: resetVersion,
    lobby: overwriteLobby(),
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(visible(window, 'result-panel'), true);
  assert.equal(visible(window, 'lobby-panel'), false);
  assert.equal(harness.server.state.rooms.get('reset-newgame').phase, 'ended');
  assert.deepEqual(errors, []);
});

test('a pending reset response and a late room_reset cannot change the state after leaving', async (t) => {
  const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ mapFactory: () => map });
  const clients = [];
  const { window, dom, realFetch, errors } = await openUi(harness, 'reset-leave');
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    dom.window.close();
  });
  const companion = await startHostGame(harness, 'reset-leave', window);
  clients.push(companion);
  await endBySurrender(harness, companion, window);

  const room = harness.server.state.rooms.get('reset-leave');
  const hostWs = room.players.find((player) => player.socket).socket.ws;
  const resetVersion = room.lobbyRevision;
  let resolveReset;
  const pending = new Promise((resolve) => { resolveReset = resolve; });
  let requested = false;
  window.fetch = (input, init) => {
    if (String(input).includes('/reset')) {
      requested = true;
      return pending;
    }
    return realFetch(input, init);
  };
  window.document.getElementById('reset-button').click();
  await waitFor(() => requested, 'reset HTTP request');
  window.document.getElementById('leave-result').click();
  await waitFor(() => visible(window, 'join-panel'), 'join panel after leave');

  sendRaw(hostWs, 'room_reset', {
    room: 'reset-leave',
    lobbyVersion: resetVersion,
    lobby: staleLobby(),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(visible(window, 'join-panel'), true);
  assert.equal(visible(window, 'lobby-panel'), false);

  resolveReset(new Response(JSON.stringify({
    ok: true,
    lobbyVersion: resetVersion,
    lobby: staleLobby(),
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(visible(window, 'join-panel'), true);
  assert.equal(visible(window, 'lobby-panel'), false);
  assert.deepEqual(errors, []);
});
