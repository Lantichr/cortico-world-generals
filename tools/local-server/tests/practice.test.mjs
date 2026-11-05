import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createPolicy, profiles, verifiedPolicy, resolveProfile } from '../practice/profiles.mjs';
import { startPractice, parsePracticeArgs } from '../practice.mjs';
import { localOrigin, startCompanion } from '../practice/companion.mjs';
import { playServerGame } from '../tournament.mjs';
import { launch } from './support/harness.mjs';
import { ProtocolClient } from '../socket-client.mjs';

const agent = fileURLToPath(new URL('../practice/rpc-agent.mjs', import.meta.url));
const fourProfiles = ['city-half-1', 'hard', 'medium', 'easy'];
const adjacent = { id: 'practice-adjacent', width: 3, height: 3, generals: [0, 1], cities: [], mountains: [], mode: 'standard',
  initialTiles: [{ index: 0, owner: 0, armies: 100 }, { index: 1, owner: 1, armies: 5 }] };
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-practice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function until(predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('frozen old and new profiles verify every source and retain their separate commit provenance', () => {
  assert.equal(verifiedPolicy('s1-old').manifest.commit, '22c9f9bd7280f00c618eb0ca31acb6d167c70449');
  assert.equal(verifiedPolicy('s1-new').manifest.commit, '45d5572bc2f7cf02a134be92f88d13d945c03dcd');
});

test('naive expands at most once per four turns and does not gather or attack cities', async t => {
  const policy = await createPolicy('naive', { gameId: 'naive', width: 3, height: 3, playerCount: 2, playerIndex: 0 });
  t.after(() => policy.close());
  const o = { width: 3, height: 3, terrain: [0, -1, -1, -1, -1, -1, -1, -1, 1], armies: [20, 0, 0, 0, 0, 0, 0, 0, 5],
    cities: [1], generals: [0, 8], scores: [] };
  for (let turn = 1; turn <= 8; turn++) {
    const result = await policy.step({ ...o, turn });
    assert.deepEqual(result.move, turn % 4 === 0 ? { from: 0, to: 3, half: false } : null);
  }
});

for (const profile of Object.keys(profiles)) test(`${profile} plays through a real RPC worker and socket referee`, async t => {
  const dir = temp(t), roster = [profile, 'opponent'].map((id, index) => ({ id, modes: ['duel', 'ffa'],
    command: [process.execPath, agent, '--profile', index ? 'easy' : profile], version: profiles[index ? 'easy' : profile].implementation }));
  const result = await playServerGame({ id: `practice-${profile}`, format: 'duel', seed: 101, players: roster.map(r => r.id), map: adjacent },
    roster, dir, { policy: { maxTurns: 30, deadlineMs: 10000, hardWatchdogMs: 15000 } });
  assert.equal(result.valid, true, result.error);
  if (profile === 'city-half-1') {
    assert.equal(result.stats[0].moves, 0, 'No S2 intent is supplied by this standalone companion');
    assert.equal(result.implementations[0], profiles[profile].implementation);
    return;
  }
  assert.equal(result.winner, 0, JSON.stringify(result));
  assert.ok(result.stats[0].moves > 0);
  assert.equal(result.implementations[0], profiles[profile].implementation);
});

test('all four profiles compete in a four-seat socket tournament without a Persona or model', async t => {
  const dir = temp(t), roster = fourProfiles.map(id => ({ id, modes: ['duel', 'ffa'],
    command: [process.execPath, agent, '--profile', id], version: profiles[id].implementation }));
  const map = { id: 'four-practice', width: 3, height: 3, generals: [0, 2, 6, 8], cities: [], mountains: [],
    initialTiles: [0, 2, 6, 8].map((index, owner) => ({ index, owner, armies: owner === 1 ? 200 : 5 })) };
  const result = await playServerGame({ id: 'four-profiles', format: 'ffa', seed: 102, players: roster.map(r => r.id), map }, roster, dir,
    { policy: { maxTurns: 80, deadlineMs: 10000, hardWatchdogMs: 15000 } });
  assert.equal(result.valid, true, result.error); assert.notEqual(result.winner, null, JSON.stringify(result));
  assert.ok(result.stats.every(s => s.steps > 0));
  assert.deepEqual(result.implementations, fourProfiles.map(id => profiles[id].implementation));
});

for (const profile of Object.keys(profiles)) test(`${profile} live companion joins, votes, settles a move and stops`, async t => {
  const dir = temp(t), h = await launch({ mapFactory: () => ({ ...adjacent,
    initialTiles: [{ index: 0, owner: 0, armies: 5 }, { index: 1, owner: 1, armies: 100 }] }) });
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); });
  const human = await h.connect('human'); await human.joinAndName('practice', 'human', 'Human');
  const trace = [];
  companion = await startCompanion({ serverUrl: h.address.url, room: 'practice', profile, logDir: dir, onEvent: e => trace.push(e) });
  human.send('set_force_start', 'practice', true);
  await human.waitFor('game_start'); await human.waitFor('game_update');
  await until(() => trace.some(e => e.kind === 'decision' && e.turn === 1), 'first real decision');
  if (profile === 'city-half-1') {
    for (let turn = 2; turn <= 5; turn++) {
      h.server.tick(); await human.waitFor('game_update');
      await until(() => trace.some(e => e.kind === 'decision' && e.turn === turn), `idle decision ${turn}`);
    }
    assert.equal(companion.stats.sent, 0, 'Task-only city-half has no implicit standalone S2');
    await companion.stop();
    return;
  }
  for (let i = 0; i < 30 && companion.stats.sent === 0; i++) {
    h.server.tick(); const update = await human.waitFor('game_update'), turn = update.args[0].turn;
    await until(() => trace.some(e => e.kind === 'decision' && e.turn === turn), `decision ${turn}`);
  }
  assert.ok(companion.stats.sent > 0, JSON.stringify(trace));
  // The admission packet may arrive after the decision callback.
  await until(() => h.server.state.rooms.get('practice').players[1].queue.length > 0, 'move admission');
  h.server.tick();
  await until(() => companion.stats.processed > 0, 'server processing feedback');
  const state = await fetch(`${h.address.url}api/rooms/practice`).then(r => r.json());
  assert.equal(state.owner, 0);
  await companion.stop(); assert.equal(companion.state.stopped, true);
});

test('a decision waiting for worker initialization is discarded when newer socket frames arrive', async t => {
  const dir = temp(t), h = await launch({ mapFactory: () => ({ ...adjacent,
    initialTiles: [{ index: 0, owner: 0, armies: 5 }, { index: 1, owner: 1, armies: 100 }] }) });
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); });
  const human = await h.connect('human'); await human.joinAndName('stale', 'human', 'Human');
  const trace = [];
  companion = await startCompanion({ serverUrl: h.address.url, room: 'stale', profile: 's1-new', logDir: dir, onEvent: e => trace.push(e) });
  human.send('set_force_start', 'stale', true); await human.waitFor('game_start'); await human.waitFor('game_update');
  await until(() => trace.some(e => e.kind === 'started'), 'worker start');
  h.server.tick(); h.server.tick();
  await until(() => trace.some(e => e.kind === 'sent'), 'fresh action');
  assert.ok(companion.stats.stale >= 1);
  assert.ok(trace.filter(e => e.kind === 'sent').every(e => e.turn === 3));
});

test('paused live companions stop sending across manual steps and resume on fresh turns', async t => {
  const dir = temp(t), h = await launch({ mapFactory: () => ({ width: 5, height: 5, generals: [0, 24], cities: [], mountains: [],
    initialTiles: [{ index: 0, owner: 0, armies: 5 }, { index: 24, owner: 1, armies: 60 }] }) });
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); });
  const human = await h.connect('human'); await human.joinAndName('pause', 'human', 'Human');
  const trace = [];
  companion = await startCompanion({ serverUrl: h.address.url, room: 'pause', profile: 'easy', logDir: dir, onEvent: e => trace.push(e) });
  human.send('set_force_start', 'pause', true); await human.waitFor('game_start'); await human.waitFor('game_update');
  await until(() => trace.some(e => e.kind === 'decision'), 'initial decision');
  const control = async body => {
    const response = await fetch(`${h.address.url}api/rooms/pause/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateId: 'human', ...body }) });
    assert.equal(response.status, 200); return response.json();
  };
  await control({ action: 'pause' }); await until(() => companion.state.paused, 'pause notification');
  const before = companion.stats.sent;
  await control({ action: 'step', count: 8 });
  await until(() => companion.state.turn === 9, 'paused frames');
  assert.equal(companion.stats.sent, before);
  await control({ action: 'resume' }); await until(() => !companion.state.paused, 'resume notification');
  for (let i = 0; i < 4 && companion.stats.sent === before; i++) {
    h.server.tick(); const update = await human.waitFor('game_update', e => e.args[0].turn >= 10), turn = update.args[0].turn;
    await until(() => trace.some(e => e.kind === 'decision' && e.turn === turn), `resumed decision ${turn}`);
  }
  assert.ok(companion.stats.sent > before);
});

test('pause and resume invalidate a pending decision even when the board turn does not change', async t => {
  const dir = temp(t), h = await launch({ mapFactory: () => ({ ...adjacent,
    initialTiles: [{ index: 0, owner: 0, armies: 5 }, { index: 1, owner: 1, armies: 100 }] }) });
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); });
  const human = await h.connect('human'); await human.joinAndName('epoch', 'human', 'Human');
  const trace = [];
  companion = await startCompanion({ serverUrl: h.address.url, room: 'epoch', profile: 's1-old', logDir: dir, onEvent: e => trace.push(e) });
  human.send('set_force_start', 'epoch', true); await human.waitFor('game_start'); await human.waitFor('game_update');
  await until(() => trace.some(e => e.kind === 'started'), 'worker startup');
  for (const action of ['pause', 'resume']) {
    const response = await fetch(`${h.address.url}api/rooms/epoch/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateId: 'human', action }) });
    assert.equal(response.status, 200);
    await until(() => companion.state.paused === (action === 'pause'), action);
  }
  await until(() => companion.stats.stale > 0, 'invalidated control revision');
  assert.equal(companion.stats.sent, 0);
  h.server.tick(); await until(() => companion.stats.sent > 0, 'fresh post-resume move');
  assert.ok(trace.filter(e => e.kind === 'sent').every(e => e.turn === 2));
});

test('a room reset prepares the same companion seat with a new isolated policy game', async t => {
  const dir = temp(t), h = await launch({ mapFactory: () => ({ ...adjacent,
    initialTiles: [{ index: 0, owner: 0, armies: 5 }, { index: 1, owner: 1, armies: 100 }] }) });
  let companion;
  t.after(async () => { await companion?.stop(); await h.stop(); });
  const human = await h.connect('human'); await human.joinAndName('again', 'human', 'Human');
  const trace = [];
  companion = await startCompanion({ serverUrl: h.address.url, room: 'again', profile: 'easy', logDir: dir, onEvent: e => trace.push(e) });
  for (let round = 0; round < 2; round++) {
    const before = companion.stats.sent;
    human.send('set_force_start', 'again', true); await human.waitFor('game_start'); await human.waitFor('game_update');
    await until(() => trace.filter(e => e.kind === 'started').length > round, `round ${round} worker`);
    const baseline = trace.filter(e => e.kind === 'started').at(-1).gameId;
    for (let i = 0; i < 5 && companion.stats.sent === before; i++) {
      const turn = h.server.state.rooms.get('again').game.referee.turn;
      await until(() => trace.some(e => e.kind === 'decision' && e.turn === turn && e.gameId === baseline), `round ${round} decision ${turn}`);
      if (companion.stats.sent === before) h.server.tick();
    }
    await until(() => h.server.state.rooms.get('again').players[1].queue.length > 0, 'winning move admission');
    h.server.tick(); await human.waitFor('game_over');
    if (round === 0) {
      const response = await fetch(`${h.address.url}api/rooms/again/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ privateId: 'human' }) });
      assert.equal(response.status, 200); await human.waitFor('room_reset');
      await until(() => h.server.state.rooms.get('again').players[1].ready, 'renewed ready vote');
    }
    assert.ok(baseline);
  }
  const games = trace.filter(e => e.kind === 'started').map(e => e.gameId);
  assert.equal(new Set(games).size, 2);
});

test('human enters first, remains the four-player owner and receives three distinct ready companions', async t => {
  const dir = temp(t), session = await startPractice({ bots: ['s1-old', 's1-new', 'easy'], port: 0, logDir: dir,
    replayDir: path.join(dir, 'replays'), serverOptions: { autoTick: false } });
  t.after(() => session.stop());
  assert.equal((await fetch(`${session.serverUrl}api/rooms/practice`)).status, 404);
  const human = new ProtocolClient(`${session.serverUrl.replace('http:', 'ws:')}socket.io/?EIO=4&transport=websocket`);
  await human.connect(); t.after(() => human.close());
  const admission = await human.joinAndName('practice', 'practice-human', 'Human');
  assert.equal(admission.update.args[0].playerCap, 4);
  await session.joined;
  const lobby = await fetch(`${session.serverUrl}api/rooms/practice`).then(r => r.json());
  assert.equal(lobby.owner, 0); assert.equal(lobby.players.length, 4);
  await until(() => session.server.state.rooms.get('practice').players.slice(1).every(p => p.ready), 'ready votes');
  assert.equal(lobby.players[0].name, 'Human');
});

test('launcher can be stopped while waiting for humans without leaving a port or seats', async t => {
  const dir = temp(t), session = await startPractice({ bots: ['easy'], port: 0, logDir: dir, replayDir: path.join(dir, 'replays') });
  await session.stop(); assert.equal(session.server.address(), null);
  await assert.rejects(session.joined, /stopped/);
});

test('machine-only live launcher finishes a four-profile game and releases its owned server', async t => {
  const dir = temp(t), trace = [], session = await startPractice({ bots: fourProfiles, humanSeats: 0, port: 0,
    logDir: dir, replayDir: path.join(dir, 'replays'), onEvent: e => trace.push(e),
    serverOptions: { autoTick: false, mapFactory: () => ({ width: 3, height: 3, generals: [0, 2, 6, 8], mountains: [], cities: [],
      initialTiles: [0, 2, 6, 8].map((index, owner) => ({ index, owner, armies: owner === 1 ? 200 : 5 })) }) } });
  t.after(() => session.stop());
  await session.joined;
  await until(() => trace.filter(e => e.kind === 'started').length === 4, 'four policy starts');
  const room = () => session.server.state.rooms.get('practice');
  for (let i = 0; i < 80 && room().phase === 'playing'; i++) {
    const turn = room().game.referee.turn;
    await until(() => fourProfiles.every((profile, seat) => !room().game.referee.alive[seat]
      || trace.some(e => e.kind === 'decision' && e.profile === profile && e.turn === turn)), `four decisions at ${turn}`);
    // Sent follows decision in the same worker callback; wait for actual socket admission before settlement.
    await until(() => fourProfiles.every((profile, seat) => !trace.some(e => e.kind === 'sent' && e.profile === profile && e.turn === turn)
      || room().players[seat].queue.length > 0), `four admissions at ${turn}`);
    session.server.tick();
  }
  assert.equal(room().phase, 'ended'); assert.notEqual(room().result.winner, null);
  await session.stop(); assert.equal(session.server.address(), null);
});

test('stopping companions attached to an existing server preserves that server and the human seat', async t => {
  const dir = temp(t), h = await launch(); t.after(() => h.stop());
  const human = await h.connect('human'); await human.joinAndName('existing', 'human', 'Human');
  const session = await startPractice({ serverUrl: h.address.url, room: 'existing', bots: ['easy'], logDir: dir });
  t.after(() => session.stop());
  await session.joined; await session.stop();
  assert.equal((await fetch(`${h.address.url}healthz`).then(r => r.json())).ok, true);
  const lobby = await fetch(`${h.address.url}api/rooms/existing`).then(r => r.json());
  assert.equal(lobby.players.length, 1); assert.equal(lobby.players[0].name, 'Human');
});

test('a missing Python worker reports failure and closes all seats and its owned server', async t => {
  const dir = temp(t), trace = [], session = await startPractice({ bots: ['city-half-1', 'easy'], humanSeats: 0, port: 0,
    logDir: dir, replayDir: path.join(dir, 'replays'), policyOptions: { pythonExecutable: 'missing-practice-python' }, onEvent: e => trace.push(e) });
  t.after(() => session.stop());
  await until(() => trace.some(e => e.kind === 'failure'), 'Python failure');
  await session.stop(); assert.equal(session.server.address(), null);
  assert.ok(trace.some(e => e.kind === 'failure' && /Python/.test(e.message)));
});

test('listing companion profiles needs neither engine snapshots nor a Cortico runtime process', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../practice.mjs', import.meta.url)), '--list'],
    { encoding: 'utf8', env: { ...process.env, CORTICO_GENERALS_ENGINE_DIR: 'missing-engine-cache' }, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  for (const name of Object.keys(profiles)) assert.ok(result.stdout.includes(name));
});

test('unsupported modes, remote servers, invalid profiles and missing Python fail explicitly', async () => {
  assert.throws(() => localOrigin('https://generals.io/'), /loopback/);
  assert.throws(() => localOrigin('http://127.0.0.1:3090/path'), /loopback/);
  assert.equal(parsePracticeArgs(['--bots', 'naive', '--human-seats', '4']).humanSeats, 4);
  assert.equal(parsePracticeArgs(['--bots', 'naive', '--human-seats', '31']).humanSeats, 31);
  assert.throws(() => parsePracticeArgs(['--bots', 'naive', '--human-seats', '32']), /human-seats|Invalid/);
  assert.throws(() => parsePracticeArgs(['--port', 'NaN']), /Invalid/);
  await assert.rejects(startPractice({ bots: ['unknown'] }), /Unknown profile/);
  await assert.rejects(startPractice({ bots: ['constructor'] }), /Unknown profile/);
  await assert.rejects(createPolicy('s1-old', { modifiers: [1, 9] }), /Unsupported rule combination/);
  await assert.rejects(createPolicy('city-half-1', { width: 3, height: 3, playerCount: 2, playerIndex: 0 },
    { pythonExecutable: 'missing-practice-python' }), /Python 3.10/);
});
