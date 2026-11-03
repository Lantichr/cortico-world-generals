import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentiles, bootstrap, buildSummary, report, standings } from '../referee/standings.mjs';
import { buildRoster, buildSchedule } from '../acceptance/tournament32.mjs';

const stats = (over = {}) => ({ steps: 4, pass: 1, late: 0, wallMs: 12, maxWallMs: 5, computeMs: 8, invalid: 0, rejected: 0,
  engineInvalid: 0, contested: 0, moves: 3, surrenders: 0, wallSamplesMs: [1, 2, 3, 4], computeSamplesMs: [1, 1, 2, 2], ...over });
const oldStats = (over = {}) => ({ steps: 4, late: 0, wallMs: 12, maxWallMs: 5, computeMs: 8, invalid: 0, contested: 0, moves: 3, ...over });
function game(id, over = {}) {
  return { id, format: 'duel', mode: 'standard', mapId: 'map-a', mapSeed: 1, players: ['a', 'b'], valid: true, winner: 0,
    censor: null, endReason: 'winner', turn: 10, eliminatedAt: [null, 5], startupMs: [10, 20],
    profiles: ['alpha', 'beta'], implementations: ['impl-a', 'impl-b'], reportedOptions: [{ budget: 10 }, { budget: 10 }],
    stats: [stats(), stats({ pass: 2, moves: 2 })], ...over };
}
function manifest(schedule = []) {
  return { roster: [{ id: 'a', profile: 'alpha', implementation: 'impl-a', version: 'v1', init: { budget: 10 } },
    { id: 'b', profile: 'beta', version: 'v1' }], schedule };
}

test('nearest-rank percentiles and null for absent samples', () => {
  assert.deepEqual(percentiles([]), null);
  assert.deepEqual(percentiles([10, 1, 9, 2, 8, 3, 7, 4, 6, 5]), {
    samples: 10, p50Ms: 5, p95Ms: 10, p99Ms: 10, minMs: 1, maxMs: 10, meanMs: 5.5 });
  assert.equal(percentiles([2, 4]).p50Ms, 2);
});

test('partial, invalid, censored and old results keep explicit denominators', () => {
  const games = [
    game('g1', { mapSeed: 1, stats: [stats({ steps: 4, pass: 2, moves: 2 }), stats({ steps: 4, pass: 0, moves: 4 })] }),
    game('g2', { winner: null, censor: 'turn_cap', endReason: 'turn_cap', turn: 30, mapSeed: 2,
      stats: [stats({ steps: 2, pass: 1, moves: 1, wallSamplesMs: [1, 2] }), stats({ steps: 2, pass: 1, moves: 1, wallSamplesMs: [1, 2] })] }),
    game('g3', { valid: false, error: 'adapter failure', winner: null, censor: null, endReason: 'invalid', stats: [stats(), stats()] }),
  ];
  const summary = buildSummary(manifest([{ id: 'g1' }, { id: 'g2' }, { id: 'g3' }, { id: 'g4' }]), games);
  assert.equal(summary.planned, 4);
  assert.equal(summary.recorded, 3);
  assert.equal(summary.valid, 2);
  assert.equal(summary.invalidGames, 1);
  assert.equal(summary.censored, 1);
  assert.equal(summary.completed, 1);
  assert.deepEqual(summary.missing, ['g4']);
  assert.deepEqual(summary.endReasons, { winner: 1, turn_cap: 1, invalid: 1 });
  const a = summary.duel.find((row) => row.id === 'a');
  assert.equal(a.games, 2); assert.equal(a.wins, 1); assert.equal(a.losses, 0); assert.equal(a.censored, 1);
  assert.equal(a.pointRate, 0.75); assert.equal(a.resolvedWinRate, 1);
  assert.equal(a.passRate, 0.5); assert.equal(a.executedRate, 0.5);
  assert.equal(a.wall.samples, 6); assert.equal(a.wall.p50Ms, 2); assert.equal(a.startup.p50Ms, 10);
  assert.equal(a.completedTurns.mean, 10); assert.equal(a.censoredTurns.mean, 30);
  assert.ok(a.metricInterval.length === 2, 'two map seeds provide a cluster interval');
  assert.equal(summary.byMode.standard.duel.length, 2);
  assert.equal(summary.byMode.standard.gameCounts.duel, 2);
  assert.equal(summary.byMode.standard.gameCounts.ffa, 0);
  assert.match(report(summary), /\| standard \| 2 \| 0 \|/);
  assert.equal(summary.metadata.a.profile, 'alpha');
  assert.equal(summary.metadata.a.implementation, 'impl-a');
  assert.deepEqual(summary.metadata.a.options, { budget: 10 });
  assert.ok(summary.anomalies.some((item) => item.kind === 'censored_game' && item.id === 'g2'));
  assert.ok(summary.anomalies.some((item) => item.kind === 'invalid_game' && item.id === 'g3'));
  assert.ok(summary.anomalies.some((item) => item.kind === 'missing_game' && item.id === 'g4'));
});

test('old results without raw samples expose mean and max but never fabricated percentiles', () => {
  const old = game('old', { mapSeed: 2, stats: [oldStats(), oldStats()], profiles: undefined, implementations: undefined, reportedOptions: undefined });
  const rows = standings([old], 'duel', ['a', 'b'], manifest().roster);
  const a = rows.find((row) => row.id === 'a');
  assert.equal(a.pass, null); assert.equal(a.passRate, null); assert.equal(a.rejected, null);
  assert.equal(a.wall, null); assert.equal(a.compute, null);
  assert.equal(a.meanComputeMs, null); assert.equal(a.maxComputeMs, null);
  assert.equal(a.meanWallMs, 3); assert.equal(a.maxWallMs, 5);
  assert.equal(a.profile, 'alpha'); assert.equal(a.implementation, 'impl-a');
  assert.doesNotThrow(() => buildSummary(manifest([{ id: 'old' }]), [old]));
});

test('mixed old and new results use only covered decisions for pass and real compute samples for mean/max', () => {
  const mixed = [
    game('mixed-new', { stats: [stats({ steps: 4, pass: 2 }), stats({ steps: 4, pass: 2 })] }),
    game('mixed-old', { mapSeed: 2, stats: [oldStats({ computeMs: 8, steps: 4 }), oldStats({ computeMs: 8, steps: 4 })] }),
  ];
  const rows = standings(mixed, 'duel', ['a', 'b'], manifest().roster);
  const a = rows.find((row) => row.id === 'a');
  assert.equal(a.pass, 2);
  assert.equal(a.passRate, 0.5, 'only the new decisions are in the pass denominator');
  assert.deepEqual(a.passCoverage, { decisions: 4, totalDecisions: 8, ratio: 0.5, stats: 1, totalStats: 2 });
  assert.equal(a.compute.samples, 4);
  assert.equal(a.meanComputeMs, 1.5);
  assert.equal(a.maxComputeMs, 2);
  assert.notEqual(a.maxComputeMs, 8, 'old cumulative computeMs is not a single-step maximum');
  assert.equal(a.computeCoverage.samples, 4);
});

test('latency sample truncation is exposed instead of being presented as a full distribution', () => {
  const truncated = game('truncated', { stats: [stats({ steps: 10, latencySamplesTruncated: true, wallSamplesMs: [1, 2] }), stats()] });
  const row = standings([truncated], 'duel', ['a', 'b'], manifest().roster).find((item) => item.id === 'a');
  assert.equal(row.latencySamplesTruncated, true);
  assert.deepEqual(row.wallCoverage, { samples: 2, decisions: 10, truncated: true });
  assert.match(report(buildSummary(manifest([{ id: 'truncated' }]), [truncated])), /truncated/);
});

test('seat imbalance, map rows and pairwise counts are computed from settled games', () => {
  const games = ['s1', 's2', 's3', 's4'].map((id, index) => game(id, { mapSeed: index < 2 ? 1 : 2,
    players: index % 2 ? ['b', 'a'] : ['a', 'b'], winner: 0, stats: [stats(), stats({ late: 2, steps: 4 })] }));
  const summary = buildSummary(manifest(games.map((item) => ({ id: item.id }))), games);
  assert.equal(summary.bySeat.duel.length, 2);
  const seats = Object.fromEntries(summary.bySeat.duel.map((row) => [row.seat, row]));
  assert.equal(seats[0].wins, 4);
  assert.ok(seats[0].winRate > seats[1].winRate);
  assert.equal(summary.byMap.length, 2);
  assert.equal(summary.pairwise.a.b.games, 4);
  assert.equal(summary.pairwise.a.b.wins, 2);
  assert.equal(summary.pairwise.a.b.losses, 2);
  assert.equal(summary.duel.find((row) => row.id === 'a').lateRate, 0.25);
  assert.ok(summary.anomalies.some((item) => item.kind === 'seat_win_rate_gap'));
  assert.ok(summary.anomalies.some((item) => item.kind === 'late_decisions'));
});

test('zero-step seats and deterministic bootstrap intervals are reported', () => {
  const zero = game('zero', { stats: [stats({ steps: 0, wallSamplesMs: [], wallMs: 0, computeMs: 0 }), stats()] });
  const other = game('other', { mapSeed: 2 });
  const summary = buildSummary(manifest([{ id: 'zero' }, { id: 'other' }]), [zero, other]);
  assert.ok(summary.anomalies.some((item) => item.kind === 'zero_step_seat' && item.seat === 0));
  const first = bootstrap([zero, other], 'a', 'win');
  const second = bootstrap([zero, other], 'a', 'win');
  assert.ok(Array.isArray(first) && first.length === 2);
  assert.deepEqual(first, second);
});

test('ffa rows stay separate from duel and small seed pools produce null intervals', () => {
  const ffa = game('ffa-1', { format: 'ffa', players: ['a', 'b', 'c', 'd'], winner: 0, mapSeed: 3,
    eliminatedAt: [null, 8, 4, 2], profiles: ['alpha', 'beta', 'x', 'y'], implementations: ['i-a', 'i-b', 'i-c', 'i-d'],
    stats: [stats(), stats(), stats(), stats()] });
  const summary = buildSummary({ roster: [...manifest().roster, { id: 'c', profile: 'gamma' }, { id: 'd', profile: 'delta' }],
    schedule: [{ id: 'ffa-1' }] }, [ffa]);
  assert.equal(summary.duel.length, 0);
  assert.equal(summary.ffa.length, 4);
  const a = summary.ffa.find((row) => row.id === 'a');
  assert.equal(a.metricInterval, null);
  assert.equal(a.survivalInterval, null);
  assert.equal(a.winRate, 1);
  assert.equal(a.survivalRate, 1);
  assert.equal(summary.byMode.standard.gameCounts.ffa, 1);
  assert.equal(summary.byMode.standard.gameCounts.duel, 0);
  const markdown = report(summary);
  const ffaSection = markdown.slice(markdown.indexOf('## FFA'), markdown.indexOf('## 座位'));
  assert.match(ffaSection, /获胜率/);
  assert.match(ffaSection, /生存分/);
  assert.match(ffaSection, /获胜率95%区间/);
  assert.match(ffaSection, /生存分95%区间/);
  assert.ok(!ffaSection.includes('积分率'));
  assert.ok(!markdown.includes('外部项目'));
  assert.ok(!markdown.includes('S1 对照'));
  assert.equal(bootstrap([ffa], 'a', 'win'), null);
});

test('the 32-game schedule has the required map sizes, seats and metadata', () => {
  const schedule = buildSchedule(), roster = buildRoster();
  assert.equal(schedule.length, 32);
  assert.equal(new Set(schedule.map((game) => game.id)).size, 32);
  assert.equal(schedule.filter((game) => game.format === 'duel').length, 24);
  assert.equal(schedule.filter((game) => game.format === 'ffa').length, 8);
  assert.ok(schedule.filter((game) => game.format === 'duel').every((game) => game.map.width === 15 && game.map.height === 15 && game.players.length === 2));
  assert.ok(schedule.filter((game) => game.format === 'ffa').every((game) => game.map.width === 17 && game.map.height === 17 && game.players.length === 4));
  assert.deepEqual(roster.map((entry) => entry.profile), ['naive', 'easy', 'medium', 'hard']);
  assert.ok(roster.every((entry) => entry.command.some((arg) => arg.endsWith('rpc-agent.mjs'))));
});

test('report states censored games are not wins and marks insufficient clusters', () => {
  const games = [game('only', { winner: null, censor: 'turn_cap', endReason: 'turn_cap', mapSeed: 1 })];
  const summary = buildSummary(manifest([{ id: 'only' }]), games);
  const markdown = report(summary);
  assert.match(markdown, /截止未结束局没有胜者/);
  assert.match(markdown, /null（种子簇不足）/);
  assert.match(markdown, /\| turn_cap \| 1 \|/);
  assert.match(markdown, /实际|implementation/);
});
