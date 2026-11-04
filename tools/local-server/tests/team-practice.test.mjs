import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createPolicy, assertSupported, verifiedPolicy } from '../practice/profiles.mjs';
import { Referee } from '../referee-adapter.mjs';
import { playServerGame, freezeTournament } from '../tournament.mjs';
import { outcomesFor, buildSummary } from '../referee/standings.mjs';
import { parsePracticeArgs, startPractice } from '../practice.mjs';
import { launch } from './support/harness.mjs';

const teamMap = { id: 'team-practice', width: 9, height: 9, generals: [0, 8, 72, 80], mountains: [], cities: [],
  teams: [0, 0, 1, 1], initialTiles: [{ index: 0, owner: 0, armies: 80 }, { index: 8, owner: 1, armies: 80 },
    { index: 72, owner: 2, armies: 80 }, { index: 80, owner: 3, armies: 80 }] };

test('team admission to an existing server requires an already configured lobby', async t => {
  const h = await launch();
  t.after(() => h.stop());
  const session = await startPractice({ serverUrl: h.address.url, room: 'missing-team-room',
    bots: ['easy', 'naive', 'easy', 'naive'], humanSeats: 0, teams: [0, 0, 1, 1] });
  t.after(() => session.stop());
  await assert.rejects(session.joined, /team/);
  assert.equal(h.server.state.rooms.has('missing-team-room'), false);
});

test('team practice keeps the frozen policies intact and city-half-1 gated', () => {
  assert.doesNotThrow(() => verifiedPolicy('medium'));
  assert.doesNotThrow(() => verifiedPolicy('hard'));
  for (const profile of ['naive', 'easy', 'medium', 'hard']) assert.doesNotThrow(() => assertSupported(profile, { teams: teamMap.teams }));
  assert.throws(() => assertSupported('city-half-1', { teams: teamMap.teams }), /does not support teams/);
  assert.deepEqual(parsePracticeArgs(['--bots', 'hard,medium,easy', '--teams', '1,1,2,2']).teams, [0, 0, 1, 1]);
});

test('a team-only explicit tournament freezes and reports every winning teammate', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-team-freeze-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roster = Array.from({ length: 4 }, (_, p) => ({ id: `p${p}`, command: [process.execPath] }));
  const schedule = [{ id: 'teams', format: 'team', seed: 317, players: roster.map(r => r.id), map: teamMap }];
  fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify(roster));
  fs.writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify(schedule));
  const { manifest } = freezeTournament({ rosterFile: 'roster.json', scheduleFile: 'schedule.json', format: 'team', runDir: 'run' }, dir);
  assert.equal(manifest.schedule.length, 1);
  const game = { ...manifest.schedule[0], valid: true, teams: teamMap.teams, winner: 0, winningTeam: 0, winners: [0, 1],
    eliminatedAt: [null, 10, 20, 30], turn: 31, stats: [] };
  const summary = buildSummary(manifest, [game]);
  assert.equal(summary.team.find(r => r.id === 'p1').wins, 1);
  assert.equal(summary.bySeat.team[1].wins, 1);
  assert.deepEqual(summary.byMap.find(r => r.format === 'team').winners, { p0: 1, p1: 1 });
  assert.equal(outcomesFor(game, 'p0').survival, 1);
  assert.equal(summary.byMode.standard.gameCounts.team, 1);
});

for (const profile of ['naive', 'easy', 'medium', 'hard']) test(`${profile} uses own sources and excludes allied destinations on actual shared-view frames`, async () => {
  const referee = new Referee(teamMap), o = referee.observe(0);
  const policy = await createPolicy(profile, { gameId: `team-${profile}`, playerIndex: 0, playerCount: 4,
    width: 9, height: 9, mode: 'standard', matchKind: 'team', teams: teamMap.teams });
  let moves = 0;
  try {
    for (let turn = 0; turn < 25; turn++) {
      const frame = referee.observe(0), result = await policy.step(frame);
      if (result.move) {
        assert.equal(frame.terrain[result.move.from], 0);
        assert.notEqual(frame.terrain[result.move.to], 1);
        assert.equal(referee.validate(0, result.move), null);
        moves++;
      }
      referee.step([result.move, null, null, null]);
    }
  } finally { await policy.close(); }
  assert.ok(moves > 0);
});

test('four real RPC companions play a team game and standings credit both winning seats', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-team-rpc-'));
  const profiles = ['hard', 'medium', 'easy', 'naive'];
  const roster = profiles.map((profile, i) => ({ id: `seat${i}`, command: [process.execPath,
    new URL('../practice/rpc-agent.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), '--profile', profile], init: {} }));
  const result = await playServerGame({ id: 'team-rpc', format: 'team', seed: 1, players: roster.map(r => r.id), map: teamMap }, roster, out,
    { policy: { maxTurns: 80, deadlineMs: 500, hardWatchdogMs: 10000, initWatchdogMs: 30000 } });
  assert.equal(result.valid, true, result.error);
  assert.deepEqual(result.teams, teamMap.teams);
  assert.equal(result.stats.reduce((sum, s) => sum + s.invalid, 0), 0);
  const ended = { ...result, winner: 0, winners: [0, 1], winningTeam: 0 };
  assert.equal(outcomesFor(ended, 'seat0').win, 1);
  assert.equal(outcomesFor(ended, 'seat1').win, 1);
  assert.equal(outcomesFor(ended, 'seat2').loss, 1);
});
