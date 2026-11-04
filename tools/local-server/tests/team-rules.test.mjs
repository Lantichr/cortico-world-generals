import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Referee, normalizeMapSpec } from '../referee-adapter.mjs';
import { RulesEngine, VisionMap } from '../rules-engine.mjs';
import { generateLocalMap, generateMultiMap } from '../maps.mjs';
import { buildBranchSeed, createRefereeFromBranchSeed } from '../replay-branch.mjs';
import { stateHash } from '../replay-store.mjs';
import { launch, observation } from './support/harness.mjs';

const rules = ['city-state', 'leapfrog', 'defection', 'lookouts', 'observatories', 'swamps', 'deserts', 'mixed'];
const move = (from, to, half = false) => ({ from, to, half });
const tile = (index, owner, armies) => ({ index, owner, armies });
const ruleMode = rule => ['city-state', 'leapfrog', 'defection'].includes(rule) ? rule : 'standard';
const terrain = rule => rule === 'mixed' ? ['lookouts', 'observatories', 'swamps', 'deserts']
  : ruleMode(rule) === 'standard' ? [rule] : [];

// Build the official replay independently of the adapter's replayForRules conversion.
function official(spec) {
  const players = spec.generals.map((_, i) => i), modifier = { 'city-state': 1, leapfrog: 0, defection: 9 }[spec.mode];
  const replay = { version: 19, mapWidth: spec.width, mapHeight: spec.height,
    generals: spec.generals, mountains: spec.mountains, cities: spec.cities.map(c => c.index),
    cityArmies: spec.cities.map(c => c.armies), lookouts: spec.lookouts ?? [], observatories: spec.observatories ?? [],
    swamps: spec.swamps ?? [], deserts: spec.deserts ?? [], tunnels: [], strongholds: [], lights: [],
    neutrals: [], neutralArmies: [], modifiers: modifier === undefined ? [] : [modifier],
    usernames: players.map(p => `Player ${p}`), stars: [], playerColors: players, teams: spec.teams,
    moves: [], afks: [], chats: [], generalTrades: [] };
  const engine = new RulesEngine(replay, { createMap: () => new VisionMap(spec.width, spec.height, spec.teams, replay.modifiers) });
  engine.turn = 1; engine.onReplaySystemMessage = () => {};
  for (const t of spec.initialTiles ?? []) { engine.map.setTile(t.index, t.owner); engine.map.setArmy(t.index, t.armies); }
  engine.recalculateScores();
  return engine;
}
function advance(engine, moves) {
  moves.forEach((m, p) => { if (m) engine.inputBuffer[p].push([m.from, m.to, m.half, engine.turn]); });
  engine.update();
}
function assertOfficial(ref, engine) {
  const state = ref.snapshot(), size = ref.width * ref.height;
  assert.equal(state.turn, engine.turn);
  assert.deepEqual(state.armies, Array.from(engine.map._armies));
  assert.deepEqual(state.terrain, Array.from(engine.map._map));
  assert.deepEqual(state.generals, Array.from(engine.generals));
  assert.deepEqual(state.cities, Array.from(engine.cities));
  assert.deepEqual(Array.from(state.alive), Array.from(engine.sockets, s => !s.dead));
  assert.deepEqual(Array.from(state.scores), Array.from(engine.leaderboardScores, s => ({ i: s.i, total: s.total, tiles: s.tiles, dead: !!s.dead })));
  const mask = engine.map.computeVisibility([], engine.cities, engine.generals, engine.turn);
  for (let p = 0; p < ref.playerCount; p++) {
    const serialized = engine.map.serialized(p, engine.cities, mask, ref.width, ref.height, Array.from({ length: size }, (_, i) => i));
    const o = ref.observe(p), visible = index => index >= 0 && !!(mask[index] & (1 << p));
    assert.deepEqual(o.armies, Array.from(serialized.slice(2, size + 2)));
    assert.deepEqual(o.terrain, Array.from(serialized.slice(size + 2, size * 2 + 2)));
    assert.deepEqual(o.generals, Array.from(engine.generals, index => visible(index) ? index : -1));
    assert.deepEqual(o.cities, Array.from(engine.cities).filter(visible));
    assert.deepEqual(o.teams, ref.spec.teams);
  }
}
const fixed = extra => normalizeMapSpec({ width: 15, height: 9, generals: [16, 18, 116, 118],
  mountains: [], cities: [], teams: [0, 0, 1, 1], ...extra }, 4);

for (const rule of rules) for (const players of [4, 6]) test(`team + ${rule}: ${players} seats match official settlement, production, vision and replay continuation`, () => {
  const mode = ruleMode(rule), generate = players === 4 ? generateLocalMap : generateMultiMap;
  const spec = normalizeMapSpec({ ...generate(317, 17, 17, players, mode, terrain(rule)),
    teams: Array.from({ length: players }, (_, p) => p % 2) }, players);
  const ref = new Referee(spec), engine = official(spec);
  const record = { id: `team-${rule}-${players}`, mapSpec: spec, frames: [], result: null };
  let branch;
  for (let tick = 0; tick < 120 && ref.winner === null; tick++) {
    assertOfficial(ref, engine);
    const moves = spec.generals.map((_, p) => {
      if (engine.sockets[p].dead) return null;
      const legal = [];
      for (let from = 0; from < 289; from++) for (const to of engine.map.movableLookup[from])
        if (engine.checkAttackValid(p, from, to)) legal.push(move(from, to, tick % 3 === 0));
      return legal.length ? legal[(tick * 17 + p * 7) % legal.length] : null;
    });
    const outcomes = ref.step(moves); advance(engine, moves); assertOfficial(ref, engine);
    record.frames.push({ moves, outcomes, surrenders: [], turnAfter: ref.turn, stateHash: stateHash(ref.snapshot()) });
    if (branch) { branch.step(moves); assert.deepEqual(branch.snapshot(), ref.snapshot()); }
    if (tick === 7) {
      const seed = buildBranchSeed(record, record.frames.length);
      assert.equal(seed.matchKind, 'team');
      branch = createRefereeFromBranchSeed(seed);
      assert.deepEqual(branch.snapshot(), ref.snapshot());
    }
  }
});

for (const mode of ['city-state', 'leapfrog', 'defection']) test(`team + ${mode}: allied merge and general reinforcement retain ownership without combat side effects`, () => {
  const spec = fixed({ mode, cities: mode === 'city-state' ? [{ index: 47, armies: -1 }] : [],
    initialTiles: [tile(46, 0, 30), tile(47, 1, 10), tile(17, 0, 40), tile(18, 1, 5)] });
  const ref = new Referee(spec), engine = official(spec);
  const first = [move(46, 47), null, null, null];
  ref.step(first); advance(engine, first); assertOfficial(ref, engine);
  assert.equal(ref.snapshot().terrain[47], 0);
  assert.equal(ref.snapshot().armies[47], mode === 'city-state' ? 40 : 39);
  assert.equal(ref.snapshot().armies[16], 2);
  const second = [move(17, 18), null, null, null];
  ref.step(second); advance(engine, second); assertOfficial(ref, engine);
  assert.equal(ref.snapshot().terrain[18], 1);
  assert.deepEqual(ref.snapshot().generals, [16, 18, 116, 118]);
  assert.ok(ref.alive.every(Boolean));
});

test('team + City-State: allies share sight of the free city and preserve its capture bonus', () => {
  const ref = new Referee(fixed({ mode: 'city-state', cities: [{ index: 17, armies: -1 }], initialTiles: [tile(16, 0, 3)] }));
  assert.equal(ref.observe(1).armies[17], -1);
  ref.step([move(16, 17), null, null, null]);
  assert.equal(ref.snapshot().terrain[17], 0);
  assert.equal(ref.snapshot().armies[17], 4);
});

test('team + Leapfrog: an enemy general relocates only the attacker and leaves its teammate alive', () => {
  const ref = new Referee(fixed({ mode: 'leapfrog', initialTiles: [tile(115, 0, 40), tile(116, 2, 5)] }));
  ref.step([move(115, 116), null, null, null]);
  assert.deepEqual(ref.snapshot().generals, [116, 18, -1, 118]);
  assert.ok(ref.snapshot().cities.includes(16));
  assert.equal(ref.winner, null);
});

test('team + Defection: hostile casualties credit the attacker, not its allied general', () => {
  const ref = new Referee(fixed({ mode: 'defection', initialTiles: [tile(47, 0, 30), tile(48, 2, 10)] }));
  ref.step([move(47, 48), null, null, null]);
  assert.equal(ref.snapshot().armies[16], 12);
  assert.equal(ref.snapshot().armies[18], 2);
});

test('team + lookouts: allied adjacent forces grant shared vision and opponents suppress it', () => {
  const ref = new Referee(fixed({ lookouts: [67], initialTiles: [tile(66, 1, 100)] }));
  assert.equal(ref.observe(0).terrain[35], -1);
  assert.equal(ref.observe(1).terrain[35], -1);
  assert.equal(ref.validate(1, move(66, 67)), 'illegal_at_snapshot');
  ref.engine.map.setTile(68, 2); ref.engine.map.setArmy(68, 100);
  assert.equal(ref.observe(0).terrain[35], -3);
});

test('team + observatories: an ally supplies the shared ray without making the structure traversable', () => {
  const ref = new Referee(fixed({ observatories: [65], initialTiles: [tile(64, 1, 10)] }));
  assert.equal(ref.observe(0).terrain[72], -1);
  assert.equal(ref.observe(1).terrain[72], -1);
  assert.equal(ref.observe(2).terrain[65], -4);
  assert.equal(ref.validate(1, move(64, 65)), 'illegal_at_snapshot');
});

test('team + swamp and desert: shared ownership does not alter drain or round production', () => {
  const ref = new Referee(fixed({ swamps: [47], deserts: [48, 49], cities: [{ index: 49, armies: 0 }],
    initialTiles: [tile(47, 1, 1), tile(48, 1, 5), tile(49, 1, 5), tile(50, 1, 5)] }));
  ref.step([null, null, null, null]);
  assert.equal(ref.snapshot().terrain[47], -1);
  assert.equal(ref.snapshot().armies[47], 0);
  ref.engine.turn = 49; ref.step([null, null, null, null]);
  assert.equal(ref.snapshot().armies[48], 5);
  assert.equal(ref.snapshot().armies[49], 7);
  assert.equal(ref.snapshot().armies[50], 6);
});

async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('team reconnect timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

for (const rule of rules) test(`team + ${rule}: reconnect and restarted durable replay retain the shared frame and branch`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generals-team-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mode = ruleMode(rule), spec = normalizeMapSpec({ ...generateLocalMap(317, 17, 17, 4, mode, terrain(rule)), teams: [0, 0, 1, 1] }, 4);
  let h = await launch({ defaultPlayers: 4, mapFactory: () => spec, replayDir: dir });
  const clients = [];
  t.after(async () => { await Promise.allSettled(clients.map(c => c.close())); await h.stop(); });
  for (let i = 0; i < 4; i++) {
    const c = await h.connect(`p${i}`); clients.push(c);
    await c.joinAndName('team-rules', `private-${i}`, `Player ${i}`);
  }
  for (const c of clients) c.send('set_force_start', 'team-rules', true);
  const starts = await Promise.all(clients.map(c => c.waitFor('game_start')));
  await Promise.all(clients.map(c => c.waitFor('game_update')));
  const replayId = starts[0].args[0].replay_id;
  clients[1].ws.terminate();
  await until(() => h.server.state.rooms.get('team-rules').players[1].socket === null);
  const rejoined = await h.connect('rejoined'); clients.push(rejoined);
  rejoined.send('join_private', 'team-rules', 'private-1');
  const start = (await rejoined.waitFor('game_start')).args[0];
  const restored = observation((await rejoined.waitFor('game_update')).args[0]);
  assert.equal(start.replay_id, replayId); assert.equal(start.options.matchKind, 'team');
  assert.deepEqual(start.teams, spec.teams);
  const expected = new Referee(spec).observe(1);
  assert.deepEqual(restored.armies, expected.armies); assert.deepEqual(restored.terrain, expected.terrain);
  h.server.tick('team-rules');
  await h.stop(); h = await launch({ replayDir: dir });
  const response = await fetch(`${h.address.url}api/replays/${replayId}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ privateId: 'private-1' }) });
  const replay = await response.json(); assert.equal(response.status, 200, JSON.stringify(replay));
  assert.deepEqual(replay.frames[0].terrain, expected.terrain);
  const entries = fs.readFileSync(path.join(dir, `${replayId}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  const record = { ...entries[0].record, frames: entries.filter(e => e.kind === 'tick').map(e => e.frame),
    result: entries.findLast(e => e.kind === 'result')?.result };
  const branch = createRefereeFromBranchSeed(buildBranchSeed(record, 1));
  assert.deepEqual(branch.spec.teams, spec.teams);
  assert.deepEqual(branch.observe(0).terrain, branch.observe(1).terrain);
});
