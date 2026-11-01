import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { playServerGame, freezeTournament, runTournament } from '../tournament.mjs';
import { buildSummary } from '../referee/standings.mjs';
import { launch } from './support/harness.mjs';
import { presetScenario } from '../scenarios.mjs';

const agent = fileURLToPath(new URL('support/route-agent.mjs', import.meta.url));
const roster = ['alpha', 'beta', 'gamma', 'delta'].map((id) => ({ id, modes: ['duel', 'ffa'], command: [process.execPath, agent],
  init: { searchNodes: 100 }, version: 'fixture-v1' }));
const duel = { id: 'paired', format: 'duel', seed: 101, players: ['alpha', 'beta'], map: {
  id: 'paired-map', seed: 101, width: 3, height: 2, generals: [0, 2], mountains: [], cities: [], mode: 'standard',
  initialTiles: [{ index: 0, owner: 0, armies: 100 }, { index: 2, owner: 1, armies: 5 }],
} };
const ffa = { id: 'four', format: 'ffa', seed: 102, players: roster.map((r) => r.id), map: {
  id: 'four-map', seed: 102, width: 3, height: 3, generals: [0, 2, 6, 8], mountains: [], cities: [], mode: 'standard',
  initialTiles: [{ index: 0, owner: 0, armies: 100 }, { index: 2, owner: 1, armies: 5 }, { index: 6, owner: 2, armies: 5 }, { index: 8, owner: 3, armies: 5 }],
} };
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-tournament-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}

test('RPC agents compete through an existing paused-capable socket server and leave a durable match journal', async (t) => {
  const dir = temp(t), server = await launch({ replayDir: path.join(dir, 'saved'), autoTick: true });
  t.after(() => server.stop());
  const result = await playServerGame(duel, roster, dir, { serverUrl: server.address.url, policy: { maxTurns: 30 } });
  assert.equal(result.valid, true, result.error); assert.equal(result.winner, 0);
  assert.ok(result.stats[0].moves > 0); assert.ok(result.stats[0].steps > 0);
  assert.equal(result.budgets[0].searchNodes, roster[0].init.searchNodes);
  assert.equal(result.versions[0], roster[0].version);
  const replay = fs.readFileSync(path.join(dir, 'saved', `${result.replayId}.jsonl`), 'utf8');
  assert.ok(replay.includes('"kind":"tick"')); assert.ok(replay.includes('"stateHash"'));
});

test('frozen two-seat and four-seat rotations use the existing rankings and resume without replaying completed games', async (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify(roster));
  fs.writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify([duel, { ...duel, id: 'paired-swap', players: [...duel.players].reverse() },
    ffa, { ...ffa, id: 'four-rotate', players: [...ffa.players.slice(1), ffa.players[0]] }]));
  const { runDir, manifest } = freezeTournament({ rosterFile: 'roster.json', scheduleFile: 'schedule.json', runDir: 'run',
    policy: { maxTurns: 30 } }, dir);
  const summary = await runTournament(runDir);
  assert.equal(summary.finished, manifest.schedule.length); assert.equal(summary.valid, manifest.schedule.length);
  assert.equal(summary.duel.length, 2); assert.equal(summary.ffa.length, 4);
  const results = manifest.schedule.map((s) => JSON.parse(fs.readFileSync(path.join(runDir, `${s.id}.result.json`), 'utf8')));
  assert.deepEqual(summary, buildSummary(manifest, results));
  const before = manifest.schedule.map((s) => fs.statSync(path.join(runDir, `${s.id}.result.json`)).mtimeMs);
  assert.deepEqual(await runTournament(runDir), summary);
  assert.deepEqual(manifest.schedule.map((s) => fs.statSync(path.join(runDir, `${s.id}.result.json`)).mtimeMs), before);
  manifest.policy.maxTurns++;
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(runTournament(runDir), /frozen sources or manifest changed/);
});

test('malformed RPC responses and hard watchdog failures invalidate games instead of awarding a loss', async (t) => {
  for (const flag of ['--missing-move', '--hang']) {
    const dir = temp(t), altered = structuredClone(roster); altered[0].command.push(flag);
    const result = await playServerGame(duel, altered, dir, { policy: { deadlineMs: 50, hardWatchdogMs: 100, maxTurns: 3 } });
    assert.equal(result.valid, false); assert.equal(result.winner, null); assert.ok(result.error);
  }
});

test('soft deadline discards late moves and turn limits remain censored without a winner', async (t) => {
  const dir = temp(t), altered = structuredClone(roster);
  for (const entry of altered) entry.command.push('--slow');
  const result = await playServerGame(duel, altered, dir, { policy: { deadlineMs: 5, hardWatchdogMs: 1000, maxTurns: 2 } });
  assert.equal(result.valid, true, result.error); assert.equal(result.censor, 'turn_cap'); assert.equal(result.winner, null);
  assert.ok(result.stats.every((stat) => stat.late === stat.steps && stat.moves === 0));
});

for(const mode of ['city-state','leapfrog','defection','terrain']) test(`explicit ${mode} tournaments retain rule metadata and settle through real rooms`,async t=>{
  const dir=temp(t),map=presetScenario(`rules-${mode}`).map;
  const result=await playServerGame({...duel,id:`rules-${mode}`,map},roster,dir,{policy:{maxTurns:10}});
  assert.equal(result.valid,true,result.error);assert.equal(result.mode,map.mode);
  assert.ok(result.stats.every(s=>s.steps>0));
});
