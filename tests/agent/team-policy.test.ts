import { describe, expect, it } from 'vitest';
import { teamPlanningView } from '../../src/agent/team-policy.ts';
import { IntentController } from '../../src/intent.ts';
import { FfaArena } from './ffa-arena.ts';

describe('self-only team planning', () => {
  it('passes the original observation and intent through by identity in non-team games', () => {
    const o = new FfaArena(5, 5, [0, 24]).observe(0);
    expect(teamPlanningView(o).observation).toBe(o);
    o.teams = [0, 1];
    const intent = { gameId: o.gameId, controlEpoch: o.controlEpoch, revision: 1, basedOnTurn: o.turn,
      expiresTurn: 100, goal: { kind: 'expand' as const }, constraints: {} };
    expect(teamPlanningView(o, intent)).toEqual({ observation: o, intent });
    expect(teamPlanningView(o, intent).intent).toBe(intent);
  });

  it('excludes allied combat operands, forbids allied routes and preserves raw server facts', () => {
    const arena = new FfaArena(5, 5, [0, 4, 24]);
    Object.assign(arena.cells[1], { owner: 1, armies: 999, city: true });
    const raw = { ...arena.observe(0), teams: [0, 0, 1] }, before = structuredClone(raw);
    const projected = teamPlanningView(raw);
    expect(projected.observation.tiles[1]).toMatchObject({ owner: null, armies: 0, terrain: -1 });
    expect(projected.intent?.constraints.avoidTiles).toContainEqual({ x: 1, y: 0 });
    expect(projected.observation.generals[1]).toBe(-1);
    expect(projected.observation.scores.some((score: any) => score.i === 1)).toBe(false);
    expect(projected.observation.teams).toBeUndefined();
    expect(raw).toEqual(before);
    const controller = new IntentController();
    expect(() => controller.submit({ ...projected.intent, goal: { kind: 'attack_general', player: 1 }, constraints: {} }, raw))
      .toThrow('intent_target_player_is_ally');
    expect(() => controller.submit({ ...projected.intent, goal: { kind: 'capture_city', target: { x: 1, y: 0 } }, constraints: {} }, raw))
      .toThrow('intent_target_city_is_ally');
  });
});
