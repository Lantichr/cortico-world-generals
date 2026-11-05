import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, verifiedPolicy, assertSupported } from '../practice/profiles.mjs';
import { loadRulePolicy } from '../practice/rule-policy.mjs';
import { ruleProduction, ruleKnownWall, refreshGeneralHistory, RULE_COMPATIBILITY } from '../practice/rules.mjs';
import { Referee, normalizeMapSpec } from '../referee-adapter.mjs';
import { generateLocalMap } from '../maps.mjs';
import { policySource } from '../acceptance/source.mjs';

const rules = ['city-state', 'leapfrog', 'defection', 'lookouts', 'observatories', 'swamps', 'deserts', 'mixed'];
const profiles = ['easy', 'medium', 'hard'];
const modeFor = rule => ['city-state', 'leapfrog', 'defection'].includes(rule) ? rule : 'standard';
const terrainFor = rule => rule === 'mixed' ? ['lookouts', 'observatories', 'swamps', 'deserts']
  : modeFor(rule) === 'standard' ? [rule] : [];
const tile = (index, owner, armies) => ({ index, owner, armies });
const fixed = extra => normalizeMapSpec({ width: 15, height: 9, generals: [16, 18, 116, 118],
  mountains: [], cities: [], ...extra }, 4);
const initFor = (ref, profile) => ({ ...ref.observe(0), mode: ref.spec.mode, gameId: `rules-${profile}`, playerIndex: 0 });

test('special production matches official idle frames across even ticks and the turn-50 boundary', () => {
  const spec = fixed({ swamps: [47, 51, 16], deserts: [48, 49, 18], cities: [{ index: 49, armies: 0 }, { index: 51, armies: 0 }],
    initialTiles: [tile(47, 0, 80), tile(48, 0, 80), tile(49, 0, 80), tile(50, 0, 80), tile(51, 0, 80)] });
  const ref = new Referee(spec), indices = [47, 48, 49, 50, 51, 16, 18], starts = indices.map(index => ref.snapshot().armies[index]);
  for (let tick = 0; tick < 101; tick++) {
    const state = ref.snapshot();
    indices.forEach((index, i) => assert.equal(state.armies[index], starts[i] + ruleProduction({
      swamp: spec.swamps.includes(index), desert: spec.deserts.includes(index), city: [49, 51].includes(index),
      general: [16, 18].includes(index) }, 1, ref.turn)));
    ref.step([null, null, null, null]);
  }
});

for (const profile of profiles) test(`${profile} tolerates a one-army swamp becoming neutral on the next authoritative frame`, async () => {
  const ref = new Referee(fixed({ swamps: [47], initialTiles: [tile(47, 0, 1), tile(16, 0, 20)] }));
  const policy = await createPolicy(profile, initFor(ref, profile));
  try {
    await policy.step(ref.observe(0));
    ref.step([null, null, null, null]);
    assert.equal(ref.snapshot().terrain[47], -1);
    assert.equal(ref.snapshot().armies[47], 0);
    const result = await policy.step(ref.observe(0));
    assert.equal(ref.validate(0, result.move), null);
    if (result.move) assert.notEqual(result.move.from, 47);
  } finally { await policy.close(); }
});

for (const profile of ['medium', 'hard']) test(`${profile} retains snapshot hashes and replaces both local and imported rule calculations`, async () => {
  const frozen = verifiedPolicy(profile), native = await import(frozen.entry.href), derived = loadRulePolicy(frozen);
  assert.notEqual(derived.GeneralsAgent, native.GeneralsAgent);
  assert.equal(derived.analysis.production({ desert: true, city: false }, 49, 50), 0);
  assert.equal(derived.analysis.production({ swamp: true }, 1, 2), -1);
  assert.equal(derived.analysis.production({ desert: true, city: true }, 49, 50), 1);
  const tiles = Array.from({ length: 3 }, (_, index) => ({ index, terrain: index === 1 ? -5 : -1, visible: true, tunnelLimit: 0 }));
  const o = { width: 3, height: 1, tiles, history: [null, null, null] };
  assert.equal(derived.analysis.distances(o, 0, true)[2], Infinity);
  o.tiles[1] = { ...o.tiles[1], terrain: -4, visible: false }; o.history[1] = { terrain: -6 };
  assert.equal(derived.analysis.distances(o, 0, true)[2], Infinity);
  assert.equal(ruleKnownWall(o, 1), true);
  assert.doesNotThrow(() => verifiedPolicy(profile));
});

test('a newly confirmed Leapfrog general removes only its obsolete historical landmark', () => {
  const history = [{ index: 16, general: true, owner: 0, armies: 80, lastSeenTurn: 1 },
    { index: 18, general: true, owner: 1, armies: 5, lastSeenTurn: 1 }];
  refreshGeneralHistory(history, [20, -1]);
  assert.equal(history[0].general, false); assert.equal(history[0].armies, 80);
  assert.equal(history[1].general, true);
});

for (const profile of profiles) for (const rule of rules) for (const team of [false, true])
  test(`${profile}: ${rule}${team ? ' team' : ' duel'} makes legal decisions on authoritative frames`, async () => {
    const players = team ? 4 : 2, mode = modeFor(rule);
    const map = normalizeMapSpec({ ...generateLocalMap(317, 15, 15, players, mode, terrainFor(rule)),
      ...(team ? { teams: [0, 1, 0, 1] } : {}) }, players);
    for (let p = 0; p < players; p++) (map.initialTiles ??= []).push(tile(map.generals[p], p, 80));
    const ref = new Referee(map), policy = await createPolicy(profile, initFor(ref, profile));
    const opponents = [];
    for (let p = 1; p < players; p++) opponents.push(await createPolicy('naive', { ...ref.observe(p), gameId: 'opponent' }));
    let decisions = 0, moves = 0;
    try {
      for (let tick = 0; tick < 100 && ref.winner === null; tick++) {
        const frame = ref.observe(0), before = structuredClone(frame);
        const result = await policy.step(frame); decisions++;
        assert.deepEqual(frame, before);
        assert.equal(ref.validate(0, result.move), null, JSON.stringify(result));
        if (result.move) {
          moves++;
          assert.equal(frame.terrain[result.move.from], 0);
          if (team) assert.notEqual(frame.terrain[result.move.to], 2);
        }
        const actions = [result.move];
        for (let p = 1; p < players; p++) actions.push(ref.alive[p] ? (await opponents[p - 1].step(ref.observe(p))).move : null);
        ref.step(actions);
        if (!ref.alive[0]) break;
      }
      assert.ok(decisions > 0); assert.ok(moves > 0);
      if (rule !== 'city-state') {
        assert.equal(policy.metadata.ruleCompatibility, RULE_COMPATIBILITY);
        const source = policySource(profile, policy.metadata);
        assert.ok(source.files['practice/rules.mjs']);
        if (profile !== 'easy') assert.ok(source.files['practice/rule-policy.mjs']);
      }
    } finally { await Promise.all([policy, ...opponents].map(p => p.close())); }
  });

for (const profile of profiles) test(`${profile} follows the relocated Leapfrog home on the next frame`, async () => {
  const ref = new Referee(fixed({ mode: 'leapfrog', teams: [0, 1, 0, 1],
    initialTiles: [tile(17, 0, 40), tile(18, 1, 5)] }));
  const policy = await createPolicy(profile, initFor(ref, profile));
  try {
    await policy.step(ref.observe(0));
    ref.step([{ from: 17, to: 18, half: false }, null, null, null]);
    assert.equal(ref.observe(0).generals[0], 18);
    const result = await policy.step(ref.observe(0));
    assert.equal(result.observedTurn, ref.turn);
    assert.notEqual(result.reason, 'own_general_unavailable');
    assert.equal(ref.validate(0, result.move), null);
  } finally { await policy.close(); }
});

for (const profile of profiles) test(`${profile} crosses a forced swamp corridor and captures a desert city`, async () => {
  const map = normalizeMapSpec({ width: 5, height: 3, generals: [5, 9], cities: [{ index: 8, armies: 20 }],
    mountains: Array.from({ length: 15 }, (_, i) => i).filter(i => i < 5 || i > 9), swamps: [7], deserts: [8],
    initialTiles: [tile(6, 0, 40)] }, 2);
  const ref = new Referee(map), policy = await createPolicy(profile, initFor(ref, profile));
  let crossed = false;
  try {
    for (let tick = 0; tick < 12 && ref.winner === null; tick++) {
      const result = await policy.step(ref.observe(0));
      assert.equal(ref.validate(0, result.move), null);
      ref.step([result.move, null]);
      crossed ||= ref.snapshot().terrain[7] === 0;
      if (ref.snapshot().terrain[8] === 0) break;
    }
    assert.ok(crossed); assert.equal(ref.snapshot().terrain[8], 0);
  } finally { await policy.close(); }
});

test('companions still reject unsupported combinations and city-half team control', () => {
  for (const profile of profiles) {
    assert.throws(() => assertSupported(profile, { modifiers: [0, 9] }), /Unsupported/);
    assert.throws(() => assertSupported(profile, { modifiers: [9], swamps: [1] }), /Unsupported/);
  }
  assert.throws(() => assertSupported('city-half-1', { teams: [0, 0, 1, 1] }), /teams/);
});
