import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Referee, normalizeMapSpec } from '../referee-adapter.mjs';
import { stateHash, sourceVersion } from '../replay-store.mjs';
import { engineSha256 } from '../referee/referee.mjs';
import { rulesEngineSha256 } from '../rules-engine.mjs';
import {
  BRANCH_PREFIX_TICK_LIMIT, ReplayBranchError, branchMetadata, branchProvenance, branchSeats,
  buildBranchSeed, createRefereeFromBranchSeed, initialRefereeForReplay, inspectReplaySource,
  refereeAtFrame, replayRecordFrames,
} from '../replay-branch.mjs';

const HASH = /^[0-9a-f]{64}$/;
const seatsOf = (count) => Array.from({ length: count }, (_, index) => index);

function map(spec, players = spec.generals.length) {
  return normalizeMapSpec(spec, players);
}

function newRecord(mapSpec, options = {}) {
  return {
    id: randomUUID(), mapSpec, frames: [], truncated: false, result: null,
    participants: [{ privateId: 'private-a', playerIndex: 0 }, { privateId: 'private-b', playerIndex: 1 }],
    players: [{ name: 'Alice', color: 0 }, { name: 'Bob', color: 1 }, { name: 'Cara', color: 2 }],
    ...options,
  };
}

function tick(referee, moves, surrenders = []) {
  const outcomes = referee.step(moves, surrenders);
  return {
    turnAfter: referee.turn,
    moves: moves.map((move) => (move ? { from: move.from, to: move.to, half: move.half } : null)),
    surrenders: [...surrenders],
    attackIndices: moves.map((_, seat) => seat),
    outcomes: structuredClone(outcomes),
    stateHash: stateHash(referee.snapshot()),
  };
}

function game(mapSpec, ticks, movesAt, surrendersAt = () => []) {
  const referee = new Referee(mapSpec);
  const record = newRecord(mapSpec);
  const snapshots = [referee.snapshot()];
  const observations = [seatsOf(referee.playerCount).map((seat) => referee.observe(seat))];
  for (let step = 0; step < ticks; step++) {
    record.frames.push(tick(referee, movesAt(step, referee), surrendersAt(step, referee)));
    snapshots.push(referee.snapshot());
    observations.push(seatsOf(referee.playerCount).map((seat) => referee.observe(seat)));
  }
  return { referee, record, snapshots, observations };
}

function assertReplayError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ReplayBranchError, `expected ReplayBranchError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

function continueTogether(original, branch, ticks, movesAt, label) {
  for (let step = 0; step < ticks; step++) {
    const moves = movesAt(step);
    original.step(moves);
    branch.step(moves);
    assert.deepEqual(branch.snapshot(), original.snapshot(), `${label}: diverged at step ${step}, turn ${original.turn}`);
  }
}

const standard4 = (step) => [
  { from: 0, to: 1, half: step % 2 === 0 },
  { from: 7, to: 6, half: false },
  { from: 56, to: 57, half: true },
  { from: 63, to: 62, half: false },
];

const ffaAfterCapture = (step) => [
  { from: 5, to: 6, half: step % 2 === 0 },
  null,
  { from: 7, to: 6, half: false },
];

const standardMapA = map({ width: 8, height: 8, generals: [0, 7, 56, 63],
  mountains: [19, 20, 43, 44], cities: [{ index: 27, armies: 20 }, { index: 36, armies: 20 }], mode: 'standard' }, 4);

test('midgame prefix rebuilds every frame and both sides stay identical across the turn-50 growth node', () => {
  const source = game(standardMapA, 12, standard4);
  assert.equal(source.referee.turn, 13);
  assert.deepEqual(initialRefereeForReplay(source.record).snapshot(), source.snapshots[0]);
  const replayed = replayRecordFrames(source.record);
  assert.equal(replayed.frames.length, 13);
  for (let index = 0; index < replayed.frames.length; index++) {
    assert.equal(replayed.frames[index].turn, source.snapshots[index].turn);
    assert.equal(replayed.frames[index].stateHash, stateHash(source.snapshots[index]));
  }
  for (let frameIndex = 0; frameIndex <= source.record.frames.length; frameIndex++) {
    const seed = buildBranchSeed(source.record, frameIndex);
    const rebuilt = createRefereeFromBranchSeed(seed);
    assert.deepEqual(rebuilt.snapshot(), source.snapshots[frameIndex], `snapshot differs at frame ${frameIndex}`);
    assert.deepEqual(rebuilt.observe(0), source.observations[frameIndex][0], `observation differs at frame ${frameIndex}`);
    assert.equal(seed.turn, source.snapshots[frameIndex].turn);
    assert.equal(seed.sourceStateHash, stateHash(source.snapshots[frameIndex]));
    assert.equal(seed.prefix.length, frameIndex);
    assert.equal(seed.matchKind, 'ffa');
    assert.deepEqual(seed.mapSpec, source.record.mapSpec);
    for (const frame of seed.prefix) assert.deepEqual(Object.keys(frame).sort(), ['moves', 'stateHash', 'surrenders', 'turnAfter']);
  }
  assert.deepEqual(refereeAtFrame(source.record, 5).snapshot(), source.snapshots[5]);

  const branchIndex = 12;
  const seed = buildBranchSeed(source.record, branchIndex);
  const branch = createRefereeFromBranchSeed(seed);
  assert.deepEqual(branch.snapshot(), source.snapshots[branchIndex]);
  assert.deepEqual(branchMetadata(seed), {
    replayId: source.record.id, frameIndex: branchIndex, turn: 13, matchKind: 'ffa',
    liveSeats: [0, 1, 2, 3], stateHash: stateHash(source.snapshots[branchIndex]),
  });
  assert.deepEqual(Object.keys(branchMetadata(seed)).sort(), ['frameIndex', 'liveSeats', 'matchKind', 'replayId', 'stateHash', 'turn']);

  continueTogether(source.referee, branch, 50, standard4, 'standard 4p');
  assert.equal(source.referee.turn, 63);
  assert.equal(branch.turn, 63);
  assert.deepEqual(branch.snapshot(), source.referee.snapshot());
});

test('half moves, city capture and general capture survive a 3-player FFA branch with the dead seat still dead', () => {
  const mapB = map({ width: 4, height: 2, generals: [0, 5, 7], cities: [{ index: 2, armies: 3 }],
    mountains: [], mode: 'standard', initialTiles: [{ index: 1, owner: 0, armies: 50 }] }, 3);
  const script = (step) => step === 0
    ? [{ from: 1, to: 2, half: true }, null, null]
    : [{ from: 1, to: 5, half: false }, null, null];
  const source = game(mapB, 2, script);
  assert.equal(source.snapshots[1].armies[1], 25, 'a half move must leave half the army on the source tile');
  assert.equal(source.snapshots[1].terrain[2], 0, 'the half army captured the city');
  assert.deepEqual(source.snapshots[2].alive, [true, false, true]);
  assert.equal(source.snapshots[2].generals[1], -1);
  assert.equal(source.snapshots[2].armies[1], 1);
  assert.equal(source.referee.winner, null);

  const seed = buildBranchSeed(source.record, 2);
  const branch = createRefereeFromBranchSeed(seed);
  assert.deepEqual(branch.snapshot(), source.snapshots[2]);
  assert.equal(seed.playerCount, 3);
  assert.equal(seed.matchKind, 'ffa');
  assert.deepEqual(branchSeats(seed), {
    playerCount: 3, liveSeats: [0, 2],
    seats: [{ index: 0, alive: true }, { index: 1, alive: false }, { index: 2, alive: true }],
    participantSlots: [{ slot: 0, seat: 0 }, { slot: 1, seat: 2 }],
  });
  assert.equal(branch.snapshot().armies[1], 1);
  assert.equal(branch.snapshot().terrain[2], 0);
  assert.equal(branch.observe(1).playerIndex, 1);

  const moves = ffaAfterCapture;
  continueTogether(source.referee, branch, 50, moves, '3p ffa after capture');
  assert.equal(source.referee.turn, 53);
  assert.equal(branch.alive[1], false);
  assert.equal(branch.snapshot().generals[1], -1);
  assert.equal(branch.snapshot().scores.find((score) => score.i === 1).dead, true);
  assert.equal(branch.snapshot().scores.filter((score) => !score.dead).length, 2);
});

test('a surrendered seat stays dead in a branch and the branch keeps three seats', () => {
  const mapF = map({ width: 4, height: 2, generals: [0, 5, 7], cities: [], mountains: [], mode: 'standard' }, 3);
  const source = game(mapF, 1, () => [null, null, null], () => [1]);
  assert.deepEqual(source.snapshots[1].alive, [true, false, true]);
  const seed = buildBranchSeed(source.record, 1);
  const branch = createRefereeFromBranchSeed(seed);
  assert.deepEqual(branch.snapshot(), source.snapshots[1]);
  assert.equal(seed.matchKind, 'ffa');
  assert.deepEqual(seed.liveSeats, [0, 2]);
  assert.equal(branch.snapshot().scores.find((score) => score.i === 1).dead, true);
  const moves = (step) => [{ from: 0, to: 1, half: step % 2 === 0 }, { from: 5, to: 4, half: false }, { from: 7, to: 6, half: false }];
  continueTogether(source.referee, branch, 30, moves, '3p ffa after surrender');
  assert.equal(branch.alive[1], false);
  assert.equal(branch.snapshot().scores.find((score) => score.i === 1).dead, true);
});

test('a paused record with every seat alive branches at frame 0', () => {
  const paused = newRecord(standardMapA, { result: null });
  const seed = buildBranchSeed(paused, 0);
  const branch = createRefereeFromBranchSeed(seed);
  assert.deepEqual(branch.snapshot(), new Referee(standardMapA).snapshot());
  assert.equal(branch.turn, 1);
  assert.deepEqual(seed.liveSeats, [0, 1, 2, 3]);
  assert.deepEqual(seed.participantSlots, [{ slot: 0, seat: 0 }, { slot: 1, seat: 1 }, { slot: 2, seat: 2 }, { slot: 3, seat: 3 }]);
  assert.equal(seed.prefix.length, 0);
});

test('an aborted or turn-capped source branches from an early live frame', () => {
  const source = game(standardMapA, 4, standard4);
  source.record.result = { winner: null, winnerName: null, reason: 'aborted', censorReason: 'turn_cap', turn: 5 };
  const seed = buildBranchSeed(source.record, 2);
  assert.equal(seed.turn, 3);
  assert.deepEqual(createRefereeFromBranchSeed(seed).snapshot(), source.snapshots[2]);
});

test('city-state, leapfrog, defection and mixed terrain branches replay the real rules', () => {
  for (const mode of ['city-state', 'leapfrog', 'defection']) {
    const mapSpec = map({ width: 4, height: 2, generals: [0, 5, 7], mountains: [],
      cities: [{ index: 2, armies: mode === 'city-state' ? -1 : 3 }], mode,
      initialTiles: [{ index: 1, owner: 0, armies: 50 }] }, 3);
    const script = (step) => step === 0
      ? [{ from: 1, to: 2, half: true }, null, null]
      : [{ from: 1, to: 5, half: false }, null, null];
    const source = game(mapSpec, 2, script);
    assert.equal(source.snapshots[2].alive[1], false);
    const seed = buildBranchSeed(source.record, 2);
    const branch = createRefereeFromBranchSeed(seed);
    assert.deepEqual(branch.snapshot(), source.snapshots[2], `${mode} snapshot differs`);
    for (const seat of seatsOf(3)) assert.deepEqual(branch.observe(seat), source.observations[2][seat], `${mode} observation differs for seat ${seat}`);
    assert.equal(seed.mapSpec.mode, mode);
    assert.equal(seed.matchKind, 'ffa');

    if (mode === 'city-state') {
      assert.ok(branch.snapshot().cities.includes(2));
      assert.equal(branch.snapshot().terrain[2], 0);
    }
    if (mode === 'leapfrog') {
      assert.equal(branch.snapshot().generals[0], 5);
      assert.ok(branch.snapshot().cities.includes(0));
    }
    if (mode === 'defection') {
      assert.equal(branch.snapshot().generals[0], 0);
      assert.ok(branch.snapshot().armies[0] > 2);
    }
    continueTogether(source.referee, branch, 50, ffaAfterCapture, `${mode} branch`);
  }

  const terrain = map({ width: 8, height: 3, generals: [0, 7, 23], mountains: [11], cities: [{ index: 10, armies: 0 }],
    lookouts: [2], observatories: [5], swamps: [3], deserts: [4], mode: 'standard',
    initialTiles: [{ index: 3, owner: 0, armies: 9 }, { index: 4, owner: 0, armies: 9 }] }, 3);
  const terrainMoves = (step) => [
    { from: 0, to: 1, half: step % 2 === 0 },
    { from: 7, to: 6, half: false },
    { from: 23, to: 22, half: false },
  ];
  const source = game(terrain, 6, terrainMoves);
  assert.ok(source.snapshots[6].armies[3] < 9, 'swamp attrition is active');
  const seed = buildBranchSeed(source.record, 6);
  const branch = createRefereeFromBranchSeed(seed);
  assert.deepEqual(branch.snapshot(), source.snapshots[6]);
  for (const seat of seatsOf(3)) assert.deepEqual(branch.observe(seat), source.observations[6][seat]);
  assert.deepEqual(seed.mapSpec.swamps, [3]);
  assert.deepEqual(seed.mapSpec.lookouts, [2]);
  assert.equal(seed.mapSpec.mode, 'standard');
  assert.equal(seed.provenance.rulesEngineUsed, true);
  continueTogether(source.referee, branch, 50, terrainMoves, 'mixed terrain branch');
});

test('engine provenance distinguishes a matching engine, a legacy memory record and unrelated file hashes', () => {
  const source = game(standardMapA, 3, standard4);
  const version = sourceVersion();
  source.record.metadata = { seed: 41, source: { ...version } };
  const inspected = inspectReplaySource(source.record);
  assert.equal(inspected.verification, 'engine');
  assert.equal(inspected.engineSha256, engineSha256);
  assert.equal(inspected.sourceEngineSha256, engineSha256);
  assert.equal(inspected.rulesEngineMatched, true);

  const seed = buildBranchSeed(source.record, 2);
  const provenance = branchProvenance(seed);
  assert.equal(provenance.verification, 'engine');
  assert.equal(provenance.engineSha256, engineSha256);
  assert.equal(provenance.sourceEngineSha256, engineSha256);
  provenance.engineSha256 = 'changed';
  assert.equal(branchProvenance(seed).engineSha256, engineSha256, 'provenance is a copy');

  const unrelated = structuredClone(source.record);
  unrelated.metadata.source.files['server.mjs'] = '0'.repeat(64);
  unrelated.metadata.source.files['protocol.mjs'] = '1'.repeat(64);
  assert.equal(buildBranchSeed(unrelated, 2).provenance.verification, 'engine');

  const legacy = structuredClone(source.record);
  delete legacy.metadata;
  const legacySeed = buildBranchSeed(legacy, 2);
  assert.equal(legacySeed.provenance.verification, 'legacy-unverified');
  assert.equal(legacySeed.provenance.sourceEngineSha256, null);
  assert.deepEqual(createRefereeFromBranchSeed(legacySeed).snapshot(), source.snapshots[2]);
  const tampered = structuredClone(legacy);
  tampered.frames[1].stateHash = '0'.repeat(64);
  assertReplayError(() => buildBranchSeed(tampered, 2), 'state_mismatch');

  const wrongEngine = structuredClone(source.record);
  wrongEngine.metadata.source.engineSha256 = '0'.repeat(64);
  assertReplayError(() => buildBranchSeed(wrongEngine, 2), 'engine_mismatch');
  assertReplayError(() => inspectReplaySource(wrongEngine), 'engine_mismatch');

  const standardWrongRules = structuredClone(source.record);
  standardWrongRules.metadata.source.rulesEngineSha256 = '0'.repeat(64);
  const standardSeed = buildBranchSeed(standardWrongRules, 2);
  assert.equal(standardSeed.provenance.rulesEngineUsed, false);
  assert.equal(standardSeed.provenance.rulesEngineMatched, false);

  const partialSource = structuredClone(source.record);
  delete partialSource.metadata.source.engineSha256;
  assert.equal(inspectReplaySource(partialSource).verification, 'legacy-unverified');
  assert.equal(buildBranchSeed(partialSource, 2).provenance.verification, 'legacy-unverified');

  const rulesMap = map({ width: 4, height: 2, generals: [0, 5, 7], mountains: [],
    cities: [{ index: 2, armies: -1 }], mode: 'city-state', initialTiles: [{ index: 1, owner: 0, armies: 50 }] }, 3);
  const rulesGame = game(rulesMap, 1, () => [null, null, null]);
  rulesGame.record.metadata = { source: { engineSha256, rulesEngineSha256: '0'.repeat(64) } };
  assertReplayError(() => buildBranchSeed(rulesGame.record, 1), 'rules_engine_mismatch');
  assertReplayError(() => inspectReplaySource(rulesGame.record), 'rules_engine_mismatch');

  const cleanRules = game(rulesMap, 1, () => [null, null, null]);
  const cleanRulesSeed = buildBranchSeed(cleanRules.record, 1);
  assert.equal(cleanRulesSeed.provenance.rulesEngineUsed, true);
  const staleRulesSeed = structuredClone(cleanRulesSeed);
  staleRulesSeed.provenance.rulesEngineSha256 = '0'.repeat(64);
  assertReplayError(() => createRefereeFromBranchSeed(staleRulesSeed), 'rules_engine_mismatch');
});

test('a nested branch flattens its prefix and rebuilds after the parent record is gone', () => {
  const source = game(standardMapA, 6, standard4);
  const seedA = buildBranchSeed(source.record, 3);
  assert.equal(seedA.prefix.length, 3);
  const parentRecord = source.record;
  const branchReferee = createRefereeFromBranchSeed(seedA);
  const branchRecord = { id: randomUUID(), branchSeed: structuredClone(seedA), frames: [], truncated: false, result: null };
  assert.equal(branchRecord.mapSpec, undefined);
  for (let step = 0; step < 4; step++) branchRecord.frames.push(tick(branchReferee, standard4(step + 3)));
  const branchSnapshot = branchReferee.snapshot();

  const parentFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-branch-parent-')), `${parentRecord.id}.json`);
  fs.writeFileSync(parentFile, JSON.stringify(parentRecord));
  fs.rmSync(parentFile, { force: true });

  const seedB = buildBranchSeed(branchRecord, 4);
  assert.equal(seedB.prefix.length, 7);
  assert.equal(seedB.frameIndex, 4);
  assert.equal(seedB.sourceReplayId, branchRecord.id);
  assert.equal(seedB.turn, 8);
  assert.deepEqual(branchMetadata(seedB), {
    replayId: branchRecord.id, frameIndex: 4, turn: 8, matchKind: 'ffa',
    liveSeats: [0, 1, 2, 3], stateHash: stateHash(branchSnapshot),
  });
  assert.equal(seedB.branchSeed, undefined);
  assert.equal(seedB.parentSeed, undefined);
  assert.deepEqual(seedB.mapSpec, seedA.mapSpec);
  for (const frame of seedB.prefix) assert.deepEqual(Object.keys(frame).sort(), ['moves', 'stateHash', 'surrenders', 'turnAfter']);

  const roundTripped = JSON.parse(JSON.stringify(seedB));
  const rebuilt = createRefereeFromBranchSeed(roundTripped);
  assert.deepEqual(rebuilt.snapshot(), branchSnapshot);

  const initial = initialRefereeForReplay(branchRecord);
  assert.equal(initial.turn, 4);
  const replayed = replayRecordFrames(branchRecord);
  assert.equal(replayed.frames.length, 5);
  assert.equal(replayed.frames[0].turn, 4);
  assert.equal(replayed.frames.at(-1).turn, 8);
  assert.equal(replayed.frames.at(-1).stateHash, stateHash(branchSnapshot));

  const conflictingMap = map({ width: 4, height: 2, generals: [0, 5, 7], cities: [], mountains: [], mode: 'standard' }, 3);
  const conflicting = structuredClone(branchRecord);
  conflicting.mapSpec = conflictingMap;
  assertReplayError(() => buildBranchSeed(conflicting, 4), 'invalid_record');
  assertReplayError(() => initialRefereeForReplay(conflicting), 'invalid_record');
  assertReplayError(() => replayRecordFrames(conflicting), 'invalid_record');
  assertReplayError(() => inspectReplaySource(conflicting), 'invalid_record');

  const sameMap = structuredClone(branchRecord);
  sameMap.mapSpec = seedA.mapSpec;
  assert.equal(buildBranchSeed(sameMap, 4).turn, 8, 'a branch record may repeat the seed map');

  const wrongTurn = structuredClone(branchRecord);
  wrongTurn.frames[1].turnAfter += 1;
  assertReplayError(() => buildBranchSeed(wrongTurn, 4), 'turn_mismatch');
});

test('indices, truncation, terminal states and tampered frames are rejected with explicit codes', () => {
  const source = game(standardMapA, 4, standard4);
  assertReplayError(() => buildBranchSeed(source.record, -1), 'invalid_frame_index');
  assertReplayError(() => buildBranchSeed(source.record, source.record.frames.length + 1), 'invalid_frame_index');
  assertReplayError(() => buildBranchSeed(source.record, 1.5), 'invalid_frame_index');
  assertReplayError(() => buildBranchSeed(source.record, '2'), 'invalid_frame_index');
  assertReplayError(() => buildBranchSeed({ ...source.record, truncated: true }, 1), 'truncated_record');
  assertReplayError(() => buildBranchSeed({ ...source.record, frames: null }, 0), 'invalid_record');

  const terminalMap = map({ width: 3, height: 2, generals: [0, 5], cities: [], mountains: [],
    mode: 'standard', initialTiles: [{ index: 2, owner: 0, armies: 50 }] }, 2);
  const terminal = game(terminalMap, 1, () => [{ from: 2, to: 5, half: false }, null]);
  assert.equal(terminal.referee.winner, 0);
  assertReplayError(() => buildBranchSeed(terminal.record, 1), 'terminal_state');
  const liveStart = buildBranchSeed(terminal.record, 0);
  assert.equal(liveStart.turn, 1);
  assert.equal(createRefereeFromBranchSeed(liveStart).turn, 1);
  const aborted = structuredClone(terminal.record);
  aborted.result = { winner: null, reason: 'aborted', censorReason: 'turn_cap', turn: 2 };
  assertReplayError(() => buildBranchSeed(aborted, 1), 'terminal_state');
  assert.equal(buildBranchSeed(aborted, 0).turn, 1, 'an early live frame of an aborted game is branchable');

  const censorMap = map({ width: 4, height: 2, generals: [0, 5], cities: [], mountains: [], mode: 'standard' }, 2);
  const censored = game(censorMap, 1, () => [null, null], () => [0, 1]);
  assert.equal(censored.referee.censorReason, 'no_active_players');
  assertReplayError(() => buildBranchSeed(censored.record, 1), 'terminal_state');

  const tamperState = structuredClone(source.record);
  tamperState.frames[2].stateHash = '0'.repeat(64);
  assertReplayError(() => buildBranchSeed(tamperState, 3), 'state_mismatch');

  const tamperTurn = structuredClone(source.record);
  tamperTurn.frames[2].turnAfter += 1;
  assertReplayError(() => buildBranchSeed(tamperTurn, 3), 'turn_mismatch');

  const tamperHash = structuredClone(source.record);
  delete tamperHash.frames[2].stateHash;
  assertReplayError(() => buildBranchSeed(tamperHash, 3), 'invalid_frame');

  const missingMove = structuredClone(source.record);
  missingMove.frames[2].moves.pop();
  assertReplayError(() => buildBranchSeed(missingMove, 3), 'invalid_frame');

  const outsideMove = structuredClone(source.record);
  outsideMove.frames[2].moves[0] = { from: -1, to: 1, half: false };
  assertReplayError(() => buildBranchSeed(outsideMove, 3), 'invalid_frame');

  const outsideSurrender = structuredClone(source.record);
  outsideSurrender.frames[2].surrenders = [4];
  assertReplayError(() => buildBranchSeed(outsideSurrender, 3), 'invalid_frame');

  const badHalf = structuredClone(source.record);
  badHalf.frames[2].moves[0] = { from: 0, to: 1, half: 'no' };
  assertReplayError(() => buildBranchSeed(badHalf, 3), 'invalid_frame');

  const seed = buildBranchSeed(source.record, 2);
  const tamperedHash = structuredClone(seed);
  tamperedHash.sourceStateHash = '0'.repeat(64);
  assertReplayError(() => createRefereeFromBranchSeed(tamperedHash), 'state_mismatch');
  const tamperedTurn = structuredClone(seed);
  tamperedTurn.turn = 99;
  assertReplayError(() => createRefereeFromBranchSeed(tamperedTurn), 'turn_mismatch');
  const tamperedSeats = structuredClone(seed);
  tamperedSeats.liveSeats = [];
  assertReplayError(() => createRefereeFromBranchSeed(tamperedSeats), 'invalid_seed');
  const tamperedSeatRows = structuredClone(seed);
  tamperedSeatRows.seats[0].alive = false;
  assertReplayError(() => createRefereeFromBranchSeed(tamperedSeatRows), 'invalid_seed');
  const tamperedKind = structuredClone(seed);
  tamperedKind.matchKind = 'duel';
  assertReplayError(() => createRefereeFromBranchSeed(tamperedKind), 'invalid_seed');
  const tamperedPrefix = structuredClone(seed);
  tamperedPrefix.prefix[0].stateHash = '0'.repeat(64);
  assertReplayError(() => createRefereeFromBranchSeed(tamperedPrefix), 'state_mismatch');
  const tamperedEngine = structuredClone(seed);
  tamperedEngine.provenance.engineSha256 = '0'.repeat(64);
  assertReplayError(() => createRefereeFromBranchSeed(tamperedEngine), 'engine_mismatch');
  const tamperedVersion = structuredClone(seed);
  tamperedVersion.version = 2;
  assertReplayError(() => createRefereeFromBranchSeed(tamperedVersion), 'invalid_seed');

  const bigParent = structuredClone(seed);
  bigParent.prefix = Array.from({ length: BRANCH_PREFIX_TICK_LIMIT }, () => ({ moves: [null, null, null, null], surrenders: [], turnAfter: 1, stateHash: '0'.repeat(64) }));
  assertReplayError(() => createRefereeFromBranchSeed({ ...bigParent, prefix: [...bigParent.prefix, bigParent.prefix[0]] }), 'prefix_limit_exceeded');
  assertReplayError(() => buildBranchSeed({ id: randomUUID(), mapSpec: standardMapA, branchSeed: bigParent, frames: [source.record.frames[0]] }, 1), 'prefix_limit_exceeded');
});

test('branch building copies the record, never mutates it and excludes identities from the seed', () => {
  const source = game(standardMapA, 4, standard4);
  source.record.metadata = { seed: 9, source: { ...sourceVersion() } };
  const deepFreeze = (value) => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };
  deepFreeze(source.record);
  const before = JSON.stringify(source.record);
  const seed = buildBranchSeed(source.record, 3);
  assert.equal(JSON.stringify(source.record), before);
  assert.notEqual(seed.mapSpec, source.record.mapSpec);
  assert.equal(seed.mapSpec.width, source.record.mapSpec.width);
  seed.mapSpec.mountains.push(1);
  seed.prefix[0].moves[0].to = 999;
  assert.equal(source.record.mapSpec.mountains.includes(1), false);
  assert.notEqual(source.record.frames[0].moves[0].to, 999);

  const serialized = JSON.stringify(seed);
  for (const secret of ['private-a', 'private-b', 'Alice', 'Bob', 'Cara', 'participants', 'fingerprint', 'username', 'attackIndices', 'outcomes']) {
    assert.equal(serialized.includes(secret), false, `seed leaked ${secret}`);
    assert.equal(JSON.stringify(branchMetadata(seed)).includes(secret), false, `metadata leaked ${secret}`);
  }
  assert.equal(HASH.test(seed.sourceStateHash), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-branch-source-'));
  const file = path.join(dir, 'source.json');
  fs.writeFileSync(file, JSON.stringify(source.record));
  const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  buildBranchSeed(JSON.parse(fs.readFileSync(file, 'utf8')), 2);
  assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), digest);
  assert.equal(fs.readdirSync(dir).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
