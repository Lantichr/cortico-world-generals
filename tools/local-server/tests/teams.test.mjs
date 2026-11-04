import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Referee, normalizeMapSpec, buildGameStart } from '../referee-adapter.mjs';
import { normalizeTeams } from '../../../src/teams.ts';
import { launch } from './support/harness.mjs';
import { normalizeScenario } from '../scenarios.mjs';
import { loadEditorScenario } from '../public/editor-model.mjs';
import { buildBranchSeed, createRefereeFromBranchSeed } from '../replay-branch.mjs';
import { stateHash } from '../replay-store.mjs';

const spec = (extra = {}) => normalizeMapSpec({ width: 7, height: 5, generals: [0, 6, 28, 34],
  mountains: [], cities: [], teams: [0, 0, 1, 1], initialTiles: [
    { index: 1, owner: 0, armies: 20 }, { index: 2, owner: 1, armies: 10 },
    { index: 5, owner: 0, armies: 20 }, { index: 7, owner: 2, armies: 60 },
    { index: 13, owner: 2, armies: 60 }], ...extra }, 4);

test('team map boundaries reject invalid membership and retain distinct ownership in shared vision', () => {
  for (const teams of [[0, 0, 0, 0], [0, 1], [0, 0, -1, 1], [0, 0, 1, 32]])
    assert.throws(() => normalizeTeams(teams, 4));
  const r = new Referee(spec());
  assert.deepEqual(r.observe(0).terrain, r.observe(1).terrain);
  assert.deepEqual(r.observe(0).armies, r.observe(1).armies);
  assert.equal(r.observe(0).terrain[6], 1);
  assert.equal(r.observe(0).terrain[28], -3);
  assert.deepEqual(r.observe(0).teams, [0, 0, 1, 1]);
  const start = buildGameStart({ playerIndex: 0, players: Array(4).fill({ username: 'fixture' }), mapSpec: r.spec,
    replayId: 'team-test', tickMs: 500, maxPlayers: 4 });
  assert.equal(start.options.matchKind, 'team');
  assert.deepEqual(start.teams, [0, 0, 1, 1]);
});

test('allied ordinary tiles transfer control, allied generals keep their owner, and one surviving team wins', () => {
  const r = new Referee(spec());
  r.step([{ from: 1, to: 2, half: false }, null, null, null]);
  assert.equal(r.snapshot().terrain[2], 0);
  assert.equal(r.snapshot().armies[2], 29);
  r.step([{ from: 5, to: 6, half: false }, null, null, null]);
  assert.equal(r.snapshot().terrain[6], 1);
  assert.ok(r.snapshot().armies[6] >= 20);
  r.step([null, null, { from: 7, to: 0, half: false }, null]);
  assert.equal(r.alive[0], false);
  assert.equal(r.winner, null);
  r.step([null, null, { from: 13, to: 6, half: false }, null]);
  assert.equal(r.winningTeam, 1);
  assert.deepEqual(r.winners, [2, 3]);
  assert.equal(r.winner, 2);
});

test('team scenarios round trip through the editor without dropping membership', () => {
  const scenario = normalizeScenario({ version: 1, id: 'teams', title: 'Teams', map: spec() });
  const editor = loadEditorScenario(scenario);
  assert.equal(editor.matchKind, 'team');
  assert.deepEqual(normalizeScenario(editor.toScenario()), scenario);
});

test('team replay branches preserve membership, live teams and subsequent settlements', () => {
  const r = new Referee(spec()), record = { id: 'team-branch', mapSpec: r.spec, frames: [], result: null };
  const moves = [{ from: 1, to: 2, half: true }, null, null, null];
  const outcomes = r.step(moves);
  record.frames.push({ moves, surrenders: [], outcomes, turnAfter: r.turn, stateHash: stateHash(r.snapshot()) });
  const seed = buildBranchSeed(record, 1), branch = createRefereeFromBranchSeed(seed);
  assert.equal(seed.matchKind, 'team');
  assert.deepEqual(seed.mapSpec.teams, [0, 0, 1, 1]);
  assert.deepEqual(branch.snapshot(), r.snapshot());
  for (let i = 0; i < 8; i++) { r.step([null, null, null, null]); branch.step([null, null, null, null]); }
  assert.deepEqual(branch.snapshot(), r.snapshot());
  assert.deepEqual(branch.observe(0), r.observe(0));
});

test('real room retains team victory for an eliminated ally and after a durable replay restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-team-result-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let h = await launch({ defaultPlayers: 4, replayDir: dir,
    mapFactory: () => spec({ initialTiles: [...spec().initialTiles, { index: 33, owner: 0, armies: 60 }] }) });
  const clients = [];
  t.after(async () => { await Promise.allSettled(clients.map(c => c.close())); await h.stop(); });
  for (let i = 0; i < 4; i++) { const c = await h.connect(`p${i}`); clients.push(c); await c.joinAndName('teams', `team-private-${i}`, `Player ${i}`); }
  const options = body => fetch(`${h.address.url}api/rooms/teams/options`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'team-private-0', ...body }) });
  assert.equal((await options({ teams: [0, 0, 0, 0] })).status, 400);
  assert.equal((await options({ teams: [0, 0, 1, 1] })).status, 200);
  for (const c of clients) c.send('set_force_start', 'teams', true);
  const starts = await Promise.all(clients.map(c => c.waitFor('game_start')));
  assert.ok(starts.every(s => s.args[0].options.matchKind === 'team'));
  assert.equal((await options({ teams: [0, 1, 0, 1] })).status, 403);
  clients[0].send('attack', 33, 34, false, 1);
  await new Promise(resolve => setTimeout(resolve, 20)); h.server.tick('teams');
  await clients[3].waitFor('game_lost');
  clients[2].send('attack', 7, 0, false, 1);
  await new Promise(resolve => setTimeout(resolve, 20)); h.server.tick('teams');
  clients[2].send('attack', 13, 6, false, 2);
  await new Promise(resolve => setTimeout(resolve, 20)); h.server.tick('teams');
  const wins = await Promise.all([clients[2].waitFor('game_won'), clients[3].waitFor('game_won')]);
  assert.ok(wins.every(e => e.args[0].winningTeam === 1));
  const result = h.server.state.rooms.get('teams').result;
  assert.deepEqual(result.winners, [2, 3]);
  await h.stop(); h = await launch({ replayDir: dir });
  const response = await fetch(`${h.address.url}api/replays/${starts[0].args[0].replay_id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'team-private-3' }) });
  const replay = await response.json(); assert.equal(response.status, 200, JSON.stringify(replay));
  assert.equal(replay.result.winningTeam, 1);
  assert.deepEqual(replay.result.winners, [2, 3]);
});
