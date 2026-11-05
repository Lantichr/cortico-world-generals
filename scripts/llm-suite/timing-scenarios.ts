import { FfaArena } from '../../tests/agent/ffa-arena.ts';
import type { Scenario } from './scenarios.ts';

export const TIMING_SITUATIONS = ['hold', 'expand', 'city', 'general', 'defend', 'blocked', 'lost-target', 'sustained'] as const;

export function timingScenario(situation: typeof TIMING_SITUATIONS[number], format: 'duel' | 'ffa'): Scenario {
  return { id: `timing-${format}-${situation}`, description: `计时情境：${situation}。依据当前事实决定是否更换任务。`,
    create() {
      const arena = new FfaArena(11, 9, format === 'duel' ? [0, 98] : [0, 98, 10, 88]);
      arena.turn = 101;
      for (const [index, armies] of [[0, 20], [1, 30], [2, 25], [11, 20], [12, 15], [13, 1], [14, 1], [15, 1]])
        Object.assign(arena.cells[index], { owner: 0, armies });
      for (const index of arena.generals.slice(1)) arena.cells[index].armies = 40;
      Object.assign(arena.cells[16], { city: true, armies: 12 });
      if (situation === 'general') {
        arena.cells[98].general = null; arena.cells[98].owner = null;
        arena.generals[1] = 3; Object.assign(arena.cells[3], { owner: 1, armies: 5, general: 1 });
      }
      if (situation === 'defend' || situation === 'sustained') Object.assign(arena.cells[22], { owner: 1, armies: 45 });
      if (situation === 'lost-target') Object.assign(arena.cells[12], { owner: 1, armies: 80 });
      if (situation === 'blocked') for (const index of [3, 14, 25]) Object.assign(arena.cells[index], { owner: null, armies: 0, mountain: true });
      return { arena, player: 0 };
    },
    ...(situation === 'hold' || situation === 'lost-target' || situation === 'sustained' ? {
      initialIntent: observation => ({ gameId: observation.gameId, controlEpoch: observation.controlEpoch, revision: 1,
        basedOnTurn: observation.turn, expiresTurn: observation.turn + 400,
        goal: { kind: 'gather', target: { x: 1, y: 0 } }, constraints: {} }),
    } : {}),
    ...(situation === 'lost-target' ? { beforeReply(arena: FfaArena) {
      const moves = arena.alive.map(() => null) as Array<{ from: number; to: number; half: boolean } | null>;
      moves[1] = { from: 12, to: 1, half: false }; arena.step(moves);
    } } : {}),
    scriptedOpponent(arena, elapsedTurns) {
      const moves = arena.alive.map(() => null) as Array<{ from: number; to: number; half: boolean } | null>, skipped: unknown[] = [];
      const action = situation === 'lost-target' && elapsedTurns === 3 ? { from: 12, to: 1, half: false }
        : ['defend', 'sustained'].includes(situation) && elapsedTurns === 4 ? { from: 22, to: 11, half: false }
          : ['defend', 'sustained'].includes(situation) && elapsedTurns === 5 ? { from: 11, to: 0, half: false } : null;
      if (action) {
        if (arena.alive[1] && arena.cells[action.from].owner === 1 && arena.cells[action.from].armies > 1) moves[1] = action;
        else skipped.push({ player: 1, action, reason: 'script_source_no_longer_available' });
      }
      return { moves, skipped };
    },
    operatorTask: { ...(situation === 'city' ? { targets: [{ x: 5, y: 1 }] } : {}), instruction: situation === 'sustained'
      ? '从turn131至本观察窗口结束，维持(1,0)归己方且不少于40兵；王城遇险先防守，安全后恢复要求。'
      : situation === 'city' ? '在王城安全的前提下夺取已知中立城。'
        : situation === 'general' ? '在王城安全的前提下攻击已经看见的敌将。'
          : situation === 'defend' ? '检查逼近的敌军，必要时组织王城防守。'
            : situation === 'hold' ? '已有集结任务仍在进行；若没有改变的必要，可以保持。'
              : '依据最新局面选择一个主要战略目标，受阻或目标失守时重新核对事实。' },
  };
}
