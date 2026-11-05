import { hasAllies, matchKind, sameTeam } from '../../../src/teams.ts';
/** Named policies used by both live companions and the JSONL tournament adapter. */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { register } from 'tsx/esm/api';
import { EasyPolicy, EASY_OPTIONS } from './easy.mjs';
import { hasSpecialRules, RULE_COMPATIBILITY, ruleTiles, refreshGeneralHistory } from './rules.mjs';

export const profiles = Object.freeze({
  'city-half-1': { label: 'CityHalf-S2', implementation: 'harris@71e6b58:s2-city-half-task-only/1', specialRules: true },
  naive: { label: 'Naive', implementation: 'local-naive/1', specialRules: true },
  easy: { label: 'Easy', implementation: 'local-easy/2', specialRules: true },
  medium: { label: 'Medium', implementation: '45d5572', specialRules: true, frozen: 's1-new' },
  hard: { label: 'Hard', implementation: '6feaa73+minimal-ffa@22c9f9b', specialRules: true, frozen: 's1-old' },
});
export const profileAliases = Object.freeze({ 's1-new': 'medium', 's1-old': 'hard' });
export function resolveProfile(profile) {
  if (Object.hasOwn(profiles, profile)) return profile;
  if (Object.hasOwn(profileAliases, profile)) return profileAliases[profile];
  throw new Error(`Unknown profile ${profile}`);
}
const autonomous = () => ({ active: null, status: 'autonomous', reason: null, lastRevision: 0, lastRejection: null });

export function assertSupported(profile, metadata) {
  profile = resolveProfile(profile);
  const modifiers = metadata.modifiers ?? [];
  const terrain = ['lookouts', 'observatories', 'swamps', 'deserts'].some(key => metadata[key]?.length);
  if (modifiers.length > 1 || modifiers.some(id => ![0, 1, 9].includes(id)) || modifiers.length && terrain)
    throw new Error('Unsupported rule combination');
  if (!profiles[profile].specialRules && (terrain || modifiers.some(id => id !== 1)))
    throw new Error(`${profile} supports standard and City-State only`);
  const teams = metadata.teams;
  if (profile === 'city-half-1' && hasAllies(teams)) throw new Error('city-half-1 does not support teams');
}

export function verifiedPolicy(profile) {
  const frozen = profiles[resolveProfile(profile)].frozen;
  const root = new URL(`./policies/${frozen}/`, import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', root), 'utf8'));
  for (const [name, expected] of Object.entries(manifest.files)) {
    const actual = createHash('sha256').update(fs.readFileSync(new URL(name, root))).digest('hex');
    if (actual !== expected) throw new Error(`Frozen ${profile} source changed: ${name}`);
  }
  return { manifest, entry: new URL(manifest.entry, root) };
}

function naiveMove(o) {
  if (o.turn % 4 !== 0) return null;
  const cities = new Set(o.cities), enemyGenerals = new Set(o.generals.filter((i, p) => p !== o.playerIndex && !sameTeam(o.teams, p, o.playerIndex) && i >= 0));
  const candidates = [];
  for (let from = 0; from < o.terrain.length; from++) {
    if (o.terrain[from] !== o.playerIndex || o.armies[from] < 6) continue;
    const w = o.width, adjacent = [from % w ? from - 1 : -1, from % w < w - 1 ? from + 1 : -1,
      from >= w ? from - w : -1, from + w < w * o.height ? from + w : -1];
    for (const to of adjacent) {
      if (to < 0 || o.terrain[to] < -1 || o.terrain[to] === o.playerIndex || sameTeam(o.teams, o.terrain[to], o.playerIndex) || cities.has(to)) continue;
      if (o.armies[from] - 1 <= o.armies[to]) continue;
      candidates.push({ from, to, half: false, score: (enemyGenerals.has(to) ? 1000000 : 0) + o.armies[from] });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.from - b.from || a.to - b.to);
  const best = candidates[0];
  return best ? { from: best.from, to: best.to, half: false } : null;
}

export async function createPolicy(profile, init, options = {}) {
  const requestedProfile = profile;
  profile = resolveProfile(profile);
  assertSupported(profile, init);
  if (!Number.isSafeInteger(init.playerCount) || init.playerCount < 2
    || !Number.isSafeInteger(init.playerIndex) || init.playerIndex < 0 || init.playerIndex >= init.playerCount)
    throw new Error('Expected at least two seats and a valid player index');
  if (init.matchKind !== undefined && init.matchKind !== matchKind(init.playerCount, init.teams))
    throw new Error('matchKind does not match player count');
  const config = { decisionBudgetMs: 50, maxSearchNodes: 4000, pythonExecutable: 'python', pythonTimeoutMs: 5000, ...options };
  if (!Number.isFinite(config.decisionBudgetMs) || config.decisionBudgetMs < 1 || config.decisionBudgetMs > 200
    || !Number.isSafeInteger(config.maxSearchNodes) || config.maxSearchNodes < 1 || config.maxSearchNodes > 100000
    || !Number.isSafeInteger(config.pythonTimeoutMs) || config.pythonTimeoutMs < 100 || config.pythonTimeoutMs > 60000)
    throw new Error('Invalid decision or Python budget');
  const special = profile !== 'city-half-1' && profile !== 'naive' && hasSpecialRules(init);
  let policy, manifest, deregister, planningView;
  try {
    if (profile === 'city-half-1' || profiles[profile].frozen) deregister = register();
    if (profile === 'city-half-1') {
      const check = spawnSync(config.pythonExecutable, ['-I', '-B', '-c', 'import sys; sys.exit(sys.version_info < (3,10))'],
        { timeout: config.pythonTimeoutMs, windowsHide: true, encoding: 'utf8' });
      if (check.error || check.status !== 0) throw new Error(`Python 3.10+ is required; configure --python. ${check.error?.message ?? check.stderr}`);
      const { CityHalfAgent } = await import('../../../src/agent/city-half.ts');
      policy = new CityHalfAgent(config);
    } else if (profiles[profile].frozen) {
      const frozen = verifiedPolicy(profile); manifest = frozen.manifest;
      const { GeneralsAgent } = special ? (await import('./rule-policy.mjs')).loadRulePolicy(frozen) : await import(frozen.entry.href);
      policy = new GeneralsAgent(config);
      ({ teamPlanningView: planningView } = await import('../../../src/agent/team-policy.ts'));
    } else if (profile === 'easy') policy = new EasyPolicy();
  } catch (error) { deregister?.(); throw error; }
  const history = Array(init.width * init.height).fill(null);
  let home = -1;
  return {
    metadata: { profile, requestedProfile, implementation: profiles[profile].implementation + (special ? `+${RULE_COMPATIBILITY}` : ''), ...(manifest ? { source: manifest } : {}),
      ...(special ? { ruleCompatibility: RULE_COMPATIBILITY,
        ruleAssumptions: ['replan_after_general_relocation', 'observed_defection_credits_only', 'no_future_combat_credit_search'] } : {}),
      options: profile === 'naive' ? { moveIntervalTurns: 4, minArmies: 6 }
        : profile === 'easy' ? EASY_OPTIONS
        : profile === 'city-half-1' ? { pythonExecutable: config.pythonExecutable, pythonTimeoutMs: config.pythonTimeoutMs }
          : { decisionBudgetMs: config.decisionBudgetMs, maxSearchNodes: config.maxSearchNodes } },
    async step(o) {
      o = { ...init, ...o, playerIndex: init.playerIndex };
      assertSupported(profile, { ...init, ...o });
      if (o.width !== init.width || o.height !== init.height || o.terrain?.length !== history.length || o.armies?.length !== history.length)
        throw new Error('Observation dimensions changed');
      const start = performance.now();
      if (profile === 'naive') return { move: naiveMove(o), computeMs: performance.now() - start, reason: 'naive_local_expansion' };
      if (special && o.generals[init.playerIndex] >= 0) {
        const currentHome = o.generals[init.playerIndex];
        if (home >= 0 && home !== currentHome) {
          if (profile === 'easy') policy = new EasyPolicy();
          else policy.reset();
        }
        home = currentHome;
      }
      if (profile === 'easy') return { ...policy.step(special ? { ...o, ruleTiles: ruleTiles(o) } : o), computeMs: performance.now() - start };
      const features = special ? ruleTiles(o) : null;
      const cities = new Set(o.cities), generals = new Set(o.generals.filter(i => i >= 0));
      const tiles = o.terrain.map((terrain, index) => {
        const visible = terrain !== -3 && terrain !== -4, usable = visible && ![-2, -5, -6].includes(terrain);
        const tile = { index, x: index % o.width, y: Math.floor(index / o.width), visible, terrain,
          owner: usable && terrain >= 0 ? terrain : null, armies: usable ? o.armies[index] : null,
          city: usable ? cities.has(index) : null, general: usable ? generals.has(index) : null, tunnelLimit: usable ? 0 : null,
          ...(features ? { swamp: features[index].swamp, desert: features[index].desert } : {}) };
        if (visible) history[index] = { ...tile, lastSeenTurn: o.turn };
        return tile;
      });
      if (special) refreshGeneralHistory(history, o.generals);
      const observation = { ...o, gameId: init.gameId, controlEpoch: 1, revision: o.turn + 1,
        playerIndex: init.playerIndex, tiles, history: structuredClone(history) };
      const teamView = planningView?.(observation);
      const decision = profile === 'city-half-1' ? (await policy.decide(observation, autonomous())).decision
        : policy.decide(teamView?.observation ?? observation, teamView?.intent);
      return { move: decision.kind === 'move' ? decision.move : null, computeMs: performance.now() - start,
        reason: decision.reason, task: decision.task, execution: decision.execution ?? null, observedTurn: o.turn };
    },
    async close() { try { await policy?.close?.(); } finally { deregister?.(); } },
  };
}
