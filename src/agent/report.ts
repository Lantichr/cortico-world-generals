import type { AgentObservation, AgentPlayerLifecycle, AgentReport, AgentTaskKind, AgentTile, StrategyIntent } from './contracts.ts';
import { knownGeneralIndex, playerLifecycle, resolvePlayerLifecycles } from './lifecycle.ts';
import { hasAllies, sameTeam } from '../teams.ts';

export const STRATEGY_BRIEF_LIMITS = { forces: 3, players: 8, enemyPlayers: 6, reasonCodeLength: 64 } as const;

interface Position { x: number; y: number }
interface ArmyPosition extends Position { armies: number | null }
interface PublicScore {
  player: number;
  total: number;
  tiles: number;
  dead: boolean | null;
  delta: { sinceTurn: number; total: number; tiles: number } | null;
}
interface GeneralFact {
  player: number;
  knownPosition: Position;
  currentArmies: number | null;
  lastSeen: { turn: number; armies: number | null } | null;
}
interface TargetFact extends Position {
  roles: Array<'intent' | 'task' | 'requested' | 'neighbor'>;
  current: Pick<AgentTile, 'visible' | 'terrain' | 'owner' | 'armies' | 'city' | 'general' | 'tunnelLimit'>;
  lastSeen: (Omit<TargetFact['current'], 'visible'> & { turn: number }) | null;
}
interface PolicyEstimate {
  strategicGeneralPlayers?: number[];
  basedOnTurn: number;
  reasonCode: string;
  homeDefense: {
    status: 'sufficient' | 'partial' | 'unavailable' | 'recalled' | 'planned';
    requiredArmies: number | null;
    projectedArmies: number | null;
    gapArmies: number | null;
    deadlineTurn: number;
    slackTurns: number | null;
  } | null;
  threat: (Position & { player: number | null; basis: 'visible' | 'history' | 'possible_path'; lastSeenTurn: number | null }) | { players: number[]; basis: 'parallel_upper_bound' } | null;
  assumptions: string[];
}

/** Facts retain their observation turn; policy estimates and processing feedback have independent dates. */
export interface StrategyBrief {
  changes?: { sinceTurn: number | null; fields: string[] };
  backend?: AgentReport['backend'];
  autonomousWithoutTask?: boolean;
  autonomousWhenBlocked?: boolean;
  blockedAutonomyPercent?: number;
  taskExecution?: AgentReport['taskExecution'];
  execution?: { mode: string; phase: string; main: Position | null; allocatedTiles: number; basedOnTurn: number };
  focus?: { player: number | null; reason: string };
  gameId: string | null;
  controlEpoch: number;
  turn: number | null;
  playerIndex: number | null;
  phase: string;
  control: AgentReport['control'];
  operatorPaused: boolean;
  operatorPauseLinked: boolean;
  intent: {
    status: AgentReport['intent']['status'];
    reasonCode: string | null;
    active: Omit<StrategyIntent, 'gameId' | 'controlEpoch' | 'rationale'> | null;
    lastRevision: number;
    lastRejection: { revision: number | null; reasonCode: string; atTurn: number | null } | null;
  };
  currentTask: { kind: AgentTaskKind; target: Position | null; basedOnTurn: number } | null;
  facts: {
    basedOnTurn: number | null;
    home: (ArmyPosition & { owner: number | null }) | null;
    scores: PublicScore[];
    players: Array<Pick<AgentPlayerLifecycle, 'player' | 'status' | 'basis'>>;
    ownCities: number | null;
    ownForces: ArmyPosition[];
    enemyForces: Array<ArmyPosition & { player: number }>;
    enemyGenerals: GeneralFact[];
    teams?: number[];
    alliedForces?: Array<ArmyPosition & { player: number }>;
    targetTiles: TargetFact[];
    playerCounts?: { active: number; inactive: number; eliminated: number };
    omitted?: { players: number; enemyForces: number; enemyGenerals: number };
  };
  estimates: PolicyEstimate | null;
  recentOutcome: {
    actionId: string;
    controlEpoch: number;
    actionTurn: number;
    observedTurn: number;
    outcome: NonNullable<AgentReport['lastFeedback']>['outcome'];
  } | null;
}

const code = (reason: string | null): string | null => reason === null ? null
  : reason.split(/[;:]/, 1)[0].slice(0, STRATEGY_BRIEF_LIMITS.reasonCodeLength);
const position = (observation: AgentObservation | null, index: number | null): Position | null => {
  const tile = index === null ? null : observation?.tiles[index];
  return tile ? { x: tile.x, y: tile.y } : null;
};
const army = (tile: AgentTile): ArmyPosition => ({ x: tile.x, y: tile.y, armies: tile.armies });

/** Only current intent/task targets and their four shared-edge neighbors are selected. */
function targetFacts(observation: AgentObservation | null, status: AgentReport, decision: AgentReport['lastDecision'], requested: readonly Position[]): TargetFact[] {
  if (!observation) return [];
  const roles = new Map<number, Set<TargetFact['roles'][number]>>();
  const add = (index: number, role: TargetFact['roles'][number]) => {
    if (!observation.tiles[index]) return;
    if (!roles.has(index)) roles.set(index, new Set());
    roles.get(index)!.add(role);
  };
  const goal = status.intent.active?.goal;
  if (goal && 'target' in goal) add(goal.target.y * observation.width + goal.target.x, 'intent');
  if (goal?.kind === 'attack_general') {
    const index = knownGeneralIndex(observation, goal.player);
    if (index !== null) add(index, 'intent');
  }
  if (decision?.task.target !== null && decision?.task.target !== undefined) add(decision.task.target, 'task');
  for (const point of requested) {
    if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y) || point.x < 0 || point.x >= observation.width
      || point.y < 0 || point.y >= observation.height) throw new Error('invalid_requested_target');
    add(point.y * observation.width + point.x, 'requested');
  }
  for (const index of [...roles.keys()]) {
    const x = index % observation.width;
    if (x > 0) add(index - 1, 'neighbor');
    if (x + 1 < observation.width) add(index + 1, 'neighbor');
    if (index >= observation.width) add(index - observation.width, 'neighbor');
    if (index + observation.width < observation.tiles.length) add(index + observation.width, 'neighbor');
  }
  return [...roles].map(([index, selectedRoles]) => {
    const tile = observation.tiles[index], seen = observation.history[index];
    const facts = ({ terrain, owner, armies, city, general, tunnelLimit }: AgentTile) =>
      ({ terrain, owner, armies, city, general, tunnelLimit });
    return { x: tile.x, y: tile.y, roles: [...selectedRoles], current: { visible: tile.visible, ...facts(tile) },
      lastSeen: !tile.visible && seen ? { turn: seen.lastSeenTurn, ...facts(seen) } : null };
  });
}

function publicScores(observation: AgentObservation, previous?: StrategyBrief): PublicScore[] {
  const sameBaseline = previous?.gameId === observation.gameId && previous.controlEpoch === observation.controlEpoch
    && previous.facts.basedOnTurn !== null && previous.facts.basedOnTurn < observation.turn;
  return observation.scores.flatMap((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const score = value as Record<string, unknown>;
    if (!Number.isSafeInteger(score.i) || (score.i as number) < 0
      || !Number.isSafeInteger(score.total) || !Number.isSafeInteger(score.tiles)) return [];
    const player = score.i as number, total = score.total as number, tiles = score.tiles as number;
    const before = sameBaseline ? previous.facts.scores.find((entry) => entry.player === player) : null;
    return [{ player, total, tiles, dead: typeof score.dead === 'boolean' ? score.dead : null,
      delta: before ? { sinceTurn: previous!.facts.basedOnTurn!, total: total - before.total, tiles: tiles - before.tiles } : null }];
  }).sort((a, b) => a.player - b.player);
}

function playerIds(observation: AgentObservation): number[] {
  const players = new Set(observation.generals.keys());
  for (const entry of observation.playerLifecycle ?? []) players.add(entry.player);
  for (const seen of observation.history) if (seen?.general && seen.owner !== null) players.add(seen.owner);
  for (const value of observation.scores) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const player = (value as Record<string, unknown>).i;
    if (Number.isSafeInteger(player) && (player as number) >= 0) players.add(player as number);
  }
  return [...players].sort((a, b) => a - b);
}

function enemyGenerals(observation: AgentObservation): GeneralFact[] {
  return playerIds(observation).flatMap((player) => {
    if (player === observation.playerIndex || sameTeam(observation.teams, player, observation.playerIndex)) return [];
    const index = knownGeneralIndex(observation, player);
    if (index === null) return [];
    const tile = observation.tiles[index], visible = tile.visible && tile.owner === player;
    const seen = observation.history[index];
    return [{ player, knownPosition: { x: tile.x, y: tile.y }, currentArmies: visible ? tile.armies : null,
      lastSeen: !visible && seen?.owner === player ? { turn: seen.lastSeenTurn, armies: seen.armies } : null }];
  });
}

const assumptions = ['possible_enemy_paths', 'ignore_enemy_transit_resistance', 'no_enemy_reinforcement',
  'stationary_visible_garrisons', 'ignore_friendly_screen', 'same_turn_home_reinforcement_before_attack',
  'recent_hidden_or_departed_army_may_approach_general', 'cumulative_visible_sequences',
  'historical_sources_alternative', 'selected_enemy_orders', 'attack_before_production', 'no_unseen_enemy_reinforcement',
  'distant_general_garrisons_not_home_deadlines'];

function policyEstimate(observation: AgentObservation | null, decision: NonNullable<AgentReport['lastDecision']>): PolicyEstimate {
  const parts = decision.reason.split(';');
  const fields = new Map(parts.filter((part) => part.includes(':')).map((part) => {
    const separator = part.indexOf(':');
    return [part.slice(0, separator), part.slice(separator + 1)];
  }));
  const number = (key: string): number | null => {
    const value = fields.get(key);
    return value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
  };
  const deadlineTurn = number('deadline_turn');
  const defenseStatus = parts[0].match(/^defense_(sufficient|partial|unavailable)$/)?.[1] as 'sufficient' | 'partial' | 'unavailable' | undefined;
  const requiredArmies = number(defenseStatus ? 'target' : 'required');
  const projectedArmies = number(defenseStatus ? 'projected' : 'projected_home');
  const history = fields.get('history_assumption')?.match(/^(\d+)@(\d+)$/);
  const enemyIndex = history ? Number(history[1]) : number('visible_enemy') ?? number('enemy');
  const threatPosition = position(observation, enemyIndex);
  const declaredAssumptions = new Set(parts.flatMap((part) => part.startsWith('assumption:')
    ? [part.slice('assumption:'.length)] : [part]));
  return { basedOnTurn: decision.observedTurn, reasonCode: code(parts[0] === 'mission_recalled' ? parts[1] : decision.reason)!,
    ...(fields.has('strategic_general_players') ? { strategicGeneralPlayers: fields.get('strategic_general_players')!.split(',').map(Number) } : {}),
    homeDefense: deadlineTurn === null ? null : {
      status: defenseStatus ?? (parts.includes('mission_recalled') ? 'recalled' : 'planned'), requiredArmies, projectedArmies,
      gapArmies: number('gap') ?? (requiredArmies !== null && projectedArmies !== null ? Math.max(0, requiredArmies - projectedArmies) : null),
      deadlineTurn, slackTurns: number('slack'),
    },
    threat: fields.has('enemy_players') ? { players: fields.get('enemy_players')!.split(',').map(Number), basis: 'parallel_upper_bound' }
      : threatPosition ? { ...threatPosition, player: number('enemy_player') ?? observation?.tiles[enemyIndex!]?.owner
      ?? observation?.history[enemyIndex!]?.owner ?? null, basis: history ? 'history' : fields.has('visible_enemy') ? 'visible' : 'possible_path',
      lastSeenTurn: history ? Number(history[2]) : null } : null,
    assumptions: assumptions.filter((assumption) => declaredAssumptions.has(assumption)),
  };
}

/** previous is the last published brief, so score deltas cover the whole reporting interval. */
export function createStrategyBrief(observation: AgentObservation | null, status: AgentReport, previous?: StrategyBrief,
  requestedTargets: readonly Position[] = []): StrategyBrief {
  const current = observation?.gameId === status.gameId
    ? { ...observation, playerLifecycle: resolvePlayerLifecycles(observation) } : null;
  const decision = status.lastDecision?.gameId === status.gameId && status.lastDecision.controlEpoch === status.controlEpoch
    ? status.lastDecision : null;
  const active = status.intent.active;
  const rejection = status.intent.lastRejection;
  const feedback = status.lastFeedback?.action.gameId === status.gameId ? status.lastFeedback : null;
  const visible = current?.tiles.filter((tile) => tile.visible && tile.armies !== null && tile.owner !== null)
    .sort((a, b) => b.armies! - a.armies! || a.index - b.index) ?? [];
  const home = current?.tiles[current.generals[current.playerIndex]];
  const ids = current ? playerIds(current) : [];
  const ffa = ids.length > 2;
  const requested = active?.goal.kind === 'attack_general' ? active.goal.player : null;
  const priority = (player: number) => player === current?.playerIndex ? -Infinity
    : player === requested ? -1e6 : player === decision?.focus?.player ? -1e5
      : Math.min(Infinity, ...visible.filter((tile) => tile.owner === player).map((tile) => home
        ? (Math.abs(tile.x - home.x) + Math.abs(tile.y - home.y)) / Math.max(1, tile.armies!) : Infinity));
  const selected = (ffa ? [...ids].sort((a, b) => priority(a) - priority(b) || a - b) : ids).slice(0, STRATEGY_BRIEF_LIMITS.players);
  const ranks = new Map(selected.map((player, rank) => [player, rank]));
  const scores = current ? publicScores(current, previous?.controlEpoch === status.controlEpoch ? previous : undefined)
    .filter((score) => ranks.has(score.player)).sort((a, b) => ranks.get(a.player)! - ranks.get(b.player)!) : [];
  const allEnemyForces = visible.filter((tile) => tile.owner !== current!.playerIndex && !sameTeam(current!.teams, tile.owner!, current!.playerIndex));
  const enemyForces = ffa ? [...new Set(allEnemyForces.map((tile) => tile.owner!))].sort((a, b) => priority(a) - priority(b) || a - b)
    .slice(0, STRATEGY_BRIEF_LIMITS.enemyPlayers).map((player) => allEnemyForces.filter((tile) => tile.owner === player)
      .sort((a, b) => (home ? (Math.abs(a.x - home.x) + Math.abs(a.y - home.y) + 1) / Math.max(1, a.armies!)
        - (Math.abs(b.x - home.x) + Math.abs(b.y - home.y) + 1) / Math.max(1, b.armies!) : 0) || b.armies! - a.armies!)[0])
    : allEnemyForces.slice(0, STRATEGY_BRIEF_LIMITS.forces);
  const allGenerals = current ? enemyGenerals(current) : [];
  const generals = allGenerals.filter((general) => ranks.has(general.player)).sort((a, b) => ranks.get(a.player)! - ranks.get(b.player)!);
  const lifecycle = current?.playerLifecycle ?? [];
  const report: StrategyBrief = { ...(ffa && decision?.focus ? { focus: { ...decision.focus } } : {}),
    ...(status.backend ? { backend: status.backend } : {}),
    ...(status.autonomousWithoutTask !== undefined ? { autonomousWithoutTask: status.autonomousWithoutTask } : {}),
    ...(status.autonomousWhenBlocked !== undefined ? { autonomousWhenBlocked: status.autonomousWhenBlocked } : {}),
    ...(status.blockedAutonomyPercent !== undefined ? { blockedAutonomyPercent: status.blockedAutonomyPercent } : {}),
    ...(status.taskExecution ? { taskExecution: { ...status.taskExecution } } : {}),
    ...(decision?.execution ? { execution: { mode: decision.execution.mode, phase: decision.execution.phase,
      main: position(current, decision.execution.mainTile), allocatedTiles: decision.execution.allocatedTiles,
      basedOnTurn: decision.observedTurn } } : {}),
    gameId: status.gameId, controlEpoch: status.controlEpoch, turn: current?.turn ?? status.observedTurn,
    playerIndex: current?.playerIndex ?? null,
    phase: status.phase, control: status.control, operatorPaused: status.operatorPaused, operatorPauseLinked: status.operatorPauseLinked,
    intent: { status: status.intent.status, reasonCode: code(status.intent.reason),
      active: active ? { revision: active.revision, basedOnTurn: active.basedOnTurn, goal: structuredClone(active.goal),
        expiresTurn: active.expiresTurn, constraints: structuredClone(active.constraints),
        ...(active.preferences ? { preferences: { ...active.preferences } } : {}) } : null,
      lastRevision: status.intent.lastRevision,
      lastRejection: rejection ? { revision: rejection.revision, reasonCode: code(rejection.reason)!, atTurn: rejection.atTurn } : null },
    currentTask: decision ? { kind: decision.task.kind, target: position(current, decision.task.target), basedOnTurn: decision.observedTurn } : null,
    facts: { basedOnTurn: current?.turn ?? null, home: home?.visible ? { ...army(home), owner: home.owner } : null,
      scores,
      players: current ? selected.map((player) => {
        const lifecycle = playerLifecycle(current, player);
        return { player, status: lifecycle.status, basis: lifecycle.basis };
      }) : [], ownCities: current
        ? current.tiles.filter((tile) => tile.visible && tile.owner === current.playerIndex && tile.city).length : null,
      ownForces: visible.filter((tile) => tile.owner === current!.playerIndex).slice(0, STRATEGY_BRIEF_LIMITS.forces).map(army),
      enemyForces: enemyForces
        .map((tile) => ({ ...army(tile), player: tile.owner! })),
      enemyGenerals: generals, targetTiles: targetFacts(current, status, decision, requestedTargets),
      ...(current && hasAllies(current.teams) ? { teams: [...current.teams!], alliedForces: visible
        .filter(tile => tile.owner !== current.playerIndex && sameTeam(current.teams, tile.owner!, current.playerIndex))
        .slice(0, STRATEGY_BRIEF_LIMITS.forces).map(tile => ({ ...army(tile), player: tile.owner! })) } : {}),
      ...(ffa ? { playerCounts: { active: lifecycle.filter((entry) => entry.status === 'active').length,
        inactive: lifecycle.filter((entry) => entry.status === 'inactive').length,
        eliminated: lifecycle.filter((entry) => entry.status === 'eliminated').length },
      omitted: { players: ids.length - selected.length, enemyForces: allEnemyForces.length - enemyForces.length,
        enemyGenerals: allGenerals.length - generals.length } } : {}) },
    estimates: decision ? policyEstimate(current, decision) : null,
    recentOutcome: feedback ? { actionId: feedback.action.actionId, controlEpoch: feedback.action.controlEpoch,
      actionTurn: feedback.action.observedTurn, observedTurn: feedback.observedTurn, outcome: feedback.outcome } : null };
  if (previous && previous.gameId === report.gameId && previous.controlEpoch === report.controlEpoch
    && previous.playerIndex === report.playerIndex && (previous.turn ?? -1) <= (report.turn ?? -1)) {
    const update = createStrategyUpdate(previous, report);
    report.changes = { sinceTurn: previous.turn, fields: update ? [
      ...Object.keys(update.fields), ...Object.keys(update.facts).map((key) => `facts.${key}`),
    ] : [] };
  }
  return report;
}

export interface StrategyUpdate {
  kind: 'strategy_update';
  gameId: StrategyBrief['gameId'];
  controlEpoch: number;
  fromTurn: number | null;
  turn: number | null;
  reset: boolean;
  fields: Record<string, unknown>;
  facts: Partial<StrategyBrief['facts']>;
}

/** Carries displayed changes without inferring unseen moves or altering observation anchors. */
export function createStrategyUpdate(previous: StrategyBrief, next: StrategyBrief): StrategyUpdate | null {
  const reset = previous.gameId !== next.gameId || previous.controlEpoch !== next.controlEpoch
    || previous.playerIndex !== next.playerIndex || (previous.turn ?? -1) > (next.turn ?? -1);
  const fields: Record<string, unknown> = {}, facts: Partial<StrategyBrief['facts']> = {};
  for (const key of ['playerIndex', 'phase', 'control', 'operatorPaused', 'operatorPauseLinked', 'backend',
    'intent', 'currentTask', 'execution', 'autonomousWhenBlocked', 'blockedAutonomyPercent', 'taskExecution', 'estimates', 'recentOutcome', 'focus'] as const) {
    if (reset || JSON.stringify(previous[key]) !== JSON.stringify(next[key])) fields[key] = next[key] ?? null;
  }
  for (const key of Object.keys(next.facts) as Array<keyof StrategyBrief['facts']>) {
    if (key === 'basedOnTurn') continue;
    // Publishing can change delta metadata without changing a public score.
    const comparable = (brief: StrategyBrief) => key === 'scores'
      ? brief.facts.scores.map(({ delta, ...score }) => score) : brief.facts[key];
    if (reset || JSON.stringify(comparable(previous)) !== JSON.stringify(comparable(next))) {
      Object.assign(facts, { [key]: structuredClone(next.facts[key]) });
    }
  }
  if (!reset && next.turn === previous.turn && !Object.keys(fields).length && !Object.keys(facts).length) return null;
  return { kind: 'strategy_update', gameId: next.gameId, controlEpoch: next.controlEpoch, fromTurn: reset ? null : previous.turn,
    turn: next.turn, reset, fields: structuredClone(fields), facts };
}

/** Ordinary movement, force growth and repeated threats remain on the World's periodic report cadence. */
export function significantStrategyChange(previous: StrategyBrief | null, next: StrategyBrief): string | null {
  if (!previous) return 'initial';
  if (previous.gameId !== next.gameId) return 'game_changed';
  if (previous.controlEpoch !== next.controlEpoch) return 'control_epoch_changed';
  if (previous.phase !== next.phase) return 'phase_changed';
  if (previous.control !== next.control || previous.operatorPaused !== next.operatorPaused
    || previous.operatorPauseLinked !== next.operatorPauseLinked) return 'control_changed';
  if (previous.facts.basedOnTurn === null && next.facts.basedOnTurn !== null) return 'first_observation';
  if (previous.intent.status !== next.intent.status || previous.intent.active?.revision !== next.intent.active?.revision
    || previous.intent.lastRevision !== next.intent.lastRevision) return 'intent_changed';
  if (previous.focus?.player !== next.focus?.player) return 'attack_focus_changed';
  if (JSON.stringify(previous.facts.playerCounts) !== JSON.stringify(next.facts.playerCounts)) return 'player_lifecycle_changed';
  if (next.intent.lastRejection && (previous.intent.lastRejection?.revision !== next.intent.lastRejection.revision
    || previous.intent.lastRejection?.reasonCode !== next.intent.lastRejection.reasonCode)) return 'intent_rejected';
  if (next.facts.players.some((player) => previous.facts.players.some((before) =>
    before.player === player.player && (before.status !== player.status || before.basis !== player.basis)))) return 'player_lifecycle_changed';
  if (next.facts.enemyGenerals.some((general) => !previous.facts.enemyGenerals.some((known) => known.player === general.player))) {
    return 'enemy_general_discovered';
  }
  if (previous.facts.ownCities !== null && next.facts.ownCities !== null && previous.facts.ownCities !== next.facts.ownCities) {
    return 'own_city_count_changed';
  }
  if (!previous.estimates?.homeDefense && next.estimates?.homeDefense) return 'home_defense_needed';
  if ((previous.estimates?.homeDefense?.gapArmies ?? 0) <= 0 && (next.estimates?.homeDefense?.gapArmies ?? 0) > 0) {
    return 'home_defense_shortfall';
  }
  return null;
}
