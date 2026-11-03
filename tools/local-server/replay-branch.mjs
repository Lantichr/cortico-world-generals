/**
 * Replay branch reconstruction for the local Generals server; integration owner is `server.mjs`.
 * A branch starts a new game from one live state of a finished record, not a second view.
 *
 * `frameIndex` is 0-based: 0 is the initial state and N is the state after N recorded
 * settlements. `buildBranchSeed(record, frameIndex)` returns a self-contained seed by replaying
 * the original `mapSpec` and a bounded settlement prefix through the same frozen `Referee`;
 * `createRefereeFromBranchSeed(seed)` restores it without the parent record or file.
 * `initialRefereeForReplay(record)` returns the branch state before `record.frames`, otherwise
 * the record's initial state; callers apply the recorded frames themselves.
 *
 * Nested branches flatten the parent prefix, cap accumulated settlements at
 * `BRANCH_PREFIX_TICK_LIMIT`, and keep original seat indices, dead seats and matchKind. Seeds
 * contain no private ids, fingerprints, usernames or participant lists. The host creates a
 * branch room only for an original participant after the source game ends, binds new players
 * only to live `participantSlots`, and never sends the seed, map, moves or participants to a
 * client. This module does no HTTP decision, file I/O, service startup or UI.
 */

import { isDeepStrictEqual } from 'node:util';
import { Referee, normalizeMapSpec } from './referee-adapter.mjs';
import { engineSha256 } from './referee/referee.mjs';
import { rulesEngineSha256, terrainKinds } from './rules-engine.mjs';
import { stateHash } from './replay-store.mjs';

export const BRANCH_PREFIX_TICK_LIMIT = 20_000;

const STATE_HASH = /^[0-9a-f]{64}$/;
const SEED_VERSION = 1;

export class ReplayBranchError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ReplayBranchError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function fail(code, message, details) {
  throw new ReplayBranchError(code, message, details);
}

function usesRulesEngine(mapSpec) {
  return mapSpec.mode !== 'standard' || terrainKinds.some((key) => (mapSpec[key] ?? []).length > 0);
}

/** Seat count decides the game type; a branch never downgrades a three-seat FFA to a duel. */
const matchKindForSeats = (players) => (players === 2 ? 'duel' : 'ffa');

function normalizeSpec(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, 'mapSpec must be an object');
  const players = Array.isArray(value.generals) ? value.generals.length : null;
  if (!Number.isSafeInteger(players) || players < 2 || players > 32) {
    fail(code, 'mapSpec must contain 2-32 generals (the engine packs visibility into 32 bits)');
  }
  try {
    return normalizeMapSpec(value, players);
  } catch (error) {
    fail(code, `mapSpec is invalid: ${error.message}`);
  }
}

function createReferee(mapSpec, code) {
  try {
    return new Referee(mapSpec);
  } catch (error) {
    fail(code, `the referee rejected mapSpec: ${error.message}`);
  }
}

function assertRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('invalid_record', 'record must be an object');
  if (typeof record.id !== 'string' || !record.id) fail('invalid_record', 'record.id must be a non-empty string');
  if (!Array.isArray(record.frames)) fail('invalid_record', 'record.frames must be an array');
  if (record.truncated === true) fail('truncated_record', 'a truncated record cannot be branched');
}

/**
 * A branch record may omit `mapSpec` (the seed owns it). When present, it must describe the
 * same map as `branchSeed.mapSpec`; a conflicting record map is rejected instead of silently
 * using the seed's map.
 */
function resolveMapSpec(record) {
  if (record.branchSeed === undefined) return normalizeSpec(record.mapSpec, 'invalid_record');
  const mapSpec = normalizeSpec(record.branchSeed.mapSpec, 'invalid_seed');
  if (record.mapSpec !== undefined) {
    const declared = normalizeSpec(record.mapSpec, 'invalid_record');
    if (!isDeepStrictEqual(declared, mapSpec)) {
      fail('invalid_record', 'record.mapSpec conflicts with record.branchSeed.mapSpec; omit it or copy the seed map');
    }
  }
  return mapSpec;
}

function readProvenance(record, mapSpec) {
  const rulesEngineUsed = usesRulesEngine(mapSpec);
  const source = record.metadata?.source;
  let verification = 'legacy-unverified';
  let sourceEngineSha256 = null;
  let sourceRulesEngineSha256 = null;
  if (source !== undefined) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) fail('invalid_record', 'record.metadata.source must be an object');
    if (source.engineSha256 !== undefined) {
      if (typeof source.engineSha256 !== 'string') fail('invalid_record', 'metadata.source.engineSha256 must be a string');
      sourceEngineSha256 = source.engineSha256;
      if (sourceEngineSha256 !== engineSha256) {
        fail('engine_mismatch', 'record was recorded with a different standard engine', { recorded: sourceEngineSha256, actual: engineSha256 });
      }
      verification = 'engine';
    }
    if (source.rulesEngineSha256 !== undefined) {
      if (typeof source.rulesEngineSha256 !== 'string') fail('invalid_record', 'metadata.source.rulesEngineSha256 must be a string');
      sourceRulesEngineSha256 = source.rulesEngineSha256;
      if (rulesEngineUsed && sourceRulesEngineSha256 !== rulesEngineSha256) {
        fail('rules_engine_mismatch', 'record was recorded with a different special-rule engine', { recorded: sourceRulesEngineSha256, actual: rulesEngineSha256 });
      }
    }
  }
  return {
    engineSha256,
    rulesEngineSha256,
    sourceEngineSha256,
    sourceRulesEngineSha256,
    verification,
    rulesEngineUsed,
    rulesEngineMatched: sourceRulesEngineSha256 === null ? null : sourceRulesEngineSha256 === rulesEngineSha256,
  };
}

/**
 * Structural checks for a seed. Returns the normalized map used to rebuild the Referee; the
 * seed itself keeps the original mapSpec copy.
 */
function parseSeed(seed) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) fail('invalid_seed', 'branch seed must be an object');
  if (seed.version !== SEED_VERSION) fail('invalid_seed', 'unsupported branch seed version');
  if (typeof seed.sourceReplayId !== 'string' || !seed.sourceReplayId) fail('invalid_seed', 'seed.sourceReplayId must be a non-empty string');
  if (!Number.isSafeInteger(seed.frameIndex) || seed.frameIndex < 0) fail('invalid_seed', 'seed.frameIndex must be a non-negative integer');
  const mapSpec = normalizeSpec(seed.mapSpec, 'invalid_seed');
  const playerCount = mapSpec.generals.length;
  if (seed.playerCount !== playerCount) fail('invalid_seed', 'seed.playerCount does not match the map seats');
  if (seed.matchKind !== matchKindForSeats(playerCount)) fail('invalid_seed', 'seed.matchKind does not match the seat count');
  if (!Number.isSafeInteger(seed.turn) || seed.turn < 1) fail('invalid_seed', 'seed.turn must be a positive integer');
  if (typeof seed.sourceStateHash !== 'string' || !STATE_HASH.test(seed.sourceStateHash)) fail('invalid_seed', 'seed.sourceStateHash must be a sha256 hex digest');
  if (!Array.isArray(seed.prefix)) fail('invalid_seed', 'seed.prefix must be an array');
  if (seed.prefix.length > BRANCH_PREFIX_TICK_LIMIT) {
    fail('prefix_limit_exceeded', `branch prefix exceeds ${BRANCH_PREFIX_TICK_LIMIT} settlements`, { length: seed.prefix.length });
  }
  if (seed.prefix.length < seed.frameIndex) fail('invalid_seed', 'seed.prefix is shorter than seed.frameIndex');
  if (!Array.isArray(seed.liveSeats) || seed.liveSeats.some((seat) => !Number.isSafeInteger(seat) || seat < 0 || seat >= playerCount)) {
    fail('invalid_seed', 'seed.liveSeats must contain original seat indices');
  }
  if (!Array.isArray(seed.seats) || seed.seats.length !== playerCount
    || seed.seats.some((row, index) => !row || row.index !== index || typeof row.alive !== 'boolean')) {
    fail('invalid_seed', 'seed.seats must describe every original seat');
  }
  if (!Array.isArray(seed.participantSlots)
    || seed.participantSlots.some((row) => !row || !Number.isSafeInteger(row.slot) || !Number.isSafeInteger(row.seat))) {
    fail('invalid_seed', 'seed.participantSlots must contain slot and seat indices');
  }
  return { mapSpec, playerCount };
}

function checkSeedProvenance(seed, mapSpec) {
  const provenance = seed.provenance;
  if (provenance === undefined) return;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) fail('invalid_seed', 'seed.provenance must be an object');
  if (provenance.engineSha256 !== undefined) {
    if (typeof provenance.engineSha256 !== 'string') fail('invalid_seed', 'seed.provenance.engineSha256 must be a string');
    if (provenance.engineSha256 !== engineSha256) {
      fail('engine_mismatch', 'branch seed was built with a different standard engine', { recorded: provenance.engineSha256, actual: engineSha256 });
    }
  }
  if (usesRulesEngine(mapSpec) && provenance.rulesEngineSha256 !== undefined) {
    if (typeof provenance.rulesEngineSha256 !== 'string') fail('invalid_seed', 'seed.provenance.rulesEngineSha256 must be a string');
    if (provenance.rulesEngineSha256 !== rulesEngineSha256) {
      fail('rules_engine_mismatch', 'branch seed was built with a different special-rule engine', { recorded: provenance.rulesEngineSha256, actual: rulesEngineSha256 });
    }
  }
}

function assertFrame(frame, playerCount, size, index) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) fail('invalid_frame', `frame ${index} is not an object`, { frameIndex: index });
  if (!Number.isSafeInteger(frame.turnAfter) || frame.turnAfter < 1) fail('invalid_frame', `frame ${index} has no valid turnAfter`, { frameIndex: index });
  if (typeof frame.stateHash !== 'string' || !STATE_HASH.test(frame.stateHash)) fail('invalid_frame', `frame ${index} has no valid stateHash`, { frameIndex: index });
  if (!Array.isArray(frame.moves) || frame.moves.length !== playerCount) {
    fail('invalid_frame', `frame ${index} must contain one action per original seat`, { frameIndex: index });
  }
  for (let seat = 0; seat < playerCount; seat++) {
    const move = frame.moves[seat];
    if (move === null) continue;
    if (!move || typeof move !== 'object') fail('invalid_frame', `frame ${index} seat ${seat} action must be null or an object`, { frameIndex: index, seat });
    if (!Number.isSafeInteger(move.from) || !Number.isSafeInteger(move.to)
      || move.from < 0 || move.to < 0 || move.from >= size || move.to >= size) {
      fail('invalid_frame', `frame ${index} seat ${seat} action is outside the map`, { frameIndex: index, seat });
    }
    if (typeof move.half !== 'boolean') fail('invalid_frame', `frame ${index} seat ${seat} half must be a boolean`, { frameIndex: index, seat });
  }
  if (!Array.isArray(frame.surrenders)) fail('invalid_frame', `frame ${index} surrenders must be an array`, { frameIndex: index });
  for (const seat of frame.surrenders) {
    if (!Number.isSafeInteger(seat) || seat < 0 || seat >= playerCount) {
      fail('invalid_frame', `frame ${index} has an invalid surrender seat`, { frameIndex: index, seat });
    }
  }
}

function applyFrame(referee, frame, index) {
  if (referee.winner !== null || referee.censorReason) {
    fail('terminal_state', `frame ${index} follows a terminal state`, { frameIndex: index, winner: referee.winner, censorReason: referee.censorReason });
  }
  assertFrame(frame, referee.playerCount, referee.width * referee.height, index);
  let outcomes;
  try {
    outcomes = referee.step(frame.moves, frame.surrenders);
  } catch (error) {
    fail('invalid_frame', `frame ${index} was rejected by the referee: ${error.message}`, { frameIndex: index });
  }
  if (referee.turn !== frame.turnAfter) {
    fail('turn_mismatch', `frame ${index} recorded turn ${frame.turnAfter} but replay reached ${referee.turn}`, { frameIndex: index, recorded: frame.turnAfter, actual: referee.turn });
  }
  const actual = stateHash(referee.snapshot());
  if (actual !== frame.stateHash) {
    fail('state_mismatch', `frame ${index} state hash does not match the replay`, { frameIndex: index, recorded: frame.stateHash, actual });
  }
  return { turn: referee.turn, stateHash: actual, outcomes };
}

function cloneFrame(frame) {
  return {
    moves: frame.moves.map((move) => (move ? { from: move.from, to: move.to, half: move.half } : null)),
    surrenders: [...frame.surrenders],
    turnAfter: frame.turnAfter,
    stateHash: frame.stateHash,
  };
}

const liveSeatsOf = (referee) => referee.alive.flatMap((alive, index) => (alive ? [index] : []));
const seatRowsOf = (referee) => referee.alive.map((alive, index) => ({ index, alive }));
const slotRowsOf = (referee) => liveSeatsOf(referee).map((seat, slot) => ({ slot, seat }));

/** Engine provenance for a record, with the same engine checks used by branch building. */
export function inspectReplaySource(record) {
  assertRecord(record);
  return readProvenance(record, resolveMapSpec(record));
}

/**
 * Rebuild the state at `frameIndex` and return a seed that carries the flattened prefix.
 * Throws `ReplayBranchError` with a `code` for an invalid index, a truncated or terminal
 * record, a malformed frame, a turn/hash mismatch or an engine mismatch.
 */
export function buildBranchSeed(record, frameIndex) {
  assertRecord(record);
  const parentSeed = record.branchSeed === undefined ? null : record.branchSeed;
  if (parentSeed !== null) parseSeed(parentSeed);
  const sourceMapSpec = structuredClone(parentSeed ? parentSeed.mapSpec : record.mapSpec);
  const mapSpec = resolveMapSpec(record);
  const playerCount = mapSpec.generals.length;
  const parentPrefix = parentSeed ? parentSeed.prefix : [];
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex > record.frames.length) {
    fail('invalid_frame_index', `frameIndex must be an integer from 0 to ${record.frames.length}`, { frameIndex });
  }
  if (parentPrefix.length + frameIndex > BRANCH_PREFIX_TICK_LIMIT) {
    fail('prefix_limit_exceeded', `branch prefix would exceed ${BRANCH_PREFIX_TICK_LIMIT} settlements`, { length: parentPrefix.length + frameIndex });
  }
  const provenance = readProvenance(record, mapSpec);
  const referee = parentSeed ? createRefereeFromBranchSeed(parentSeed) : createReferee(mapSpec, 'invalid_record');
  const added = [];
  for (let index = 0; index < frameIndex; index++) {
    applyFrame(referee, record.frames[index], parentPrefix.length + index);
    added.push(cloneFrame(record.frames[index]));
  }
  if (referee.winner !== null) {
    fail('terminal_state', 'the selected frame already has a winner and cannot start a branch', { frameIndex, winner: referee.winner });
  }
  if (referee.censorReason) {
    fail('terminal_state', 'the selected frame is censored and cannot start a branch', { frameIndex, censorReason: referee.censorReason });
  }
  return {
    version: SEED_VERSION,
    sourceReplayId: record.id,
    frameIndex,
    turn: referee.turn,
    matchKind: matchKindForSeats(playerCount),
    playerCount,
    mapSpec: sourceMapSpec,
    sourceStateHash: stateHash(referee.snapshot()),
    liveSeats: liveSeatsOf(referee),
    seats: seatRowsOf(referee),
    participantSlots: slotRowsOf(referee),
    prefix: [...parentPrefix.map(cloneFrame), ...added],
    provenance,
  };
}

/** Rebuild a Referee from a seed alone; no parent record or replay file is consulted. */
export function createRefereeFromBranchSeed(seed) {
  const { mapSpec } = parseSeed(seed);
  checkSeedProvenance(seed, mapSpec);
  const referee = createReferee(mapSpec, 'invalid_seed');
  for (let index = 0; index < seed.prefix.length; index++) applyFrame(referee, seed.prefix[index], index);
  if (referee.winner !== null || referee.censorReason) {
    fail('terminal_state', 'branch seed resolves to a terminal state', { winner: referee.winner, censorReason: referee.censorReason });
  }
  const sourceStateHash = stateHash(referee.snapshot());
  if (sourceStateHash !== seed.sourceStateHash) {
    fail('state_mismatch', 'seed.sourceStateHash does not match the replayed prefix', { recorded: seed.sourceStateHash, actual: sourceStateHash });
  }
  if (referee.turn !== seed.turn) {
    fail('turn_mismatch', `seed.turn ${seed.turn} does not match the replayed turn ${referee.turn}`, { recorded: seed.turn, actual: referee.turn });
  }
  if (JSON.stringify(liveSeatsOf(referee)) !== JSON.stringify(seed.liveSeats)) {
    fail('invalid_seed', 'seed.liveSeats does not match the replayed state', { liveSeats: seed.liveSeats });
  }
  if (JSON.stringify(seatRowsOf(referee)) !== JSON.stringify(seed.seats)) {
    fail('invalid_seed', 'seed.seats does not match the replayed state');
  }
  if (JSON.stringify(slotRowsOf(referee)) !== JSON.stringify(seed.participantSlots)) {
    fail('invalid_seed', 'seed.participantSlots does not match the replayed state');
  }
  return referee;
}

/** Rebuild the Referee at one recorded frame (0 is the initial state). */
export function refereeAtFrame(record, frameIndex) {
  return createRefereeFromBranchSeed(buildBranchSeed(record, frameIndex));
}

/**
 * State before `record.frames`. A branch record starts after its seed prefix; a source record
 * starts at its initial map. The caller applies `record.frames` in order.
 */
export function initialRefereeForReplay(record) {
  assertRecord(record);
  const mapSpec = resolveMapSpec(record);
  readProvenance(record, mapSpec);
  if (record.branchSeed !== undefined) return createRefereeFromBranchSeed(record.branchSeed);
  return createReferee(mapSpec, 'invalid_record');
}

/** Apply every recorded frame with turn and state-hash verification. */
export function replayRecordFrames(record) {
  assertRecord(record);
  const mapSpec = resolveMapSpec(record);
  const provenance = readProvenance(record, mapSpec);
  const referee = record.branchSeed !== undefined ? createRefereeFromBranchSeed(record.branchSeed) : createReferee(mapSpec, 'invalid_record');
  const frames = [{ index: 0, turn: referee.turn, stateHash: stateHash(referee.snapshot()) }];
  for (let index = 0; index < record.frames.length; index++) {
    const applied = applyFrame(referee, record.frames[index], index);
    frames.push({ index: index + 1, turn: applied.turn, stateHash: applied.stateHash });
  }
  return { referee, frames, provenance };
}

/** Public metadata: no seed, map, moves, identities or participant list. */
export function branchMetadata(seed) {
  parseSeed(seed);
  return {
    replayId: seed.sourceReplayId,
    frameIndex: seed.frameIndex,
    turn: seed.turn,
    matchKind: seed.matchKind,
    liveSeats: [...seed.liveSeats],
    stateHash: seed.sourceStateHash,
  };
}

/** Original seat rows plus the live seats a host may bind new participants to. */
export function branchSeats(seed) {
  parseSeed(seed);
  return {
    playerCount: seed.playerCount,
    liveSeats: [...seed.liveSeats],
    seats: seed.seats.map((row) => ({ index: row.index, alive: row.alive })),
    participantSlots: seed.participantSlots.map((row) => ({ slot: row.slot, seat: row.seat })),
  };
}

/** Engine provenance carried by the seed (recorded and running hashes). */
export function branchProvenance(seed) {
  parseSeed(seed);
  return seed.provenance ? structuredClone(seed.provenance) : null;
}
