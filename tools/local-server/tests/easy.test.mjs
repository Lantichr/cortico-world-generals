import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, assertSupported, resolveProfile, verifiedPolicy } from '../practice/profiles.mjs';
import { Referee } from '../referee-adapter.mjs';

const initial = (index, owner, armies) => ({ index, owner, armies });
async function game(t, map) {
  const ref = new Referee(map);
  const policy = await createPolicy('easy', { gameId: 'easy-test', playerCount: map.generals.length, playerIndex: 0, width: map.width, height: map.height });
  t.after(() => policy.close());
  let attackIndex = 0;
  return { ref, policy,
    observe: () => ({ ...ref.observe(0), attackIndex }),
    async step(opponents = []) {
      const reply = await policy.step({ ...ref.observe(0), attackIndex });
      assert.equal(ref.validate(0, reply.move), null, JSON.stringify(reply));
      if (reply.move) attackIndex++;
      ref.step([reply.move, ...Array.from({ length: map.generals.length - 1 }, (_, i) => opponents[i] ?? null)]);
      return reply;
    } };
}

test('easy takes a known city through owned tiles and confirms arrival from processed observations', async t => {
  const g = await game(t, { width: 7, height: 3, generals: [8, 19], mountains: [], cities: [{ index: 11, armies: 12 }],
    initialTiles: [initial(8, 0, 40), initial(9, 0, 1), initial(10, 0, 1), initial(19, 1, 1000)] });
  const trace = [];
  for (let i = 0; i < 12 && g.ref.engine.map.tileAt(11) !== 0; i++) trace.push(await g.step());
  assert.equal(g.ref.engine.map.tileAt(11), 0);
  assert.ok(trace.some(r => r.task.kind === 'capture_city' && r.task.target === 11));
  assert.deepEqual(trace.filter(r => r.move).map(r => r.move.to), [9, 10, 11]);
});

test('easy preserves a visible-threat home reserve while marching to a known enemy general', async t => {
  const g = await game(t, { width: 5, height: 3, generals: [6, 8], mountains: [], cities: [],
    initialTiles: [initial(6, 0, 50), initial(7, 0, 1), initial(8, 1, 5)] });
  const trace = [];
  for (let i = 0; i < 12 && g.ref.winner === null; i++) trace.push(await g.step());
  assert.equal(g.ref.winner, 0);
  assert.ok(trace.some(r => r.task.kind === 'capture_general'));
  assert.ok(trace.some(r => r.move?.from === 6 && r.move.half));
});

test('easy reinforces an underfunded general before the scripted enemy attack', async t => {
  const g = await game(t, { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
    initialTiles: [initial(6, 0, 3), initial(7, 0, 20), initial(11, 1, 12), initial(14, 1, 1000)] });
  const first = await g.step();
  assert.deepEqual(first.move, { from: 7, to: 6, half: false });
  assert.equal(first.task.kind, 'defend');
  await g.step([{ from: 11, to: 6, half: false }]);
  assert.equal(g.ref.engine.map.tileAt(6), 0); assert.equal(g.ref.alive[0], true);
});

test('easy removes an adjacent attacker instead of waiting for the ordinary move cadence', async t => {
  const g = await game(t, { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
    initialTiles: [initial(6, 0, 20), initial(11, 1, 5), initial(14, 1, 1000)] });
  const reply = await g.step();
  assert.equal(reply.task.kind, 'defend'); assert.equal(reply.execution.phase, 'intercept');
  assert.equal(g.ref.engine.map.tileAt(11), 0); assert.equal(g.ref.alive[0], true);
});

test('easy keeps its general garrison when another visible attacker makes the counterattack unsafe', async t => {
  const g = await game(t, { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [],
    initialTiles: [initial(6, 0, 20), initial(11, 1, 5), initial(12, 1, 20), initial(14, 1, 1000)] });
  for (let i = 0; i < 4; i++) assert.equal((await g.step()).move, null);
  assert.equal(g.ref.engine.map.tileAt(6), 0); assert.ok(g.ref.engine.map.armyAt(6) >= 20);
});

test('easy does not enter a neutral city whose visible defense exceeds its army', async t => {
  const g = await game(t, { width: 5, height: 3, generals: [6, 14], mountains: [], cities: [{ index: 7, armies: 20 }],
    initialTiles: [initial(6, 0, 8), initial(14, 1, 1000)] });
  const replies = [await g.step(), await g.step()];
  assert.ok(replies.every(r => r.move?.to !== 7)); assert.notEqual(g.ref.engine.map.tileAt(7), 0);
});

test('easy reaches its known city around a visible mountain', async t => {
  const g = await game(t, { width: 7, height: 3, generals: [8, 19], mountains: [9], cities: [{ index: 11, armies: 12 }],
    initialTiles: [initial(8, 0, 40), initial(10, 0, 1), initial(19, 1, 1000)] });
  const moves = [];
  for (let i = 0; i < 24 && g.ref.engine.map.tileAt(11) !== 0; i++) {
    const reply = await g.step(); if (reply.move) moves.push(reply.move);
  }
  assert.equal(g.ref.engine.map.tileAt(11), 0); assert.ok(moves.every(m => m.to !== 9));
});

test('easy takes a City-State free city using its observed negative garrison', async t => {
  const g = await game(t, { width: 7, height: 3, generals: [8, 19], mode: 'city-state', mountains: [], cities: [{ index: 9, armies: -1 }],
    initialTiles: [initial(8, 0, 1), initial(19, 1, 1000)] });
  for (let i = 0; i < 4 && g.ref.engine.map.tileAt(9) !== 0; i++) await g.step();
  assert.equal(g.ref.engine.map.tileAt(9), 0);
});

test('easy does not move its main-force marker when a proposed move was never submitted', async t => {
  const g = await game(t, { width: 7, height: 3, generals: [8, 19], mountains: [], cities: [{ index: 11, armies: 12 }],
    initialTiles: [initial(8, 0, 40), initial(9, 0, 1), initial(10, 0, 1), initial(19, 1, 1000)] });
  await g.step();
  const proposal = await g.policy.step(g.observe()); assert.equal(proposal.move.from, 8);
  g.ref.step([null, null]);
  const next = await g.policy.step(g.observe()); assert.equal(next.execution.mainTile, 8);
});

test('medium and hard aliases retain frozen implementations and make the same decisions', async t => {
  for (const [alias, canonical] of [['s1-new', 'medium'], ['s1-old', 'hard']]) {
    assert.equal(resolveProfile(alias), canonical);
    assert.equal(verifiedPolicy(alias).entry.href, verifiedPolicy(canonical).entry.href);
    const init = { gameId: 'aliases', width: 3, height: 3, playerCount: 2, playerIndex: 0 };
    const a = await createPolicy(alias, init, { decisionBudgetMs: 200, maxSearchNodes: 50 });
    const b = await createPolicy(canonical, init, { decisionBudgetMs: 200, maxSearchNodes: 50 });
    t.after(async () => { await a.close(); await b.close(); });
    const ref = new Referee({ width: 3, height: 3, generals: [0, 8], mountains: [], cities: [], initialTiles: [initial(0, 0, 30), initial(8, 1, 5)] });
    const x = await a.step(ref.observe(0)), y = await b.step(ref.observe(0));
    assert.deepEqual(x.move, y.move); assert.equal(x.reason, y.reason);
    assert.equal(a.metadata.profile, canonical); assert.equal(a.metadata.implementation, b.metadata.implementation);
  }
});

test('city-half and naive accept supported special rules while simple easy and frozen S1 keep their rule gate', () => {
  for (const name of ['city-half-1', 'naive']) {
    assert.doesNotThrow(() => assertSupported(name, { modifiers: [9] }));
    assert.doesNotThrow(() => assertSupported(name, { modifiers: [], deserts: [1] }));
  }
  for (const name of ['easy', 'medium', 'hard', 's1-new', 's1-old']) {
    assert.throws(() => assertSupported(name, { modifiers: [9] }), /standard and City-State/);
    assert.throws(() => assertSupported(name, { modifiers: [], deserts: [1] }), /standard and City-State/);
    assert.doesNotThrow(() => assertSupported(name, { modifiers: [1] }));
  }
});
