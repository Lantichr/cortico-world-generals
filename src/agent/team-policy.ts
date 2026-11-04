import type { AgentObservation, AgentTile, StrategyIntent } from './contracts.ts';
import { hasAllies, sameTeam } from '../teams.ts';
import { activeStrategyIntent } from './strategy.ts';

/** Conservative planning projection for policies whose native model has no allied transfers.
 * Allied holdings are excluded from combat operands and blocked by internal route constraints.
 * Enemy timing gets no credit for allied resistance. This view never replaces server facts or S2 reports.
 * Without allied players the exact observation and intent objects pass through unchanged.
 */
export function teamPlanningView(observation: AgentObservation, inputIntent?: StrategyIntent | null): {
  observation: AgentObservation; intent: StrategyIntent | null | undefined;
} {
  if (!hasAllies(observation.teams)) return { observation, intent: inputIntent };
  const allied = (player: number | null) => player !== null && player !== observation.playerIndex
    && sameTeam(observation.teams, observation.playerIndex, player);
  const excluded = observation.tiles.filter(tile => allied(tile.owner));
  const exclude = <T extends AgentTile>(tile: T): T => allied(tile.owner)
    ? { ...tile, owner: null, terrain: -1, armies: 0, city: false, general: false } : tile;
  const active = activeStrategyIntent(observation, inputIntent);
  const avoid = new Map((active?.constraints.avoidTiles ?? []).map(point => [point.y * observation.width + point.x, point]));
  for (const tile of excluded) avoid.set(tile.index, { x: tile.x, y: tile.y });
  const intent: StrategyIntent = active ? { ...active, constraints: { ...active.constraints, avoidTiles: [...avoid.values()] } }
    // Public intent revisions start at one; zero cannot collide with the first S2 submission.
    : { gameId: observation.gameId, controlEpoch: observation.controlEpoch, revision: 0, basedOnTurn: observation.turn,
      expiresTurn: Number.MAX_SAFE_INTEGER, goal: { kind: 'auto' }, constraints: { avoidTiles: [...avoid.values()] } };
  return { observation: { ...observation, teams: undefined, tiles: observation.tiles.map(exclude),
    history: observation.history.map(tile => tile ? exclude(tile) : null),
    generals: observation.generals.map((index, player) => allied(player) ? -1 : index),
    scores: observation.scores.filter(score => !score || typeof score !== 'object' || !allied((score as { i: number }).i)),
    playerLifecycle: observation.playerLifecycle?.filter(entry => !allied(entry.player)),
  }, intent };
}
