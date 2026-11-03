/** Runs one bounded scenario through the real Referee, the selected policy and fixed opponent scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { Referee, matchKindForPlayers } from '../referee-adapter.mjs';
import { createPolicy } from '../practice/profiles.mjs';
import { sourceVersion } from '../replay-store.mjs';
import { engineSha256 } from '../referee/referee.mjs';
import { loadScenario, normalizeScenario, scenarioHash, scriptHash } from './definitions.mjs';
import { evaluateConditions } from './predicates.mjs';
import { acceptanceSource, policySource } from './source.mjs';
import { hashValue } from './canonical.mjs';

const sample = (value) => Math.round(value * 1000) / 1000;
const owned = (terrain, seat) => terrain.reduce((count, owner) => count + (owner === seat ? 1 : 0), 0);

function progressSince(initial, current, seat) {
  const capturedCities = initial.cities.filter((index) => initial.terrain[index] !== seat && current.terrain[index] === seat).length;
  const eliminated = current.generals.reduce((count, general, other) => count + (other !== seat && general < 0 ? 1 : 0), 0);
  const ownedTilesDelta = owned(current.terrain, seat) - owned(initial.terrain, seat);
  return { capturedCities, eliminated, ownedTilesDelta, score: capturedCities + eliminated + Math.max(0, ownedTilesDelta) };
}

function acceptanceState(ref, context) {
  const state = ref.snapshot();
  return { ...state, ...context, progress: progressSince(context.initial, state, context.seat) };
}

function observationFacts(observation, seat, attackIndex) {
  const enemy = [];
  for (let index = 0; index < observation.terrain.length; index++) {
    const owner = observation.terrain[index];
    if (owner >= 0 && owner !== seat) enemy.push({ index, owner, armies: observation.armies[index] });
  }
  const general = observation.generals[seat];
  return {
    turn: observation.turn, attackIndex,
    ownTiles: observation.terrain.reduce((count, owner) => count + (owner === seat ? 1 : 0), 0),
    ownGeneral: general >= 0 ? { index: general, armies: observation.armies[general] } : null,
    visibleEnemies: enemy,
    visibleCities: observation.cities.map((index) => ({ index, owner: observation.terrain[index], armies: observation.armies[index] })),
    visibleEnemyGenerals: observation.generals.flatMap((tile, player) => player !== seat && tile >= 0 ? [tile] : []),
    unknownTiles: observation.terrain.reduce((count, terrain) => count + (terrain === -3 ? 1 : 0), 0),
    unknownObjects: observation.terrain.reduce((count, terrain) => count + (terrain === -4 ? 1 : 0), 0),
  };
}

function preconditionMet(requirement, ref) {
  switch (requirement.kind) {
    case 'seat-alive': return !!ref.alive[requirement.seat];
    case 'tile-owner': return ref.engine.map.tileAt(requirement.index) === requirement.owner;
    case 'tile-owner-not': return ref.engine.map.tileAt(requirement.index) !== requirement.owner;
    case 'tile-armies-at-least': return ref.engine.map.armyAt(requirement.index) >= requirement.min;
    case 'tile-armies-below': return ref.engine.map.armyAt(requirement.index) < requirement.max;
  }
  return false;
}

function watchIndices(scenario) {
  const watch = new Set(scenario.watch ?? []);
  for (const condition of scenario.success) if (condition.index !== undefined) watch.add(condition.index);
  for (const general of scenario.map.generals) watch.add(general);
  for (const city of scenario.map.cities) watch.add(city.index);
  for (const tile of scenario.map.initialTiles ?? []) watch.add(tile.index);
  for (const opponent of scenario.opponents) for (const action of opponent.actions) {
    if (action.move) { watch.add(action.move.from); watch.add(action.move.to); }
  }
  return [...watch].sort((left, right) => left - right);
}

function frozenScenario(scenario) {
  return {
    scenario: { id: scenario.id, title: scenario.title, hash: scenarioHash(scenario), deadlineTurn: scenario.deadlineTurn,
      players: scenario.map.generals.length, matchKind: matchKindForPlayers(scenario.map.generals.length),
      width: scenario.map.width, height: scenario.map.height },
    scriptHash: scriptHash(scenario),
    definition: scenario,
  };
}

/** One run returns a JSON result; the JSONL log keeps every decision, script action and settled state. */
export async function runScenario(scenarioInput, options = {}) {
  const scenario = typeof scenarioInput === 'string' ? loadScenario(scenarioInput) : normalizeScenario(scenarioInput);
  const profile = options.profile ?? 'easy';
  const seat = options.seat ?? scenario.testedSeat;
  if (seat !== scenario.testedSeat) throw new Error('seat must match the scenario testedSeat');
  const outDir = options.outDir ? path.resolve(options.outDir) : null;
  const runId = `${scenario.id}.${profile.replace(/[^A-Za-z0-9_.-]/g, '_')}${seat === scenario.testedSeat ? '' : `.seat${seat}`}`;
  const result = {
    runId, profile: { requested: profile, resolved: null, implementation: null, options: null, source: null },
    scenario: frozenScenario(scenario).scenario, scriptHash: scriptHash(scenario), seat, status: null, reason: null,
    error: null, startedAt: new Date().toISOString(), finishedAt: null, turns: 0, firstAchieved: {}, final: null,
    counters: { decisions: 0, policyMoves: 0, pass: 0, illegal: 0, executed: 0, contested: 0, scriptActions: 0,
      scriptSubmitted: 0, scriptSkipped: 0, reversals: 0, wastedReversals: 0, wallMs: 0, computeMs: 0 },
    frozen: { scenarioHash: scenarioHash(scenario), scriptHash: scriptHash(scenario), engineSha256, source: sourceVersion(),
      acceptance: acceptanceSource(), policy: null },
  };
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const logPath = outDir ? path.join(outDir, `${runId}.jsonl`) : null;
  const resultPath = outDir ? path.join(outDir, `${runId}.result.json`) : null;
  let writeResult = true;
  if (outDir && (fs.existsSync(logPath) || fs.existsSync(resultPath))) {
    result.status = 'invalid'; result.reason = 'output_exists';
    result.error = `run output already exists: ${runId}; choose a new run directory`;
    result.finishedAt = new Date().toISOString();
    return result;
  }
  let logFd = null;
  const log = (entry) => { if (logFd !== null) fs.writeSync(logFd, JSON.stringify(entry) + '\n'); };
  let policy = null;
  try {
    if (outDir) {
      try { logFd = fs.openSync(logPath, 'wx'); }
      catch (error) {
        result.status = 'invalid'; result.reason = 'output_exists'; result.error = String(error.message ?? error);
        writeResult = false;
        return result;
      }
    }
    const init = { gameId: scenario.id, playerCount: scenario.map.generals.length, playerIndex: seat,
      width: scenario.map.width, height: scenario.map.height, mode: 'standard', modifiers: [],
      matchKind: matchKindForPlayers(scenario.map.generals.length),
      lookouts: [], observatories: [], swamps: [], deserts: [], teams: scenario.map.generals.map((_, index) => index),
      seed: scenario.map.seed ?? 0 };
    try {
      if (options.policy) {
        policy = options.policy;
        result.profile = { requested: profile, resolved: 'injected', implementation: 'injected-test-policy', options: null, source: null };
      } else {
        policy = await createPolicy(profile, init, options.policyOptions ?? {});
        result.profile = { requested: profile, resolved: policy.metadata.profile, implementation: policy.metadata.implementation,
          options: policy.metadata.options ?? null, source: policy.metadata.source ?? null };
      }
    } catch (error) {
      result.status = 'invalid'; result.reason = 'setup_error'; result.error = String(error.message ?? error);
      return result;
    }
    const sourceProfile = options.policy ? 'injected' : result.profile.resolved;
    result.frozen.policy = { requested: profile, profile: result.profile.resolved, implementation: result.profile.implementation,
      options: result.profile.options, ...policySource(sourceProfile, options.policy ? {} : policy.metadata) };
    let ref;
    try { ref = new Referee(scenario.map); }
    catch (error) { result.status = 'invalid'; result.reason = 'setup_error'; result.error = String(error.stack ?? error); return result; }
    log({ kind: 'header', scenario: frozenScenario(scenario), seat, profile: result.profile, init,
      referee: { engineSha256, source: sourceVersion() }, acceptance: result.frozen.acceptance, policySource: result.frozen.policy,
      scriptRules: { deadSeat: 'skip', unmetRequirement: 'skipReason' } });
    const initial = ref.snapshot();
    const watch = watchIndices(scenario);
    const actionByTurn = new Map();
    for (const opponent of scenario.opponents) for (const action of opponent.actions)
      actionByTurn.set(`${opponent.seat}:${action.turn}`, action);
    let attackIndex = 0, lastEffectiveMove = null, lastReversalProgress = 0, wastedReversals = 0;
    let illegal = 0, firstIllegalTurn = null, reversals = 0;
    let trace = [], terminal = null;
    const conditionHistory = new Map();
    const noteConditions = (conditions, step, turn) => {
      for (const condition of conditions) {
        let history = conditionHistory.get(condition.key);
        if (!history) { history = { firstAchieved: null, firstFailed: null, lastPassTurn: null }; conditionHistory.set(condition.key, history); }
        if (condition.pass) {
          if (!history.firstAchieved) {
            history.firstAchieved = { step, turn };
            result.firstAchieved[condition.key] = history.firstAchieved;
          }
          history.lastPassTurn = turn;
        } else if (history.firstAchieved && !history.firstFailed) history.firstFailed = { step, turn };
      }
    };
    const initialContext = { seat, initial, illegalActions: 0, firstIllegalTurn: null, reversals: 0, wastedReversals: 0, lastReversalProgress: 0 };
    noteConditions(evaluateConditions(scenario.success, acceptanceState(ref, initialContext)), 0, 0);
    for (let turn = 1; turn <= scenario.deadlineTurn; turn++) {
      if (ref.winner !== null) { terminal = 'winner'; break; }
      if (!ref.alive[seat]) { terminal = 'tested_dead'; break; }
      const observation = ref.observe(seat), observedAttackIndex = attackIndex;
      const started = performance.now();
      let reply;
      try { reply = await policy.step({ ...observation, attackIndex }); }
      catch (error) {
        result.status = 'failed'; result.reason = 'policy_error'; result.error = String(error.stack ?? error);
        terminal = 'policy_error'; break;
      }
      const wallMs = performance.now() - started;
      const move = reply?.move ?? null;
      const policyCheck = ref.validate(seat, move);
      const moves = Array(scenario.map.generals.length).fill(null);
      moves[seat] = move;
      const scripts = scenario.opponents.map((opponent) => {
        const action = actionByTurn.get(`${opponent.seat}:${turn}`);
        if (!action) return { seat: opponent.seat, status: 'default_pass' };
        // Unified rule: a dead scripted seat is skipped; it never invalidates the scenario.
        if (!ref.alive[opponent.seat]) return { seat: opponent.seat, status: 'skipped', reason: 'seat_eliminated', action };
        const unmet = (action.requires ?? []).findIndex((requirement) => !preconditionMet(requirement, ref));
        if (unmet >= 0) return { seat: opponent.seat, status: 'skipped', reason: action.skipReason, unmet: action.requires[unmet], action };
        moves[opponent.seat] = action.move;
        return { seat: opponent.seat, status: 'submitted', action };
      });
      result.counters.scriptActions += scripts.filter((record) => record.action).length;
      result.counters.scriptSubmitted += scripts.filter((record) => record.status === 'submitted').length;
      result.counters.scriptSkipped += scripts.filter((record) => record.status === 'skipped').length;
      for (const record of scripts) {
        if (record.status !== 'submitted' || record.action.move === null) continue;
        const check = ref.validate(record.seat, record.action.move);
        if (check) {
          result.status = 'invalid'; result.reason = 'script_illegal'; result.error = `turn ${turn} seat ${record.seat}: ${check}`;
          record.check = check;
          log({ kind: 'step', turn, observation: observationFacts(observation, seat, observedAttackIndex), decision: { move, wallMs: sample(wallMs) }, scripts, invalid: result.error });
          terminal = 'script_illegal'; break;
        }
        record.check = null;
      }
      if (terminal === 'script_illegal') break;
      let outcomes;
      const before = hashValue(ref.snapshot());
      try { outcomes = ref.step(moves); }
      catch (error) {
        result.status = 'invalid'; result.reason = 'engine_error'; result.error = String(error.stack ?? error);
        terminal = 'engine_error'; break;
      }
      const after = ref.snapshot();
      const stateHash = hashValue(after);
      const executed = outcomes[seat]?.kind === 'executed';
      result.counters.decisions++;
      result.counters.wallMs = sample(result.counters.wallMs + wallMs);
      if (Number.isFinite(reply?.computeMs)) result.counters.computeMs = sample(result.counters.computeMs + reply.computeMs);
      if (move !== null) result.counters.policyMoves++;
      if (move === null && !policyCheck) result.counters.pass++;
      if (policyCheck) { illegal++; firstIllegalTurn ??= turn; result.counters.illegal++; }
      if (executed) result.counters.executed++;
      if (outcomes[seat]?.kind === 'contested') result.counters.contested++;
      if (!policyCheck && move !== null) attackIndex++;
      if (executed && move) {
        const progress = progressSince(initial, after, seat).score;
        if (lastEffectiveMove && move.from === lastEffectiveMove.to && move.to === lastEffectiveMove.from) {
          reversals++;
          result.counters.reversals++;
          if (progress > lastReversalProgress) lastReversalProgress = progress;
          else { wastedReversals++; result.counters.wastedReversals++; }
        }
        lastEffectiveMove = { from: move.from, to: move.to };
      }
      const context = { seat, initial, illegalActions: illegal, firstIllegalTurn, reversals, wastedReversals, lastReversalProgress };
      const conditions = evaluateConditions(scenario.success, acceptanceState(ref, context));
      noteConditions(conditions, result.counters.decisions, turn);
      const settlement = Object.fromEntries(watch.map((index) => [index, { owner: after.terrain[index], armies: after.armies[index] }]));
      trace.push([turn, move, outcomes.map((outcome) => outcome.kind), stateHash]);
      log({ kind: 'step', turn, observation: observationFacts(observation, seat, observedAttackIndex),
        decision: { move, reason: reply?.reason ?? null, task: reply?.task ?? null, execution: reply?.execution ?? null,
          observedTurn: reply?.observedTurn ?? null, computeMs: Number.isFinite(reply?.computeMs) ? sample(reply.computeMs) : null, wallMs: sample(wallMs) },
        policyCheck: { legal: !policyCheck, error: policyCheck }, scripts: scripts.map((record) => ({ ...record, outcome: outcomes[record.seat] })),
        outcomes: outcomes.map((outcome, player) => ({ player, kind: outcome.kind })), settlement, stateHash, beforeHash: before });
      result.turns = turn;
      if (ref.winner !== null) { terminal = 'winner'; break; }
      if (!ref.alive[seat]) { terminal = 'tested_dead'; break; }
    }
    terminal ??= 'deadline';
    const state = acceptanceState(ref, { seat, initial, illegalActions: illegal, firstIllegalTurn, reversals, wastedReversals, lastReversalProgress });
    const conditions = evaluateConditions(scenario.success, state);
    noteConditions(conditions, result.counters.decisions, result.turns);
    const decorated = conditions.map((condition) => {
      const history = conditionHistory.get(condition.key);
      return { ...condition, firstAchieved: history?.firstAchieved ?? null, firstFailed: history?.firstFailed ?? null,
        checkedThroughTurn: result.turns };
    });
    const snapshot = ref.snapshot();
    result.final = {
      turn: result.turns, winner: snapshot.winner, testedAlive: !!snapshot.alive[seat],
      testedGeneral: { index: snapshot.generals[seat] ?? -1, armies: (snapshot.generals[seat] ?? -1) >= 0 ? snapshot.armies[snapshot.generals[seat]] : 0 },
      ownedTiles: owned(snapshot.terrain, seat),
      cities: snapshot.cities.map((index) => ({ index, owner: snapshot.terrain[index], armies: snapshot.armies[index] })),
      conditions: decorated, progress: state.progress, reversals, wastedReversals, illegalActions: illegal, firstIllegalTurn,
      protection: { deadlineTurn: scenario.deadlineTurn, checkedThroughTurn: result.turns,
        reachedDeadline: result.turns >= scenario.deadlineTurn, terminal,
        conditions: decorated.filter((condition) => condition.kind === 'general-alive' || condition.kind === 'tile-owner') },
      stateHash: hashValue(snapshot), traceHash: hashValue(trace), terminal,
    };
    if (!result.status) {
      const failed = decorated.filter((condition) => !condition.pass);
      if (!failed.length) { result.status = 'passed'; result.reason = 'conditions_met'; }
      else { result.status = 'failed'; result.reason = failed.map((condition) => condition.key).join(','); }
    }
    return result;
  } catch (error) {
    result.status ??= 'invalid'; result.reason ??= 'runner_error'; result.error = String(error.stack ?? error);
    return result;
  } finally {
    try { await policy?.close(); } catch (error) { result.closeError = String(error.message ?? error); }
    result.finishedAt = new Date().toISOString();
    if (outDir && writeResult) {
      try { fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), { flag: 'wx' }); }
      catch (error) { result.writeError = String(error.message ?? error); }
    }
    if (logFd !== null) { try { fs.fsyncSync(logFd); fs.closeSync(logFd); } catch { /* already closed */ } }
  }
}
