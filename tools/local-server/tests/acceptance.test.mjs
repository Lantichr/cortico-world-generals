import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadScenario, normalizeScenario, scenarioSummaries } from '../acceptance/definitions.mjs';
import { runScenario } from '../acceptance/runner.mjs';
import { policySource } from '../acceptance/source.mjs';
import { buildComparison, comparisonMarkdown } from '../acceptance/report.mjs';
import { runAll } from '../acceptance/cli.mjs';
import { evaluateConditions } from '../acceptance/predicates.mjs';
import { Referee } from '../referee-adapter.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-acceptance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function lines(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}
const base = () => loadScenario('short-path-city');

test('all ten built-in scenarios normalize and build a real Referee', () => {
  const summaries = scenarioSummaries();
  assert.equal(summaries.length, 10);
  for (const summary of summaries) {
    const scenario = loadScenario(summary.id);
    assert.ok(scenario.success.length > 0);
    assert.doesNotThrow(() => new Referee(scenario.map));
    assert.equal(scenario.map.mode, 'standard');
  }
});

test('scenario normalization rejects unbounded scripts and malformed predicates', () => {
  const changes = [
    (value) => { value.version = 2; },
    (value) => { value.id = '../escape'; },
    (value) => { value.map.generals = [8]; },
    (value) => { value.testedSeat = 2; },
    (value) => { value.opponents = []; value.success.push({ kind: 'exec', code: 'x' }); },
    (value) => { value.success = [{ kind: 'tile-owner', index: 99, owner: 0 }]; },
    (value) => { value.success.push({ kind: 'tile-owner', index: 11, owner: 0 }); },
    (value) => { value.opponents = [{ seat: 0, actions: [] }]; },
    (value) => { value.opponents = [{ seat: 1, actions: [{ turn: 1, move: { from: 8, to: 10, half: false } }] }]; },
    (value) => { value.opponents = [{ seat: 1, actions: [{ turn: 1, move: { from: 8, to: 9, half: false }, requires: [{ kind: 'tile-owner', index: 8, owner: 1 }] }] }]; },
    (value) => { value.deadlineTurn = 0; },
  ];
  for (const change of changes) {
    const value = structuredClone(base());
    change(value);
    assert.throws(() => normalizeScenario(value));
  }
});

test('easy passes the short path scenario and the first city arrival is recorded', async (t) => {
  const out = temp(t);
  const result = await runScenario('short-path-city', { profile: 'easy', outDir: out });
  assert.equal(result.status, 'passed', JSON.stringify(result.final));
  assert.equal(result.reason, 'conditions_met');
  assert.deepEqual(result.firstAchieved['tile-owner:11'], { step: 6, turn: 6 });
  assert.equal(result.turns, 8);
  assert.equal(result.counters.illegal, 0);
  const log = lines(path.join(out, 'short-path-city.easy.jsonl'));
  assert.equal(log[0].kind, 'header');
  assert.equal(log[0].scenario.scenario.hash, result.frozen.scenarioHash);
  const step = log.find((entry) => entry.kind === 'step' && entry.turn === 2);
  assert.equal(step.policyCheck.legal, true);
  assert.equal(step.outcomes[0].kind, 'executed');
  assert.ok(step.observation.ownGeneral);
  assert.equal(step.settlement[11].owner, -1);
});

test('a pass-only policy fails the same conditions while the real referee settles turns', async (t) => {
  const out = temp(t);
  const policy = { step: () => ({ move: null, computeMs: 0 }) };
  const result = await runScenario(base(), { profile: 'easy', policy, outDir: out });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /tile-owner:11/);
  assert.equal(result.counters.pass, result.counters.decisions);
  assert.equal(result.counters.illegal, 0);
  const log = lines(path.join(out, 'short-path-city.easy.jsonl'));
  const step = log.find((entry) => entry.kind === 'step');
  assert.equal(step.decision.move, null);
  assert.equal(step.settlement[11].owner, -1);
});

test('an illegal policy move is logged separately and fails illegal-actions-zero', async (t) => {
  const out = temp(t);
  const policy = { step: () => ({ move: { from: -1, to: 0, half: false }, computeMs: 0 }) };
  const result = await runScenario(base(), { profile: 'easy', policy, outDir: out });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /illegal-actions-zero/);
  assert.ok(result.counters.illegal > 0);
  const log = lines(path.join(out, 'short-path-city.easy.jsonl'));
  const step = log.find((entry) => entry.kind === 'step');
  assert.equal(step.policyCheck.legal, false);
  assert.equal(step.outcomes[0].kind, 'bounds');
  assert.equal(step.settlement[11].owner, -1);
});

test('a declared script precondition skips after interception instead of invalidating the scenario', async (t) => {
  const scenario = normalizeScenario({
    version: 1, id: 'skip-after-intercept', title: 'skip', testedSeat: 0, deadlineTurn: 3,
    map: { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
      initialTiles: [{ index: 6, owner: 0, armies: 20 }, { index: 7, owner: 1, armies: 5 }, { index: 14, owner: 1, armies: 1000 }] },
    opponents: [{ seat: 1, actions: [{ turn: 2, move: { from: 7, to: 6, half: false },
      requires: [{ kind: 'tile-owner', index: 7, owner: 1 }], skipReason: 'source_intercepted' }] }],
    success: [{ kind: 'general-alive', seat: 0 }, { kind: 'tile-owner', index: 7, owner: 0 }, { kind: 'illegal-actions-zero' }],
  });
  const out = temp(t);
  const result = await runScenario(scenario, { profile: 'easy', outDir: out });
  assert.equal(result.status, 'passed', JSON.stringify(result.final));
  assert.equal(result.counters.scriptSkipped, 1);
  const log = lines(path.join(out, 'skip-after-intercept.easy.jsonl'));
  const skipped = log.find((entry) => entry.kind === 'step' && entry.turn === 2).scripts.find((record) => record.seat === 1);
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'source_intercepted');
});

test('an undeclared illegal script invalidates the scenario instead of blaming the policy', async (t) => {
  const scenario = normalizeScenario({
    version: 1, id: 'illegal-script', title: 'invalid', testedSeat: 0, deadlineTurn: 2,
    map: { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
      initialTiles: [{ index: 6, owner: 0, armies: 20 }, { index: 7, owner: 0, armies: 5 }, { index: 14, owner: 1, armies: 1000 }] },
    opponents: [{ seat: 1, actions: [{ turn: 1, move: { from: 7, to: 6, half: false } }] }],
    success: [{ kind: 'general-alive', seat: 0 }, { kind: 'illegal-actions-zero' }],
  });
  const result = await runScenario(scenario, { profile: 'easy', outDir: temp(t) });
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'script_illegal');
});

test('a correct interception of a scripted attacker is recorded as contested or skipped, never invalid', async (t) => {
  const out = temp(t);
  const result = await runScenario('capital-reinforce', { profile: 'easy', outDir: out });
  assert.equal(result.status, 'passed', JSON.stringify(result.final));
  const log = lines(path.join(out, 'capital-reinforce.easy.jsonl'));
  const first = log.find((entry) => entry.kind === 'step' && entry.turn === 1);
  assert.match(first.decision.reason, /reinforce/);
  assert.equal(first.scripts.find((record) => record.seat === 1).outcome.kind, 'executed');
  const second = log.find((entry) => entry.kind === 'step' && entry.turn === 2);
  const record = second.scripts.find((entry) => entry.seat === 1);
  assert.equal(record.status, 'submitted');
  assert.notEqual(record.outcome.kind, 'illegal_at_snapshot');
  assert.ok(['contested', 'pass'].includes(record.outcome.kind));
});

test('reversal detection spans passes and does not use earlier expansion as a permanent exemption', async (t) => {
  const loop = normalizeScenario({
    version: 1, id: 'pass-gap-loop', title: 'pass gap loop', testedSeat: 0, deadlineTurn: 8,
    map: { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
      initialTiles: [{ index: 6, owner: 0, armies: 30 }, { index: 14, owner: 1, armies: 1000 }] },
    opponents: [{ seat: 1, actions: [] }],
    success: [{ kind: 'reversal-with-progress', maxReversals: 1 }, { kind: 'general-alive', seat: 0 }, { kind: 'illegal-actions-zero' }],
  });
  const sequence = [{ from: 6, to: 7, half: false }, null, { from: 7, to: 6, half: false }, null,
    { from: 6, to: 7, half: false }, null, { from: 7, to: 6, half: false }];
  let index = 0;
  const out = temp(t);
  const result = await runScenario(loop, { profile: 'easy', policy: { step: () => ({ move: sequence[index++] ?? null }) }, outDir: out });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /reversal-with-progress/);
  assert.ok(result.final.wastedReversals >= 2, JSON.stringify(result.final));
  const condition = result.final.conditions.find((entry) => entry.kind === 'reversal-with-progress');
  assert.deepEqual(condition.firstAchieved, { step: 0, turn: 0 });
  assert.ok(condition.firstFailed.step >= 7);

  const expand = normalizeScenario({ ...structuredClone(loop), id: 'expand-then-loop', title: 'expand then loop' });
  const expanding = [{ from: 6, to: 7, half: false }, { from: 7, to: 8, half: false }, { from: 8, to: 7, half: false },
    { from: 7, to: 8, half: false }, { from: 8, to: 7, half: false }, { from: 7, to: 8, half: false }];
  index = 0;
  const expanded = await runScenario(expand, { profile: 'easy', policy: { step: () => ({ move: expanding[index++] ?? null }) }, outDir: temp(t) });
  assert.equal(expanded.status, 'failed');
  assert.ok(expanded.final.wastedReversals >= 2, JSON.stringify(expanded.final));
  assert.ok(expanded.final.progress.score >= 1, 'the first expansion is real progress, but later loops still count');
});

test('later output directories are refused instead of overwritten', async (t) => {
  const out = temp(t);
  const first = await runScenario('short-path-city', { profile: 'easy', outDir: out });
  assert.equal(first.status, 'passed');
  const logPath = path.join(out, 'short-path-city.easy.jsonl'), resultPath = path.join(out, 'short-path-city.easy.result.json');
  const before = [fs.readFileSync(logPath, 'utf8'), fs.readFileSync(resultPath, 'utf8')];
  const second = await runScenario('short-path-city', { profile: 'easy', outDir: out });
  assert.equal(second.status, 'invalid');
  assert.equal(second.reason, 'output_exists');
  assert.deepEqual([fs.readFileSync(logPath, 'utf8'), fs.readFileSync(resultPath, 'utf8')], before);
});

test('the result freezes the acceptance executor and the actual policy source', async (t) => {
  const out = temp(t);
  const result = await runScenario('short-path-city', { profile: 'easy', outDir: out });
  assert.ok(result.frozen.acceptance.files['runner.mjs']);
  assert.ok(result.frozen.acceptance.files['source.mjs']);
  assert.equal(result.frozen.acceptance.hash.length, 64);
  assert.ok(result.frozen.policy.files['practice/easy.mjs']);
  assert.ok(result.frozen.policy.files['practice/profiles.mjs']);
  assert.equal(result.frozen.policy.hash.length, 64);
  const header = lines(path.join(out, 'short-path-city.easy.jsonl'))[0];
  assert.equal(header.acceptance.hash, result.frozen.acceptance.hash);
  assert.equal(header.policySource.hash, result.frozen.policy.hash);
  assert.equal(header.scriptRules.deadSeat, 'skip');
});

test('protection conditions record continuous checks and the first failure', async (t) => {
  const result = await runScenario('capital-reinforce', { profile: 'easy', policy: { step: () => ({ move: null }) }, outDir: temp(t) });
  assert.equal(result.status, 'failed');
  const general = result.final.conditions.find((condition) => condition.kind === 'general-alive');
  assert.equal(general.pass, false);
  assert.deepEqual(general.firstAchieved, { step: 0, turn: 0 });
  assert.deepEqual(general.firstFailed, { step: 2, turn: 2 });
  assert.equal(general.checkedThroughTurn, 2);
});

test('a dead scripted seat is skipped with the unified seat_eliminated reason', async (t) => {
  const scenario = normalizeScenario({
    version: 1, id: 'dead-script-seat', title: 'dead script seat', testedSeat: 0, deadlineTurn: 6,
    map: { width: 5, height: 3, generals: [6, 8, 4, 14], mountains: [], cities: [],
      initialTiles: [{ index: 6, owner: 0, armies: 30 }, { index: 7, owner: 0, armies: 20 }, { index: 8, owner: 1, armies: 5 },
        { index: 4, owner: 2, armies: 1000 }, { index: 14, owner: 3, armies: 1000 }] },
    opponents: [{ seat: 1, actions: [{ turn: 5, move: { from: 8, to: 9, half: false },
      requires: [{ kind: 'tile-owner', index: 8, owner: 1 }], skipReason: 'source_lost' }] }],
    success: [{ kind: 'general-eliminated', seat: 1 }, { kind: 'general-alive', seat: 0 }, { kind: 'illegal-actions-zero' }],
  });
  const out = temp(t);
  const result = await runScenario(scenario, { profile: 'easy', outDir: out });
  assert.equal(result.status, 'passed', JSON.stringify(result.final));
  assert.ok(result.counters.scriptSkipped >= 1);
  const log = lines(path.join(out, 'dead-script-seat.easy.jsonl'));
  const record = log.find((entry) => entry.kind === 'step' && entry.turn === 5).scripts.find((entry) => entry.seat === 1);
  assert.equal(record.status, 'skipped');
  assert.equal(record.reason, 'seat_eliminated');
});

test('the CLI run-all refuses a nonempty output directory before starting', async (t) => {
  const out = temp(t);
  fs.writeFileSync(path.join(out, 'keep.txt'), 'keep');
  await assert.rejects(() => runAll({ profiles: ['easy'], scenarios: ['short-path-city'], out }), /not empty/);
  assert.deepEqual(fs.readdirSync(out), ['keep.txt']);
});

test('city-half source collection includes real TS/Python under src/agent and rejects missing files', (t) => {
  const real = policySource('city-half-1');
  assert.ok(real.files['src/agent/city-half.ts']);
  assert.ok(real.files['src/agent/python-channel.ts']);
  assert.ok(real.files['src/agent/city-half/vendor/base/bot_moves.py']);
  assert.ok(real.files['src/agent/city-half/vendor/base/client/map.py']);
  assert.ok(!Object.keys(real.files).some((name) => name.includes('__pycache__') || name.endsWith('.pyc')));

  const repo = temp(t), tool = temp(t);
  const write = (root, name, value = 'x') => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  for (const name of ['city-half.ts', 'python-channel.ts', 'contracts.ts', 'strategy.ts'])
    write(repo, `src/agent/${name}`, `${name}\n`);
  for (const name of ['adapter.py', 'backend.py', 'vendor/bot_blob.py', 'vendor/base/bot_moves.py', 'vendor/base/client/map.py'])
    write(repo, `src/agent/city-half/${name}`, `${name}\n`);
  write(repo, 'src/agent/city-half/vendor/base/__pycache__/map.cpython.pyc', 'ignored');
  write(tool, 'practice/profiles.mjs', 'profiles\n');
  const roots = { repoRoot: repo, toolDir: tool };
  const first = policySource('city-half-1', {}, roots);
  write(repo, 'src/agent/city-half/vendor/base/client/map.py', 'changed map\n');
  const second = policySource('city-half-1', {}, roots);
  assert.notEqual(first.hash, second.hash, 'a real source edit changes the frozen policy hash');
  assert.ok(!Object.keys(second.files).some((name) => name.includes('__pycache__')));
  fs.rmSync(path.join(repo, 'src/agent/city-half/backend.py'));
  assert.throws(() => policySource('city-half-1', {}, roots), /missing city-half source/);
});

test('failure reproduction commands target a new output directory', async (t) => {
  const out = temp(t);
  const result = await runScenario('short-path-city', { profile: 'easy', policy: { step: () => ({ move: null }) }, outDir: out });
  const comparison = buildComparison([result]);
  comparison.outDir = out;
  const markdown = comparisonMarkdown(comparison);
  const repro = path.join(out, 'repro', 'short-path-city-easy');
  assert.ok(markdown.includes(repro));
  assert.ok(!markdown.includes(`--out ${out}\``));
  assert.match(markdown, /未达成目标：tile-owner:11（截止 turn 8 未达成）/);
});

test('two-threats-reserve checks capital protection across two sequential attacks, not tile 11 ownership', async (t) => {
  const scenario = loadScenario('two-threats-reserve');
  assert.deepEqual(scenario.opponents[0].actions.map((action) => action.turn), [1, 2]);
  assert.ok(scenario.success.some((condition) => condition.kind === 'tile-owner' && condition.index === 6));
  assert.ok(!scenario.success.some((condition) => condition.index === 11));

  const out = temp(t);
  const half = { step: (() => { let turn = 0; return () => ({ move: turn++ === 0 ? { from: 6, to: 7, half: true } : null }); })() };
  const halfResult = await runScenario(scenario, { profile: 'easy', policy: half, outDir: out });
  assert.equal(halfResult.status, 'passed', JSON.stringify(halfResult.final));
  assert.equal(halfResult.final.conditions.find((condition) => condition.kind === 'general-alive').pass, true);
  assert.ok(halfResult.final.conditions.find((condition) => condition.kind === 'tile-armies-at-least').pass);
  const halfLog = lines(path.join(out, 'two-threats-reserve.easy.jsonl'));
  assert.equal(halfLog.find((entry) => entry.kind === 'step' && entry.turn === 1).scripts[0].status, 'submitted');
  assert.equal(halfLog.find((entry) => entry.kind === 'step' && entry.turn === 2).scripts[0].outcome.kind, 'executed');

  const garrisonOut = temp(t);
  const garrison = await runScenario(scenario, { profile: 'easy', policy: { step: () => ({ move: null }) }, outDir: garrisonOut });
  assert.equal(garrison.status, 'passed', JSON.stringify(garrison.final));
  const garrisonLog = lines(path.join(garrisonOut, 'two-threats-reserve.easy.jsonl'));
  assert.equal(garrisonLog.find((entry) => entry.kind === 'step' && entry.turn === 1).scripts[0].outcome.kind, 'executed');
  assert.equal(garrisonLog.find((entry) => entry.kind === 'step' && entry.turn === 2).scripts[0].outcome.kind, 'executed');

  const allOut = { step: (() => { let turn = 0; return () => ({ move: turn++ === 0 ? { from: 6, to: 7, half: false } : null }); })() };
  const allOutResult = await runScenario(scenario, { profile: 'easy', policy: allOut, outDir: temp(t) });
  assert.equal(allOutResult.status, 'failed');
  assert.equal(allOutResult.final.testedAlive, false);
  assert.equal(allOutResult.final.conditions.find((condition) => condition.kind === 'general-alive').pass, false);
  assert.ok(allOutResult.final.conditions.find((condition) => condition.kind === 'tile-owner').firstFailed);
});

test('mountain-detour freeze is unchanged and its scenario documentation names objective timeout only', () => {
  const scenario = loadScenario('mountain-detour');
  assert.equal(scenario.deadlineTurn, 24);
  assert.ok(scenario.success.some((condition) => condition.kind === 'tile-owner' && condition.index === 12));
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /mountain-detour[^\n]*未在截止夺城|未在截止夺城[^\n]*mountain-detour/);
});

test('the same scenario and profile reproduce the same trace and final state', async (t) => {
  const first = await runScenario('short-path-city', { profile: 'easy', outDir: temp(t) });
  const second = await runScenario('short-path-city', { profile: 'easy', outDir: temp(t) });
  assert.equal(first.final.traceHash, second.final.traceHash);
  assert.equal(first.final.stateHash, second.final.stateHash);
  assert.deepEqual(first.firstAchieved, second.firstAchieved);
});

test('a four-seat scenario runs all seats with per-player fog observations', async (t) => {
  const out = temp(t);
  const result = await runScenario('four-seat-third-party', { profile: 'easy', outDir: out });
  assert.equal(result.status, 'passed', JSON.stringify(result.final));
  assert.equal(result.turns, 12);
  const log = lines(path.join(out, 'four-seat-third-party.easy.jsonl'));
  assert.equal(log[0].init.playerCount, 4);
  const step = log.find((entry) => entry.kind === 'step' && entry.turn === 2);
  assert.equal(step.scripts.length, 3);
  assert.equal(step.outcomes.length, 4);
  assert.ok(step.observation.ownGeneral);
  assert.ok(step.observation.visibleEnemies.length > 0);
});

test('the easy profile passes all ten frozen scenarios without invalid runs', async (t) => {
  for (const summary of scenarioSummaries()) {
    const result = await runScenario(summary.id, { profile: 'easy', outDir: temp(t) });
    assert.equal(result.status, 'passed', `${summary.id}: ${JSON.stringify(result.final)}`);
    assert.equal(result.counters.illegal, 0);
  }
});

test('naive is a weak control that fails the focused short-path and interception cases', async (t) => {
  for (const id of ['short-path-city', 'adjacent-intercept']) {
    const result = await runScenario(id, { profile: 'naive', outDir: temp(t) });
    assert.equal(result.status, 'failed', `${id} unexpectedly passed`);
  }
});
