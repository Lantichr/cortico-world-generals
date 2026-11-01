import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ReplayStore, stateHash } from '../replay-store.mjs';
import { Referee } from '../referee-adapter.mjs';
import { launch, startTwoPlayerGame, observation } from './support/harness.mjs';

const map = { width: 5, height: 5, generals: [0, 24], cities: [], mountains: [], mode: 'standard' };
const post = (base, route, body) => fetch(`${base}${route}`, { method: 'POST',
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-a', ...body }) });
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('disk replay survives a server restart, memory truncation and eviction while preserving fog and identity permissions', async (t) => {
  const replayDir = temp(t);
  const first = await launch({ replayDir, mapFactory: () => map, maxReplayFrames: 1, maxReplays: 1 });
  const { players, startA, updateA } = await startTwoPlayerGame(first, { room: 'saved' });
  t.after(async () => { await Promise.allSettled(players.map((p) => p.close())); await first.stop(); });
  const id = startA.args[0].replay_id, live = [observation(updateA.args[0])];
  for (let i = 0; i < 4; i++) { first.server.tick(); live.push(observation((await players[0].waitFor('game_update')).args[0])); }
  const command = new Promise((resolve) => first.server.events.once('command', resolve));
  players[0].attack(0, 6, false, 1); await command;
  players[1].leaveGame(); await players[1].waitFor('queue_left');
  first.server.tick(); live.push(observation((await players[0].waitFor('game_update')).args[0]));
  await players[0].waitFor('game_won');
  assert.equal(first.server.state.replays.get(id).truncated, true);
  first.server.state.replays.clear();
  await first.stop();
  const second = await launch({ replayDir }); t.after(() => second.stop());
  const list = await (await post(second.address.url, 'api/replays')).json();
  assert.equal(list.replays[0].id, id);
  const result = await (await post(second.address.url, `api/replays/${id}`)).json();
  assert.equal(result.totalFrames, live.length); assert.equal(result.truncated, false);
  for (let i = 0; i < live.length; i++) {
    assert.deepEqual(result.frames[i].terrain, live[i].terrain);
    assert.deepEqual(result.frames[i].armies, live[i].armies);
    assert.equal(result.frames[i].generals[1], -1);
  }
  const page = await (await post(second.address.url, `api/replays/${id}`, { fromFrame: 3, maxFrames: 2 })).json();
  assert.deepEqual(page.frames, result.frames.slice(3, 5)); assert.equal(page.nextFrame, 5);
  assert.equal((await post(second.address.url, `api/replays/${id}`, { privateId: 'outsider' })).status, 403);
  assert.deepEqual((await (await post(second.address.url, 'api/replays', { privateId: 'outsider' })).json()).replays, []);
  const analysis = await (await post(second.address.url, `api/replays/${id}/analysis`)).json();
  assert.ok(analysis.records.some((r) => r.status === 'rejected' && r.reason === 'invalid_move'));
  assert.ok(analysis.records.some((r) => r.kind === 'settlement'));
  assert.ok(analysis.records.every((r) => r.playerIndex === undefined || r.playerIndex === 0));
  const journal = fs.readFileSync(path.join(replayDir, `${id}.jsonl`), 'utf8');
  assert.equal(journal.includes('private-a'), false); assert.equal(journal.includes('private-b'), false);
  const header = JSON.parse(journal.split('\n')[0]);
  assert.ok(header.record.metadata.source.engineSha256); assert.equal(header.record.mapSpec.width, map.width);
  assert.equal(JSON.stringify(result).includes('mapSpec'), false);
});

test('graceful shutdown archives an unfinished game as aborted without inventing a winner', async (t) => {
  const replayDir = temp(t), first = await launch({ replayDir, mapFactory: () => map });
  const { players, startA } = await startTwoPlayerGame(first);
  await first.stop(); await Promise.allSettled(players.map((p) => p.close()));
  const second = await launch({ replayDir }); t.after(() => second.stop());
  const saved = await (await post(second.address.url, `api/replays/${startA.args[0].replay_id}`)).json();
  assert.equal(saved.result.winner, null); assert.equal(saved.result.censorReason, 'server_shutdown');
});

test('restart recovers complete journal lines after a partial write and marks the interrupted game', (t) => {
  const dir = temp(t), store = new ReplayStore(dir), id = randomUUID();
  const referee = new Referee(map);
  store.begin({ id, roomId: 'interrupted', createdAt: Date.now(), mapSpec: map, players: [], tickMs: 500,
    participants: [{ privateId: 'owner', playerIndex: 0 }] }, { seed: 1 });
  referee.step([null, null]);
  store.append(id, { kind: 'tick', frame: { turnAfter: referee.turn, moves: [null, null], surrenders: [],
    attackIndices: [0, 0], outcomes: [{ kind: 'pass' }, { kind: 'pass' }], stateHash: stateHash(referee.snapshot()) } });
  fs.appendFileSync(store.file(id), '{"kind":"tick"'); store.close();
  const recovered = new ReplayStore(dir); t.after(() => recovered.close());
  assert.equal(recovered.load(id).frames.length, 1);
  assert.equal(recovered.load(id).result.censorReason, 'server_restart');
  assert.equal(recovered.load(id).result.turn, referee.turn);
  assert.equal(recovered.load(id).result.winner, null);
});

test('two servers cannot write the same replay directory concurrently', (t) => {
  const dir = temp(t), store = new ReplayStore(dir); t.after(() => store.close());
  assert.throws(() => new ReplayStore(dir), /already in use/);
  assert.equal(fs.existsSync(path.join(dir, '.lock')), true);
});

test('replay reconstruction refuses a state hash mismatch instead of returning incorrect frames', async (t) => {
  const replayDir = temp(t), first = await launch({ replayDir, mapFactory: () => map });
  const { players, startA } = await startTwoPlayerGame(first);
  first.server.tick(); await first.stop(); await Promise.allSettled(players.map((p) => p.close()));
  const file = path.join(replayDir, `${startA.args[0].replay_id}.jsonl`);
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  entries.find((e) => e.kind === 'tick').frame.stateHash = 'incorrect';
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const second = await launch({ replayDir }); t.after(() => second.stop());
  assert.equal((await post(second.address.url, `api/replays/${startA.args[0].replay_id}`)).status, 503);
});

test('a journal write failure stops a paused game and exposes the persistence failure', async (t) => {
  const replayDir = temp(t), harness = await launch({ replayDir, mapFactory: () => map });
  const { players, startA } = await startTwoPlayerGame(harness);
  t.after(async () => { await Promise.allSettled(players.map((p) => p.close())); await harness.stop(); });
  const base = harness.address.url;
  await post(base, 'api/rooms/room-1/control', { action: 'pause' });
  const file = path.join(replayDir, `${startA.args[0].replay_id}.jsonl`);
  fs.renameSync(file, `${file}.saved`); fs.mkdirSync(file);
  const barrier = new Promise((resolve) => harness.server.events.once('command', resolve));
  players[0].attack(0, 1, false, 1); await barrier;
  const room = harness.server.state.rooms.get('room-1');
  assert.equal(room.phase, 'ended'); assert.equal(room.result.censorReason, 'archive_error');
  const view = await fetch(`${base}api/rooms/room-1`).then((r) => r.json());
  assert.equal(view.control.archiveError, true); assert.equal(view.result.winner, null);
});
