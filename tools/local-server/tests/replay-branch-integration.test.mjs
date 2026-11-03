import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { webcrypto } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { launch } from './support/harness.mjs';
import { observation } from './support/harness.mjs';
import { refereeAtFrame } from '../replay-branch.mjs';
import { startPractice } from '../practice.mjs';

const MAP = { width: 4, height: 2, generals: [0, 5, 7], cities: [{ index: 2, armies: 3 }],
  mountains: [], mode: 'standard', initialTiles: [{ index: 1, owner: 0, armies: 50 }] };

async function until(predicate, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function post(base, route, body) {
  const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let value = null;
  try { value = await response.json(); } catch { /* empty */ }
  return { status: response.status, value };
}

async function createReplayPage(harness, room, privateId, options = {}) {
  const url = `${harness.address.url}games/${encodeURIComponent(room)}`;
  const [html, app] = await Promise.all([
    fetch(url).then((response) => response.text()),
    fetch(`${harness.address.url}public/app.js`).then((response) => response.text()),
  ]);
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', (error) => {
    const message = String(error?.message ?? error);
    if (/Not implemented: navigation/.test(message)) return;
    errors.push(message);
  });
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  const { window } = dom;
  window.localStorage.setItem('generals.local.privateId', privateId);
  window.localStorage.setItem('generals.local.name', 'A');
  if (options.branchClaim) window.sessionStorage.setItem('generals.branchRoom', room);
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  const calls = [];
  window.fetch = (input, init) => {
    const target = new URL(input, window.location.href);
    if (target.pathname.includes('/branch')) calls.push({ url: target.href, body: init?.body ?? null });
    return fetch(target, init);
  };
  window.eval(app);
  return { dom, window, document: window.document, calls, errors };
}


async function setupThree(t, options = {}) {
  const replayDir = options.replayDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'branch-integration-'));
  const harness = await launch({ replayDir, autoTick: false, defaultPlayers: 3, mapFactory: () => MAP, ...options.launch });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await harness.stop();
    if (!options.keepReplayDir) fs.rmSync(replayDir, { recursive: true, force: true });
  });
  for (const [index, privateId, name] of [[0, 'private-a', 'A'], [1, 'private-b', 'B'], [2, 'private-c', 'C']]) {
    const client = await harness.connect(`p${index}`);
    await client.joinAndName('source-room', privateId, name);
    clients.push(client);
  }
  for (const client of clients) client.drain('queue_update');
  for (const client of clients) client.drain('joined');
  for (const client of clients) client.send('set_force_start', 'source-room', true);
  const [starts, updates] = await Promise.all([
    Promise.all(clients.map((client) => client.waitFor('game_start'))),
    Promise.all(clients.map((client) => client.waitFor('game_update'))),
  ]);
  return { harness, replayDir, clients, starts, updates, replayId: starts[0].args[0].replay_id };
}

async function sourceWithEliminatedSeat(t, map = MAP, launchOptions = {}, attacks = [[1, 2, true, 1], [1, 5, false, 2]]) {
  const context = await setupThree(t, { launch: { mapFactory: () => map, ...launchOptions } });
  const [a, b] = context.clients;
  let lastUpdate = null;
  for (let index = 0; index < attacks.length; index++) {
    const [from, to, half, attackIndex] = attacks[index];
    const command = new Promise((resolve) => context.harness.server.events.once('command', resolve));
    a.attack(from, to, half, attackIndex);
    await command;
    context.harness.server.tick();
    lastUpdate = await a.waitFor('game_update');
    if (index < attacks.length - 1) await b.waitFor('game_update');
  }
  const bLost = await b.waitFor('game_lost');
  assert.equal(observation(lastUpdate.args[0]).generals[1], -1);
  assert.equal(bLost.args[0].finished, false);
  const active = await post(context.harness.address.url, `api/replays/${context.replayId}/branch`, { privateId: 'private-a', frameIndex: 0 });
  assert.equal(active.status, 409);
  const source = await post(context.harness.address.url, 'api/rooms/source-room/control',
    { privateId: 'private-a', action: 'abort', reason: 'operator' });
  assert.equal(source.status, 200);
  await a.waitFor('game_aborted');
  await b.waitFor('game_aborted');
  return context;
}

test('branch creation is participant-only, ended-only, atomic and exposes only short metadata', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const { harness, replayId, clients } = context;
  const [a, b] = clients;
  const sourceFile = path.join(context.replayDir, `${replayId}.jsonl`);
  const before = createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');
  const record = harness.server.state.replays.get(replayId);
  assert.equal(record.result.reason, 'aborted');
  const sourceBytes = fs.readFileSync(sourceFile);

  const outsider = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'not-a-player', frameIndex: 2 });
  assert.equal(outsider.status, 403);

  const badIndex = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 99 });
  assert.equal(badIndex.status, 400);

  const smuggled = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, branchSeed: {} });
  assert.equal(smuggled.status, 400);
  assert.equal(harness.server.state.rooms.size, 1, 'failed branch requests leave no half room');

  const roomName = 'branch-first';
  const response = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: roomName });
  assert.equal(response.status, 200, JSON.stringify(response.value));
  assert.deepEqual(Object.keys(response.value).sort(), ['branch', 'room', 'url']);
  assert.equal(response.value.room, roomName);
  assert.equal(response.value.url, `/games/${roomName}`);
  assert.deepEqual(Object.keys(response.value.branch).sort(), ['frameIndex', 'liveSeats', 'matchKind', 'replayId', 'stateHash', 'turn']);
  assert.equal(response.value.branch.frameIndex, 2);
  assert.equal(response.value.branch.turn, 3);
  assert.equal(response.value.branch.matchKind, 'ffa');
  assert.deepEqual(response.value.branch.liveSeats, [0, 2]);
  const serialized = JSON.stringify(response.value);
  assert.equal(serialized.includes('private-a'), false);
  assert.equal(serialized.includes('branchSeed'), false);
  assert.equal(serialized.includes('mapSpec'), false);

  const room = harness.server.state.rooms.get(roomName);
  assert.equal(room.phase, 'lobby');
  assert.equal(room.maxPlayers, 3);
  assert.equal(room.matchKind, 'ffa');
  assert.equal(room.players.length, 3);
  assert.equal(room.players[1].dead, true);
  assert.equal(room.players[0].privateId, 'private-a');
  assert.equal(room.players[0].reserved, true);
  assert.equal(room.branchSeed.liveSeats.join(','), '0,2');
  assert.equal(room.branchSeed.prefix.length, 2);
  assert.equal(room.branchSeed.mapSpec.width, 4);

  const publicRoom = await (await fetch(`${harness.address.url}api/rooms/${roomName}`)).json();
  assert.equal(publicRoom.requiredPlayers, 2);
  assert.equal(publicRoom.branch.turn, 3);
  assert.equal(publicRoom.players[1].dead, true);
  assert.equal(publicRoom.players[0].name, 'A');
  assert.equal(publicRoom.players[0].reserved, true);
  assert.equal(publicRoom.matchKind, 'ffa');
  assert.equal(Object.hasOwn(publicRoom, 'seed'), false, 'branch lobby does not expose a map seed');

  const collision = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: roomName });
  assert.equal(collision.status, 409);
  const sourceName = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'source-room' });
  assert.equal(sourceName.status, 409);
  const deadSeat = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, seat: 1, room: 'branch-dead-seat' });
  assert.equal(deadSeat.status, 400);
  assert.equal(harness.server.state.rooms.has('branch-dead-seat'), false);
  const chosenSeat = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, seat: 2, room: 'branch-chosen-seat' });
  assert.equal(chosenSeat.status, 200);
  assert.equal(harness.server.state.rooms.get('branch-chosen-seat').branchCreatorSeat, 2);
  assert.equal(harness.server.state.rooms.get('branch-chosen-seat').players[2].reserved, true);
  assert.equal(harness.server.state.rooms.get('branch-chosen-seat').players[2].privateId, 'private-a');
  const deadCreator = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-b', frameIndex: 2, room: 'branch-dead-creator' });
  assert.equal(deadCreator.status, 200);
  assert.equal(harness.server.state.rooms.get('branch-dead-creator').branchCreatorSeat, 0,
    'a creator whose original seat is dead claims the first live seat');
  assert.equal(harness.server.state.rooms.get('branch-dead-creator').players[0].privateId, 'private-b');

  assert.deepEqual(fs.readFileSync(sourceFile), sourceBytes, 'source journal must be untouched');
  assert.equal(createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex'), before);
  assert.equal(harness.server.state.rooms.get('source-room').phase, 'ended');
  assert.equal(record.frames.length, 2);
  assert.equal(a.ws.readyState, 1, 'source creator connection is still bound to the source room');
  assert.equal(b.closed, false);
});

test('an ended replay remains branchable when the same room name was restarted with a different live game', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const reset = await post(harness.address.url, 'api/rooms/source-room/reset', { privateId: 'private-a' });
  assert.equal(reset.status, 200);
  for (const client of [a, b, c]) client.send('set_force_start', 'source-room', true);
  const restarted = await a.waitFor('game_start');
  const newId = restarted.args[0].replay_id;
  assert.notEqual(newId, replayId);
  assert.equal(harness.server.state.rooms.get('source-room').game.replayId, newId);

  const replayView = await post(harness.address.url, `api/replays/${replayId}`, { privateId: 'private-a' });
  assert.equal(replayView.status, 200, JSON.stringify(replayView.value));
  const analysis = await post(harness.address.url, `api/replays/${replayId}/analysis`, { privateId: 'private-a' });
  assert.equal(analysis.status, 200);
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'old-ended-branch' });
  assert.equal(branch.status, 200, JSON.stringify(branch.value));
  assert.equal(harness.server.state.rooms.get('source-room').game.replayId, newId);
  assert.equal(harness.server.state.rooms.get('old-ended-branch').branch.turn, 3);
  assert.equal(harness.server.state.rooms.get('old-ended-branch').players[0].privateId, 'private-a');
});

test('branch reconnect, reset and restart keep the same seed and dead placeholders', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'branch-reset' });
  assert.equal(branch.status, 200);
  const seedHash = harness.server.state.rooms.get('branch-reset').branch.stateHash;
  a.leaveGame(); await a.waitFor('queue_left');
  await a.joinAndName('branch-reset', 'private-a', 'A');
  c.leaveGame(); await c.waitFor('queue_left');
  assert.equal(harness.server.state.identities.has('private-c'), false, 'source identity released before branch join');
  await c.joinAndName('branch-reset', 'private-c', 'C');
  const room = harness.server.state.rooms.get('branch-reset');
  const tokenBeforeStart = room.editToken;
  a.send('set_force_start', 'branch-reset', true);
  c.send('set_force_start', 'branch-reset', true);
  await Promise.all([a.waitFor('game_start'), c.waitFor('game_start'), a.waitFor('game_control', (event) => event.args[0].paused === true)]);
  assert.equal(room.game.paused, true);
  assert.notEqual(room.editToken, tokenBeforeStart, 'edit token rotates on branch start');
  const tokenBeforeReset = room.editToken;

  // A playing branch seat reconnects with the same identity.
  c.ws.terminate();
  await until(() => !room.players[2].socket, 'seat 2 disconnected');
  const c2 = await harness.connect('c-reconnect');
  t.after(() => c2.close());
  const c2Start = c2.waitFor('game_start');
  const c2Username = c2.waitFor('error_set_username');
  c2.setUsername('private-c', 'C');
  assert.equal((await c2Username).args[0], '');
  const c2Joined = c2.waitFor('joined');
  c2.send('join_private', 'branch-reset', 'private-c');
  await c2Joined;
  const resumed = await c2Start;
  assert.equal(resumed.args[0].turn, 3);
  assert.equal(resumed.args[0].playerIndex, 2);
  await c2.waitFor('game_update', (event) => event.args[0].turn === 3);
  assert.equal(room.players[2].privateId, 'private-c');

  const abort = await post(harness.address.url, 'api/rooms/branch-reset/control', { privateId: 'private-a', action: 'abort', reason: 'operator' });
  assert.equal(abort.status, 200);
  await a.waitFor('game_aborted');
  await c2.waitFor('game_aborted');
  assert.equal(room.phase, 'ended');
  const reset = await post(harness.address.url, 'api/rooms/branch-reset/reset', { privateId: 'private-a' });
  assert.equal(reset.status, 200, JSON.stringify(reset.value));
  assert.equal(room.phase, 'lobby');
  assert.equal(room.game, null);
  assert.notEqual(room.editToken, tokenBeforeReset, 'edit token rotates on branch reset');
  assert.equal(room.branch.stateHash, seedHash);
  assert.equal(room.branchSeed.prefix.length, 2);
  assert.equal(room.players.length, 3);
  assert.equal(room.players[1].dead, true);
  assert.equal(room.players[1].socket, null);
  assert.equal(room.players[0].privateId, 'private-a');
  assert.equal(room.players[2].privateId, 'private-c');
  assert.equal(reset.value.room.branch.stateHash, seedHash);

  a.send('set_force_start', 'branch-reset', true);
  c2.send('set_force_start', 'branch-reset', true);
  const [restart, restartControl] = await Promise.all([
    a.waitFor('game_start', (event) => event.args[0].turn === 3),
    a.waitFor('game_control', (event) => event.args[0].paused === true),
  ]);
  assert.equal(restart.args[0].turn, 3);
  assert.equal(restart.args[0].options.players, 3);
  assert.equal(restart.args[0].options.matchKind, 'ffa');
  assert.equal(restartControl.args[0].paused, true);
  assert.equal(room.branchSeed.prefix.length, 2);
  assert.equal(room.branch.stateHash, seedHash);
  assert.equal(room.players.some((player) => player.privateId === 'private-b'), false);
});

test('branch records survive restart and replay/branch again after the parent file is deleted', async (t) => {
  const replayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-persist-'));
  const first = await launch({ replayDir, autoTick: false, defaultPlayers: 3, mapFactory: () => MAP });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await first.stop().catch(() => {});
    fs.rmSync(replayDir, { recursive: true, force: true });
  });
  for (const [index, privateId, name] of [[0, 'private-a', 'A'], [1, 'private-b', 'B'], [2, 'private-c', 'C']]) {
    const client = await first.connect(`persist-${index}`);
    await client.joinAndName('persist-source', privateId, name);
    clients.push(client);
  }
  for (const client of clients) client.drain('queue_update');
  for (const client of clients) client.send('set_force_start', 'persist-source', true);
  const start = await clients[0].waitFor('game_start');
  const sourceId = start.args[0].replay_id;
  await clients[0].waitFor('game_update');
  clients[0].attack(1, 2, true, 1);
  await new Promise((resolve) => first.server.events.once('command', resolve));
  first.server.tick();
  clients[0].attack(1, 5, false, 2);
  await new Promise((resolve) => first.server.events.once('command', resolve));
  first.server.tick();
  await clients[0].waitFor('game_update', (event) => event.args[0].turn === 3);
  await clients[1].waitFor('game_lost');
  assert.equal((await post(first.address.url, 'api/rooms/persist-source/control', { privateId: 'private-a', action: 'abort', reason: 'operator' })).status, 200);
  await clients[0].waitFor('game_aborted');
  const branch = await post(first.address.url, `api/replays/${sourceId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'persist-branch' });
  assert.equal(branch.status, 200);
  const a = clients[0];
  a.leaveGame(); await a.waitFor('queue_left');
  await a.joinAndName('persist-branch', 'private-a', 'A');
  const c = clients[2];
  c.leaveGame(); await c.waitFor('queue_left');
  await c.joinAndName('persist-branch', 'private-c', 'C');
  a.send('set_force_start', 'persist-branch', true);
  c.send('set_force_start', 'persist-branch', true);
  const branchStart = await a.waitFor('game_start');
  const branchId = branchStart.args[0].replay_id;
  await a.waitFor('game_update');
  assert.equal((await post(first.address.url, 'api/rooms/persist-branch/control', { privateId: 'private-a', action: 'resume' })).status, 200);
  first.server.tick();
  await a.waitFor('game_update', (event) => event.args[0].turn === 4);
  assert.equal((await post(first.address.url, 'api/rooms/persist-branch/control', { privateId: 'private-a', action: 'abort', reason: 'operator' })).status, 200);
  await a.waitFor('game_aborted');
  const header = JSON.parse(fs.readFileSync(path.join(replayDir, `${branchId}.jsonl`), 'utf8').split('\n')[0]);
  assert.equal(header.record.branchSeed.prefix.length, 2);
  assert.equal(header.record.branchSeed.mapSpec.width, 4);
  assert.equal(header.record.mapSpec.width, 4);
  assert.match(header.record.metadata.source.engineSha256, /^[0-9a-f]{64}$/);
  assert.match(header.record.metadata.source.rulesEngineSha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(header).includes('private-a'), false, 'journal stores fingerprints, not raw identities');
  await first.stop();
  fs.rmSync(path.join(replayDir, `${sourceId}.jsonl`), { force: true });

  const second = await launch({ replayDir });
  t.after(() => second.stop());
  const list = await post(second.address.url, 'api/replays', { privateId: 'private-a' });
  assert.equal(list.status, 200);
  assert.equal(list.value.replays.some((item) => item.id === branchId), true);
  const replay = await post(second.address.url, `api/replays/${branchId}`, { privateId: 'private-a' });
  assert.equal(replay.status, 200, JSON.stringify(replay.value));
  assert.equal(replay.value.branch.frameIndex, 2);
  assert.equal(replay.value.branch.turn, 3);
  assert.equal(replay.value.frames[0].turn, 3);
  assert.equal(replay.value.frames[1].turn, 4);
  assert.equal(JSON.stringify(replay.value).includes('prefix'), false);
  assert.equal(JSON.stringify(replay.value).includes('branchSeed'), false);
  assert.equal(JSON.stringify(replay.value).includes('private-a'), false);
  const analysis = await post(second.address.url, `api/replays/${branchId}/analysis`, { privateId: 'private-a' });
  assert.equal(analysis.status, 200);
  assert.ok(Array.isArray(analysis.value.records));
  assert.ok(analysis.value.records.some((record) => record.kind === 'settlement' && record.turn === 4));
  const again = await post(second.address.url, `api/replays/${branchId}/branch`, { privateId: 'private-a', frameIndex: 1, room: 'persist-nested' });
  assert.equal(again.status, 200, JSON.stringify(again.value));
  assert.equal(again.value.branch.turn, 4);
  assert.equal(again.value.branch.frameIndex, 1);
  const denied = await post(second.address.url, `api/replays/${branchId}/branch`, { privateId: 'outsider', frameIndex: 0 });
  assert.equal(denied.status, 403);
  assert.equal(second.server.state.rooms.get('persist-nested').branchSeed.prefix.length, 3);
});

test('branch at frame 50 starts exactly at turn 51 and keeps production identical across turn 50', async (t) => {
  const map2 = { width: 4, height: 2, generals: [0, 5], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ autoTick: false, defaultPlayers: 2, mapFactory: () => map2 });
  const clients = [];
  t.after(async () => { await Promise.allSettled(clients.map((client) => client.close())); await harness.stop(); });
  for (const [index, privateId, name] of [[0, 'private-a', 'A'], [1, 'private-b', 'B']]) {
    const client = await harness.connect(`turn50-${index}`);
    await client.joinAndName('turn50-source', privateId, name);
    clients.push(client);
  }
  for (const client of clients) client.drain('queue_update');
  for (const client of clients) client.send('set_force_start', 'turn50-source', true);
  const start = await clients[0].waitFor('game_start');
  const sourceId = start.args[0].replay_id;
  for (let tick = 0; tick < 60; tick++) harness.server.tick();
  assert.equal((await post(harness.address.url, 'api/rooms/turn50-source/control', { privateId: 'private-a', action: 'abort', reason: 'operator' })).status, 200);
  for (const client of clients) { client.drain('game_update'); client.drain('game_control'); client.drain('queue_update'); }
  const record = harness.server.state.replays.get(sourceId);
  assert.equal(record.frames.length, 60);
  const branch = await post(harness.address.url, `api/replays/${sourceId}/branch`, { privateId: 'private-a', frameIndex: 50, room: 'turn50-branch' });
  assert.equal(branch.status, 200, JSON.stringify(branch.value));
  assert.equal(branch.value.branch.turn, 51);
  assert.deepEqual(branch.value.branch.liveSeats, [0, 1]);
  for (const client of clients) {
    client.leaveGame();
    await client.waitFor('queue_left');
    await client.joinAndName('turn50-branch', `private-${client === clients[0] ? 'a' : 'b'}`, client === clients[0] ? 'A' : 'B');
  }
  for (const client of clients) client.send('set_force_start', 'turn50-branch', true);
  const branchStart = await clients[0].waitFor('game_start');
  assert.equal(branchStart.args[0].turn, 51);
  await clients[0].waitFor('game_update', (event) => event.args[0].turn === 51);
  const room = harness.server.state.rooms.get('turn50-branch');
  const expected = refereeAtFrame(record, 50);
  assert.deepEqual(room.game.referee.snapshot(), expected.snapshot());
  assert.equal(room.game.paused, true);
  assert.equal((await post(harness.address.url, 'api/rooms/turn50-branch/control', { privateId: 'private-a', action: 'resume' })).status, 200);
  for (let tick = 0; tick < 10; tick++) {
    harness.server.tick();
    expected.step([null, null]);
    assert.deepEqual(room.game.referee.snapshot(), expected.snapshot(), `diverged after branch tick ${tick + 1}`);
  }
  assert.equal(room.game.referee.turn, 61);
});

test('an unclaimed creator reservation expires instead of blocking a branch lobby forever', async (t) => {
  const context = await sourceWithEliminatedSeat(t, MAP, { branchReservationTtlMs: 300 });
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'branch-reservation' });
  assert.equal(branch.status, 200);
  c.leaveGame(); await c.waitFor('queue_left');
  await c.joinAndName('branch-reservation', 'private-c', 'C');
  const room = harness.server.state.rooms.get('branch-reservation');
  assert.equal(room.players[0].reserved, true);
  assert.equal(room.players[0].privateId, 'private-a');
  await until(() => room.players[0].reserved === false && room.players[0].privateId === null, 'creator reservation expiry', 3000);
  assert.equal(room.players[0].dead, false);
  assert.equal(room.players[0].socket, null);
  assert.equal(room.players[2].privateId, 'private-c');
  assert.equal(room.branchCreatorPrivateId, null);
  const view = await (await fetch(`${harness.address.url}api/rooms/branch-reservation`)).json();
  assert.equal(view.players[0].reserved, undefined);
  assert.equal(JSON.stringify(view).includes('private-a'), false);
  assert.equal(a.ws.readyState, 1, 'source creator identity stays in the source room');
  assert.equal(b.closed, false);
});

test('branch lobby keeps dead seats, starts only live seats, preserves seat count and FFA, and isolates fog', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const sourceBytes = fs.readFileSync(path.join(context.replayDir, `${replayId}.jsonl`));
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'branch-play' });
  assert.equal(branch.status, 200);

  // The creator leaves the ended source room before navigating.
  a.leaveGame();
  await a.waitFor('queue_left');
  // The creator leaves the ended source room before navigating; its old seat is released.
  await until(() => harness.server.state.rooms.get('source-room').players[0].privateId === null, 'source seat released');
  // The queue_left above already consumed the leave; join and reclaim the reserved seat.
  await a.joinAndName('branch-play', 'private-a', 'A');
  c.leaveGame();
  await c.waitFor('queue_left');
  await c.joinAndName('branch-play', 'private-c', 'C');
  const room = harness.server.state.rooms.get('branch-play');
  await until(() => room.players.filter((player) => player.socket).length === 2, 'two branch players');
  assert.equal(room.players.length, 3);
  assert.equal(room.players[1].dead, true);
  assert.equal(room.players[1].socket, null);
  assert.equal(room.players[0].privateId, 'private-a');
  assert.equal(room.players[2].privateId, 'private-c');

  // Leaving a branch lobby clears the live seat in place instead of shifting dead placeholders.
  c.leaveGame(); await c.waitFor('queue_left');
  await until(() => room.players[2].privateId === null, 'seat 2 released');
  assert.equal(room.players.length, 3);
  assert.equal(room.players[1].dead, true);
  await c.joinAndName('branch-play', 'private-c', 'C');
  await until(() => room.players[2].privateId === 'private-c', 'seat 2 reclaimed');

  assert.equal((await post(harness.address.url, 'api/rooms/branch-play/options', { privateId: 'private-a', players: 2 })).status, 400);
  assert.equal((await post(harness.address.url, 'api/rooms/branch-play/options', { privateId: 'private-a', seed: 9 })).status, 400);
  assert.equal((await post(harness.address.url, 'api/rooms/branch-play/scenario', { privateId: 'private-a', preset: 'gather-choke' })).status, 409);
  assert.equal((await post(harness.address.url, 'api/rooms/branch-play/scenario/export', { privateId: 'private-a' })).status, 409);
  const tickSetting = await post(harness.address.url, 'api/rooms/branch-play/options', { privateId: 'private-a', tickMs: 300 });
  assert.equal(tickSetting.status, 200);
  assert.equal(room.tickMs, 300);

  a.send('set_force_start', 'branch-play', true);
  c.send('set_force_start', 'branch-play', true);
  const [aStart, cStart, aUpdate, cUpdate, control] = await Promise.all([
    a.waitFor('game_start'), c.waitFor('game_start'),
    a.waitFor('game_update', (event) => event.args[0].turn === 3),
    c.waitFor('game_update', (event) => event.args[0].turn === 3),
    a.waitFor('game_control', (event) => event.args[0].paused === true),
  ]);
  const start = aStart.args[0];
  assert.equal(start.turn, 3, 'branch game starts at the recorded branch turn');
  assert.equal(start.usernames.length, 3);
  assert.equal(start.options.players, 3);
  assert.equal(start.options.matchKind, 'ffa');
  assert.equal(start.playerIndex, 0);
  assert.equal(cStart.args[0].playerIndex, 2);
  assert.equal(control.args[0].paused, true, 'branch game starts paused');
  assert.equal(aUpdate.args[0].attackIndex, 0);
  assert.equal(cUpdate.args[0].turn, 3);
  assert.equal(room.game.referee.turn, 3);
  assert.equal(room.game.matchKind, 'ffa');
  assert.equal(room.game.referee.playerCount, 3);
  assert.equal(room.game.replay.participants.length, 2);
  assert.equal(room.game.replay.players.length, 3);
  assert.equal(room.game.replay.branchSeed.prefix.length, 2);
  assert.equal(room.phase, 'playing');
  assert.equal(room.game.paused, true);

  const aObs = observation(aUpdate.args[0]);
  const cObs = observation(cUpdate.args[0]);
  assert.equal(cObs.generals[0], -1, 'seat 2 cannot see seat 0 general');
  assert.equal(cObs.terrain[0], -3);
  assert.equal(aObs.terrain[7], 2, 'seat 0 sees the live enemy general through its city');
  assert.notDeepEqual(aObs.terrain, cObs.terrain, 'live seats keep independent fog');
  assert.equal(aObs.generals[1], -1, 'dead seat stays unknown/dead');

  // Resume from the operator and settle a real move from the branch state.
  const resume = await post(harness.address.url, 'api/rooms/branch-play/control', { privateId: 'private-a', action: 'resume' });
  assert.equal(resume.status, 200);
  await a.waitFor('game_control');
  a.attack(0, 1, false, 1);
  await new Promise((resolve) => harness.server.events.once('command', resolve));
  harness.server.tick();
  const aAfter = observation((await a.waitFor('game_update', (event) => event.args[0].turn === 4)).args[0]);
  assert.equal(aAfter.turn, 4);
  assert.equal(room.game.referee.alive[1], false);
  assert.equal(room.players[1].dead, true);
  assert.deepEqual(fs.readFileSync(path.join(context.replayDir, `${replayId}.jsonl`)), sourceBytes, 'source journal bytes stay stable through branch start and settlement');
});

test('an abandoned branch lobby is removed without leaving timers or changing the source', async (t) => {
  const context = await sourceWithEliminatedSeat(t, MAP, { branchRoomTtlMs: 1000 });
  const { harness, replayId } = context;
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'branch-abandoned' });
  assert.equal(branch.status, 200);
  assert.equal(harness.server.state.rooms.has('branch-abandoned'), true);
  await until(() => !harness.server.state.rooms.has('branch-abandoned'), 'branch room cleanup', 4000);
  assert.equal(harness.server.state.rooms.get('source-room').phase, 'ended');
  assert.equal(harness.server.state.replays.get(replayId).branchSeed, undefined);
});

test('city-state, leapfrog, defection and standard branches start and settle through HTTP/WS', async (t) => {
  for (const mode of ['standard', 'city-state', 'leapfrog', 'defection']) {
    const map = { ...MAP, mode, cities: [{ index: 2, armies: mode === 'city-state' ? -1 : 3 }] };
    const context = await sourceWithEliminatedSeat(t, map);
    const { harness, replayId } = context;
    const [a, b, c] = context.clients;
    const roomName = `mode-${mode}`;
    const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: roomName });
    assert.equal(branch.status, 200, `${mode}: ${JSON.stringify(branch.value)}`);
    assert.equal(branch.value.branch.matchKind, 'ffa');
    a.leaveGame(); await a.waitFor('queue_left');
    await a.joinAndName(roomName, 'private-a', 'A');
    c.leaveGame(); await c.waitFor('queue_left');
    await c.joinAndName(roomName, 'private-c', 'C');
    a.send('set_force_start', roomName, true);
    c.send('set_force_start', roomName, true);
    const start = await a.waitFor('game_start');
    assert.equal(start.args[0].turn, 3, mode);
    assert.equal(start.args[0].options.matchKind, 'ffa', mode);
    const control = await a.waitFor('game_control', (event) => event.args[0].paused === true);
    assert.equal(control.args[0].paused, true, mode);
    await a.waitFor('game_update', (event) => event.args[0].turn === 3);
    assert.equal(harness.server.state.rooms.get(roomName).branchSeed.mapSpec.mode, mode);
    assert.equal((await post(harness.address.url, `api/rooms/${roomName}/control`, { privateId: 'private-a', action: 'resume' })).status, 200);
    a.attack(0, 1, false, 1);
    await new Promise((resolve) => harness.server.events.once('command', resolve));
    harness.server.tick();
    const after = observation((await a.waitFor('game_update', (event) => event.args[0].turn === 4)).args[0]);
    assert.equal(after.turn, 4, mode);
    const room = harness.server.state.rooms.get(roomName);
    assert.equal(room.game.referee.turn, 4, mode);
    assert.equal(room.game.matchKind, 'ffa', mode);
    assert.equal(room.players[1].dead, true, mode);
  }
});

test('practice easy joins a branch with 3 slots and 2 live seats and settles a new move', async (t) => {
  const practiceMap = { width: 8, height: 5, generals: [0, 1, 39], cities: [], mountains: [],
    mode: 'standard', initialTiles: [{ index: 0, owner: 0, armies: 50 }] };
  const context = await sourceWithEliminatedSeat(t, practiceMap, {}, [[0, 1, false, 1]]);
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const branchName = 'branch-practice';
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 1, room: branchName });
  assert.equal(branch.status, 200);
  a.leaveGame(); await a.waitFor('queue_left');
  await a.joinAndName(branchName, 'private-a', 'A');
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-practice-log-'));
  const failures = [];
  const practice = await startPractice({ serverUrl: harness.address.url, room: branchName, bots: ['easy'],
    humanSeats: 1, logDir, tickMs: 100, onEvent: (event) => { if (event.kind === 'failure') failures.push(event); } });
  t.after(async () => { await practice.stop(); fs.rmSync(logDir, { recursive: true, force: true }); });
  a.send('set_force_start', branchName, true);
  await practice.joined;
  const room = harness.server.state.rooms.get(branchName);
  await until(() => room.players[2].socket && room.players[2].privateId, 'practice seat 2');
  const [start, control] = await Promise.all([
    a.waitFor('game_start', (event) => event.args[0].turn === 2),
    a.waitFor('game_control', (event) => event.args[0].paused === true),
  ]);
  assert.equal(start.args[0].options.players, 3);
  assert.equal(start.args[0].options.matchKind, 'ffa');
  assert.equal(start.args[0].turn, 2);
  assert.equal(room.maxPlayers, 3);
  assert.equal(room.branchSeed.liveSeats.length, 2);
  assert.equal(room.branchSeed.mapSpec.generals[2], 39, 'practice seat 2 starts away from the source general threat');
  assert.equal(control.args[0].paused, true);
  assert.equal(room.game.paused, true);
  assert.equal((await post(harness.address.url, `api/rooms/${branchName}/control`, { privateId: 'private-a', action: 'resume' })).status, 200);
  assert.equal(room.game.paused, false);
  const companion = practice.companions[0];
  await new Promise((resolve) => {
    if (companion.stats.decisions > 0) return resolve();
    companion.events.once('initialized', resolve);
    setTimeout(resolve, 5000);
  });
  for (let index = 0; index < 200 && companion.stats.sent === 0; index++) {
    harness.server.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(companion.stats.sent > 0, `easy companion submitted a branch move: ${JSON.stringify({ failures, stats: companion.stats, state: companion.state, turn: room.game.referee.turn, paused: room.game.paused, players: room.players.map((p) => ({ seat: p.playerIndex, pid: p.privateId, socket: !!p.socket, ready: p.ready, dead: p.dead })) })}`);
  // `sent` is only the client callback; wait for the server admission before tick.
  await until(() => room.players[2].queue.length > 0, 'practice move admission');
  const move = room.players[2].queue[0];
  const armiesBefore = room.game.referee.snapshot().armies[move.from];
  harness.server.tick();
  await until(() => companion.stats.processed > 0, 'practice move processed');
  const settled = room.game.referee.snapshot();
  assert.equal(settled.terrain[move.to], 2, 'practice move captured the target');
  assert.ok(settled.armies[move.from] < armiesBefore, 'practice move consumed source troops');
  assert.ok(settled.armies[move.to] > 0, 'practice move left troops on the target');
  assert.ok(room.game.replay.frames.some((frame) => frame.moves[2]), 'branch replay records the practice move');
  assert.ok((await a.waitFor('game_update', (event) => event.args[0].turn >= 3)).args[0].turn >= 3);
  assert.equal(room.game.matchKind, 'ffa');
  assert.equal(room.players[1].dead, true);
});

test('branch lobby UI shows dead seats, live-seat count and a disabled map editor', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const { harness, replayId } = context;
  const [a, b, c] = context.clients;
  const branch = await post(harness.address.url, `api/replays/${replayId}/branch`, { privateId: 'private-a', frameIndex: 2, room: 'branch-ui-lobby' });
  assert.equal(branch.status, 200);
  a.leaveGame(); await a.waitFor('queue_left');
  const page = await createReplayPage(harness, 'branch-ui-lobby', 'private-a');
  t.after(() => page.window.close());
  page.document.getElementById('join-button').click();
  await until(() => !page.document.getElementById('lobby-panel').classList.contains('hidden'), 'branch lobby panel');
  await until(() => (page.document.getElementById('branch-info').textContent || '').includes('第 3 回合'), 'branch info');
  assert.equal(page.document.getElementById('branch-info').classList.contains('hidden'), false);
  assert.match(page.document.getElementById('lobby-summary').textContent, /3 席.*存活 2/);
  assert.equal(page.document.querySelectorAll('#lobby-players .player.dead').length, 1);
  assert.match(page.document.querySelector('#lobby-players .player.dead').textContent, /已淘汰/);
  assert.match(page.document.getElementById('settings-hint').textContent, /分支房间/);
  assert.equal(page.document.getElementById('open-editor').disabled, true);
  assert.match(page.document.getElementById('open-editor').title, /分支/);
  assert.equal(page.document.getElementById('players-select').disabled, true);
  assert.equal(page.document.getElementById('tick-input').disabled, false);
});

test('replay UI from a connected ended room releases the old seat before showing the branch link', async (t) => {
  const map2 = { width: 4, height: 2, generals: [0, 5], cities: [], mountains: [], mode: 'standard' };
  const harness = await launch({ autoTick: false, defaultPlayers: 2, mapFactory: () => map2 });
  const page = await createReplayPage(harness, 'ui-source', 'page-a');
  t.after(() => page.window.close());
  const b = await harness.connect('ui-source-b');
  t.after(async () => { await b.close(); await harness.stop(); });
  page.document.getElementById('name-input').value = 'A';
  page.document.getElementById('join-button').click();
  await until(() => !page.document.getElementById('lobby-panel').classList.contains('hidden'), 'page source lobby');
  await b.joinAndName('ui-source', 'private-b', 'B');
  page.document.getElementById('ready-button').click();
  b.send('set_force_start', 'ui-source', true);
  await until(() => !page.document.getElementById('game-panel').classList.contains('hidden'), 'page source game');
  const abort = await post(harness.address.url, 'api/rooms/ui-source/control', { privateId: 'page-a', action: 'abort', reason: 'operator' });
  assert.equal(abort.status, 200);
  await until(() => !page.document.getElementById('result-panel').classList.contains('hidden'), 'page source ended');
  page.document.getElementById('replay-button').click();
  await until(() => !page.document.getElementById('replay-panel').classList.contains('hidden'), 'page replay');
  page.document.getElementById('replay-branch').click();
  await until(() => !page.document.getElementById('replay-branch-link').classList.contains('hidden'), 'page branch link');
  const link = page.document.getElementById('replay-branch-link');
  const target = new URL(link.href, page.window.location.href);
  const branchRoom = decodeURIComponent(target.pathname.split('/').at(-1));
  assert.ok(harness.server.state.rooms.get(branchRoom));
  await until(() => harness.server.state.rooms.get('ui-source').players[0].privateId === null, 'page source seat released');
  assert.equal(harness.server.state.rooms.get('ui-source').phase, 'ended');
  assert.equal(page.window.location.pathname, '/games/ui-source');
  assert.deepEqual(page.errors, []);
});

test('replay UI branches from the selected 1-based frame and keeps the replay on fork errors', async (t) => {
  const context = await sourceWithEliminatedSeat(t);
  const success = await createReplayPage(context.harness, 'source-room', 'private-a');
  t.after(() => success.window.close());
  const page = success;
  page.document.getElementById('history-button').click();
  await until(() => page.document.querySelectorAll('#archive-list button').length > 0, 'history list');
  page.document.querySelector('#archive-list button').click();
  await until(() => !page.document.getElementById('replay-panel').classList.contains('hidden'), 'replay panel');
  await until(() => (page.document.getElementById('replay-turn').textContent || '').includes('第 1 回合'), 'first replay frame');
  page.document.getElementById('replay-next').click();
  await until(() => (page.document.getElementById('replay-turn').textContent || '').includes('第 2 回合'), 'second replay frame');
  page.document.getElementById('replay-branch').click();
  await until(() => page.calls.length > 0, 'branch request');
  const request = page.calls[0];
  assert.equal(JSON.parse(request.body).frameIndex, 1, 'UI sends the 0-based frame for the selected 1-based frame');
  await until(() => !page.document.getElementById('replay-branch-link').classList.contains('hidden'), 'branch link');
  const link = page.document.getElementById('replay-branch-link');
  assert.ok(link.href.includes('/games/'));
  const target = new URL(link.href, page.window.location.href);
  assert.match(target.pathname, /^\/games\//);
  const branchRoom = decodeURIComponent(target.pathname.split('/').at(-1));
  const serverRoom = context.harness.server.state.rooms.get(branchRoom);
  assert.ok(serverRoom, 'branch room exists');
  assert.equal(serverRoom.branch.frameIndex, 1);
  assert.equal(serverRoom.branch.turn, 2);
  assert.equal(serverRoom.branch.liveSeats.length, 3);
  assert.equal(page.window.sessionStorage.getItem('generals.branchRoom'), branchRoom);
  assert.deepEqual(page.errors, []);
  const sourceA = context.clients[0];
  sourceA.leaveGame();
  await sourceA.waitFor('queue_left');
  const claimPage = await createReplayPage(context.harness, branchRoom, 'private-a', { branchClaim: true });
  t.after(() => claimPage.window.close());
  await until(() => !claimPage.document.getElementById('lobby-panel').classList.contains('hidden'), 'claimed branch lobby');
  assert.match(claimPage.document.getElementById('branch-info').textContent, new RegExp(`第 ${serverRoom.branch.turn} 回合`));
  assert.equal(context.harness.server.state.rooms.get(branchRoom).players[0].privateId, 'private-a');

  const winnerMap = { width: 3, height: 2, generals: [0, 5], cities: [], mountains: [], mode: 'standard',
    initialTiles: [{ index: 2, owner: 0, armies: 50 }] };
  const winnerHarness = await launch({ autoTick: false, defaultPlayers: 2, mapFactory: () => winnerMap });
  const winnerClients = [];
  t.after(async () => { await Promise.allSettled(winnerClients.map((client) => client.close())); await winnerHarness.stop(); });
  for (const [index, privateId, name] of [[0, 'winner-a', 'A'], [1, 'winner-b', 'B']]) {
    const client = await winnerHarness.connect(`winner-${index}`);
    await client.joinAndName('winner-room', privateId, name);
    winnerClients.push(client);
  }
  for (const client of winnerClients) client.drain('queue_update');
  for (const client of winnerClients) client.send('set_force_start', 'winner-room', true);
  await Promise.all([winnerClients[0].waitFor('game_start'), winnerClients[1].waitFor('game_start')]);
  winnerClients[0].attack(2, 5, false, 1);
  await new Promise((resolve) => winnerHarness.server.events.once('command', resolve));
  winnerHarness.server.tick();
  await winnerClients[0].waitFor('game_won');
  const errorPage = await createReplayPage(winnerHarness, 'winner-room', 'winner-a');
  t.after(() => errorPage.window.close());
  errorPage.document.getElementById('history-button').click();
  await until(() => errorPage.document.querySelectorAll('#archive-list button').length > 0, 'winner history');
  errorPage.document.querySelector('#archive-list button').click();
  await until(() => !errorPage.document.getElementById('replay-panel').classList.contains('hidden'), 'winner replay');
  errorPage.document.getElementById('replay-next').click();
  await until(() => (errorPage.document.getElementById('replay-turn').textContent || '').includes('第 2 回合'), 'winner final frame');
  errorPage.document.getElementById('replay-branch').click();
  await until(() => /winner|terminal|结束/i.test(errorPage.document.getElementById('replay-message').textContent || ''), 'branch error');
  assert.match(errorPage.document.getElementById('replay-message').textContent, /winner|terminal|结束/i);
  assert.equal(errorPage.document.getElementById('replay-panel').classList.contains('hidden'), false);
  assert.equal(errorPage.document.getElementById('replay-branch-link').classList.contains('hidden'), true);
  assert.equal(errorPage.document.getElementById('replay-branch-link').hasAttribute('href'), false);
  assert.ok((errorPage.document.getElementById('replay-turn').textContent || '').includes('第 2 回合'));
  assert.deepEqual(errorPage.errors, []);
});

