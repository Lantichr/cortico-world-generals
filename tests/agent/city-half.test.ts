import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GENERALS_DEFAULTS } from '../../src/config.ts';
import { CityHalfAgent } from '../../src/agent/city-half.ts';
import type { AgentObservation, StrategyIntentState } from '../../src/agent/contracts.ts';
import { PythonChannel } from '../../src/agent/python-channel.ts';

const autonomous: StrategyIntentState = { active: null, status: 'autonomous', reason: null, lastRevision: 0, lastRejection: null };
const observation = (turn: number, players = 2): AgentObservation => ({
  gameId: 'fixture', controlEpoch: 1, revision: turn, playerIndex: 0, turn, width: 5, height: 5,
  tiles: Array.from({ length: 25 }, (_, index) => ({ index, x: index % 5, y: Math.floor(index / 5),
    terrain: index === 0 || index === 1 ? 0 : index === 24 ? 1 : -1,
    visible: true, owner: index === 0 || index === 1 ? 0 : index === 24 ? 1 : null,
    armies: index === 0 ? 30 : index === 1 ? 8 : index === 24 ? 5 : 0,
    general: index === 0 || index === 24, city: false, tunnelLimit: 0 })),
  history: Array(25).fill(null), generals: [0, 24, ...Array(players - 2).fill(-1)],
  scores: Array.from({ length: players }, (_, i) => ({ i, total: i === 0 ? 38 : 5, tiles: i === 0 ? 2 : 1, dead: false })),
});

const ruleObservation = (gameId: string, turn: number, sourceArmy: number, targetArmy: number,
  swamps: number[], targetOwner = 0, targetCity = false, deserts: number[] = []): AgentObservation => {
  const tiles = Array.from({ length: 25 }, (_, index) => ({
    index, x: index % 5, y: Math.floor(index / 5),
    terrain: index === 0 ? 0 : index === 1 ? targetOwner : index === 24 ? 1 : -1,
    visible: true, owner: index === 0 ? 0 : index === 1 ? targetOwner : index === 24 ? 1 : null,
    armies: index === 0 ? sourceArmy : index === 1 ? targetArmy : index === 24 ? 10 : 0,
    general: index === 0 || index === 24, city: index === 1 && targetCity, tunnelLimit: 0,
  }));
  return { gameId, controlEpoch: 1, revision: turn, playerIndex: 0, turn, width: 5, height: 5,
    tiles, history: Array(25).fill(null), generals: [0, 24], cities: targetCity ? [1] : [],
    swamps, deserts, modifiers: [], scores: [{ i: 0, total: sourceArmy + targetArmy, tiles: 2, dead: false },
      { i: 1, total: 10, tiles: 1, dead: false }] };
};
const ruleStrategy = (gameId: string, kind: 'gather' | 'capture_city'): StrategyIntentState => ({
  active: { gameId, controlEpoch: 1, revision: 1, basedOnTurn: 1, expiresTurn: 999,
    goal: { kind, target: { x: 1, y: 0 } },
    constraints: {} },
  status: 'following', reason: null, lastRevision: 1, lastRejection: null,
});

describe('city-half task execution options through the real Python bridge', () => {
  it.each([false, true].flatMap(allowTaskReinforcement => [false, true].map(persistTaskTransport =>
    ({ allowTaskReinforcement, persistTaskTransport }))))('applies $allowTaskReinforcement/$persistTaskTransport to attack supply', async flags => {
    const agent = new CityHalfAgent({ ...GENERALS_DEFAULTS.agent, ...flags });
    const gameId = 'supply-bridge';
    const view = (turn: number, transported = false): AgentObservation => {
      const open = new Set([0, 40, 41, 42, 49, 80]);
      const armies: Record<number, number> = { 0: 3, 40: transported ? 20 : 1, 41: 30,
        42: transported ? 5 : 40, 49: transported ? 1 : 20, 80: 3 };
      return { gameId, controlEpoch: 1, revision: turn, turn, width: 9, height: 9, playerIndex: 0,
        tiles: Array.from({ length: 81 }, (_, index) => {
          const owner = !open.has(index) ? null : index === 42 || index === 80 ? 1 : 0;
          return { index, x: index % 9, y: Math.floor(index / 9), owner,
            terrain: owner ?? -2, visible: true, armies: armies[index] ?? 0,
            general: index === 0 || index === 80, city: index === 42, tunnelLimit: 0 };
        }),
        history: Array(81).fill(null), generals: [0, 80], cities: [42],
        scores: [{ i: 0, total: 54, tiles: 4 }, { i: 1, total: transported ? 8 : 43, tiles: 2 }] };
    };
    const strategy: StrategyIntentState = { active: { gameId, controlEpoch: 1, revision: 1,
      basedOnTurn: 201, expiresTurn: 999, goal: { kind: 'capture_city', target: { x: 6, y: 4 } }, constraints: {} },
      status: 'following', reason: null, lastRevision: 1, lastRejection: null };
    try {
      await agent.decide(view(201), autonomous);
      const first = await agent.decide(view(202), strategy);
      if (!flags.allowTaskReinforcement) {
        expect(first.decision.kind).toBe('wait');
        expect(first.feedback?.status).toBe('blocked');
      } else {
        expect(first.decision).toMatchObject({ kind: 'move', move: { from: 49, to: 40, half: false },
          execution: { mode: 'reinforcement_transport' } });
        const next = await agent.decide(view(203, true), strategy);
        expect(next.decision).toMatchObject({ kind: 'move', move: flags.persistTaskTransport
          ? { from: 40, to: 41, half: false } : { from: 41, to: 42, half: false } });
        expect(next.feedback?.status).toBe('following');
      }
    } finally { await agent.close(); }
  });
});

describe('city-half Python bridge rule metadata', () => {
  it('serializes Desert through public CityHalfAgent observations and keeps main at a rejected source', async () => {
    const agent = new CityHalfAgent(GENERALS_DEFAULTS.agent);
    try {
      const gameId = 'bridge-desert';
      await agent.decide(ruleObservation(gameId, 248, 2, 10, [], 0, false, [0]), autonomous);
      const proposed = await agent.decide(ruleObservation(gameId, 249, 2, 10, [], 0, false, [0]),
        ruleStrategy(gameId, 'gather'));
      expect(proposed.decision).toMatchObject({ kind: 'move', move: { from: 0, to: 1 } });
      const after = await agent.decide(ruleObservation(gameId, 250, 3, 11, [], 0, false, [0]),
        ruleStrategy(gameId, 'gather'));
      expect(after.decision.execution?.mainTile).toBe(0);
    } finally { await agent.close(); }
  }, 25_000);

  it('proposes a swamp move before confirming the drained arrival frame', async () => {
    const agent = new CityHalfAgent(GENERALS_DEFAULTS.agent);
    try {
      const gameId = 'bridge-swamp';
      await agent.decide(ruleObservation(gameId, 200, 30, 0, [1]), autonomous);
      const proposed = await agent.decide(ruleObservation(gameId, 201, 30, 0, [1]),
        ruleStrategy(gameId, 'gather'));
      expect(proposed.decision).toMatchObject({ kind: 'move', move: { from: 0, to: 1 } });
      const after = await agent.decide(ruleObservation(gameId, 202, 2, 28, [1]),
        ruleStrategy(gameId, 'gather'));
      expect(after.feedback?.status).toBe('following');
    } finally { await agent.close(); }
  }, 25_000);

  it('proposes a real Defection attack before confirming the return frame', async () => {
    const agent = new CityHalfAgent(GENERALS_DEFAULTS.agent);
    try {
      const gameId = 'bridge-defection';
      const strategy = ruleStrategy(gameId, 'capture_city');
      const defection = { modifiers: [9] };
      await agent.decide({ ...ruleObservation(gameId, 200, 100, 10, [], 1, true), ...defection }, autonomous);
      const proposed = await agent.decide({ ...ruleObservation(gameId, 201, 100, 10, [], 1, true), ...defection }, strategy);
      expect(proposed.decision).toMatchObject({ kind: 'move', move: { from: 0, to: 1 } });
      const after = await agent.decide({ ...ruleObservation(gameId, 202, 12, 89, [], 0, true), ...defection }, strategy);
      expect(after.feedback?.status).not.toBe('blocked');
    } finally { await agent.close(); }
  }, 25_000);
});

describe('city-half PythonChannel metadata comparison', () => {
  const raw = (gameId: string, turn: number, sourceArmy: number, targetArmy: number,
    swamps: number[], targetOwner: number, targetCity: boolean, deserts: number[] = []) => {
    const armies = Array<number>(25).fill(0), terrain = Array<number>(25).fill(-1);
    terrain[0] = 0; armies[0] = sourceArmy;
    terrain[1] = targetOwner; armies[1] = targetArmy;
    terrain[24] = 1; armies[24] = 10;
    return { width: 5, height: 5, playerIndex: 0, playerCount: 2, turn, armies, terrain,
      cities: targetCity ? [1] : [], generals: [0, 24], swamps, deserts, modifiers: [],
      scores: [{ i: 0, total: sourceArmy + targetArmy, tiles: 2, dead: false },
        { i: 1, total: 10, tiles: 1, dead: false }], gameId };
  };
  const active = (gameId: string, kind: 'gather' | 'capture_city'): StrategyIntentState => ({
    active: { gameId, controlEpoch: 1, revision: 1, basedOnTurn: 1, expiresTurn: 999,
      goal: { kind, target: { x: 1, y: 0 } }, constraints: {} },
    status: 'following', reason: null, lastRevision: 1, lastRejection: null,
  });
  const autonomous: StrategyIntentState = { active: null, status: 'autonomous', reason: null,
    lastRevision: 0, lastRejection: null };

  async function run(gameId: string, swamps: number[], modifiers: number[], kind: 'gather' | 'capture_city',
    targetOwner: number, targetCity: boolean, beforeArmy: number, beforeTarget: number,
    afterArmy: number, afterTarget: number, afterOwner = targetOwner) {
    const channel = new PythonChannel(GENERALS_DEFAULTS.agent.pythonExecutable,
      fileURLToPath(new URL('../../src/agent/city-half/adapter.py', import.meta.url)), 5000);
    try {
      await channel.request({ kind: 'init', gameId, controlEpoch: 1, width: 5, height: 5,
        playerIndex: 0, playerCount: 2, seed: 0, swamps, modifiers });
      await channel.request({ kind: 'step', observation: raw(gameId, 200, beforeArmy, beforeTarget,
        swamps, targetOwner, targetCity), context: { gameId, controlEpoch: 1, revision: 200 },
        strategy: autonomous });
      const proposed = await channel.request({ kind: 'step', observation: raw(gameId, 201, beforeArmy,
        beforeTarget, swamps, targetOwner, targetCity), context: { gameId, controlEpoch: 1, revision: 201 },
        strategy: active(gameId, kind) });
      const after = await channel.request({ kind: 'step', observation: raw(gameId, 202, afterArmy,
        afterTarget, swamps, afterOwner, targetCity), context: { gameId, controlEpoch: 1, revision: 202 },
        strategy: active(gameId, kind) });
      return { proposed, after };
    } finally { await channel.close(); }
  }

  it('carries desert metadata into a real Python pending decision', async () => {
    const execute = async (deserts: number[]) => {
      const channel = new PythonChannel(GENERALS_DEFAULTS.agent.pythonExecutable,
        fileURLToPath(new URL('../../src/agent/city-half/adapter.py', import.meta.url)), 5000);
      try {
        await channel.request({ kind: 'init', gameId: 'channel-desert', controlEpoch: 1, width: 5,
          height: 5, playerIndex: 0, playerCount: 2, seed: 0, swamps: [], deserts, modifiers: [] });
        await channel.request({ kind: 'step', observation: raw('channel-desert', 248, 2, 10, [], 0, false, deserts),
          context: { gameId: 'channel-desert', controlEpoch: 1, revision: 248 }, strategy: autonomous });
        const proposed = await channel.request({ kind: 'step', observation: raw('channel-desert', 249, 2, 10, [], 0, false, deserts),
          context: { gameId: 'channel-desert', controlEpoch: 1, revision: 249 }, strategy: active('channel-desert', 'gather') });
        const after = await channel.request({ kind: 'step', observation: raw('channel-desert', 250, 3, 11, [], 0, false, deserts),
          context: { gameId: 'channel-desert', controlEpoch: 1, revision: 250 }, strategy: active('channel-desert', 'gather') });
        return { proposed, after };
      } finally { await channel.close(); }
    };
    const withDesert = await execute([0]), without = await execute([]);
    expect(withDesert.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect(without.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect((withDesert.after as any).diagnostics.lastRejectedStep).toMatchObject({
      reason: 'own_destination_army_missing' });
    expect((without.after as any).diagnostics.lastRejectedStep).toBeNull();
  }, 30_000);

  it('shows swamps changing the pending result after an explicitly proposed move', async () => {
    const withMetadata = await run('channel-swamp', [1], [], 'gather', 0, false, 30, 0, 2, 28);
    const without = await run('channel-swamp-plain', [], [], 'gather', 0, false, 30, 0, 2, 28);
    expect(withMetadata.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect(without.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect((withMetadata.after as any).diagnostics.lastRejectedStep).toBeNull();
    expect((without.after as any).diagnostics.lastRejectedStep).toMatchObject({
      reason: 'own_destination_army_missing' });
  }, 30_000);

  it('shows Defection changing the pending result after an explicitly proposed attack', async () => {
    const withMetadata = await run('channel-defection', [], [9], 'capture_city', 1, true, 100, 10, 12, 89, 0);
    const without = await run('channel-defection-plain', [], [], 'capture_city', 1, true, 100, 10, 12, 89, 0);
    expect(withMetadata.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect(without.proposed.move).toMatchObject({ from: 0, to: 1 });
    expect((withMetadata.after as any).diagnostics.lastRejectedStep).toBeNull();
    expect((without.after as any).diagnostics.lastRejectedStep).toMatchObject({
      reason: 'destination_not_owned' });
  }, 30_000);
});

describe('packaged city-half-1 Python policy', () => {
  const agents: CityHalfAgent[] = [];
  const create = () => { const agent = new CityHalfAgent(GENERALS_DEFAULTS.agent); agents.push(agent); return agent; };
  afterEach(async () => { await Promise.all(agents.splice(0).map((agent) => agent.close())); });

  it('passes its movement, lifecycle, constraints and persistent-task regressions without pip dependencies', () => {
    const result = spawnSync(GENERALS_DEFAULTS.agent.pythonExecutable, ['-I', '-B', '-m', 'unittest', 'discover',
      '-s', fileURLToPath(new URL('../city-half/', import.meta.url)), '-p', 'test_*.py'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }, 35_000);

  it.each([2, 4])('waits without an intent with %i players', async (players) => {
    const agent = create();
    await agent.decide(observation(1, players), autonomous);
    const { decision, feedback } = await agent.decide(observation(2, players), autonomous);
    expect(decision.kind).toBe('wait');
    expect(decision.execution).toMatchObject({ mode: 'wait', phase: 'no_intent' });
    expect(feedback).toBeNull();
    expect(decision).toMatchObject({ gameId: 'fixture', controlEpoch: 1, basedOnRevision: 2 });
  });

  it('follows a gather intent and keeps explicit reserves on every proposed departure', async () => {
    const agent = create();
    await agent.decide(observation(1), autonomous);
    const strategy: StrategyIntentState = { ...autonomous, status: 'following', lastRevision: 1,
      active: { gameId: 'fixture', controlEpoch: 1, revision: 1, basedOnTurn: 1, expiresTurn: 30,
        goal: { kind: 'gather', target: { x: 1, y: 0 } }, constraints: { reserves: [{ tile: { x: 0, y: 0 }, armies: 12 }] } } };
    const { decision, feedback } = await agent.decide(observation(2), strategy);
    expect(feedback).toMatchObject({ revision: 1, status: 'following' });
    expect(decision).toMatchObject({ kind: 'move', task: { kind: 'gather', target: 1 }, move: { from: 0, to: 1, half: true } });
    expect(decision.prediction?.remainingArmies).toBeGreaterThanOrEqual(12);
    agent.reset();
    const fresh = await agent.decide({ ...observation(3), controlEpoch: 2 }, autonomous);
    expect(fresh.feedback).toBeNull();
    expect(fresh.decision.controlEpoch).toBe(2);
  });

  it('rejects a missing interpreter and can restart after cancellation', async () => {
    const broken = new CityHalfAgent({ ...GENERALS_DEFAULTS.agent, pythonExecutable: 'missing-generals-python-fixture' });
    agents.push(broken);
    await expect(broken.decide(observation(1), autonomous)).rejects.toThrow(/ENOENT/);
    const agent = create();
    const pending = agent.decide(observation(1), autonomous);
    agent.reset();
    await expect(pending).rejects.toThrow(/stopped/);
    await agent.decide({ ...observation(2), controlEpoch: 2 }, autonomous);
  });
});

describe('Python protocol failures', () => {
  it('round-trips Chinese quotes and large Unicode requests independently of the Windows locale', async () => {
    const channel = new PythonChannel(GENERALS_DEFAULTS.agent.pythonExecutable,
      fileURLToPath(new URL('../fixtures/python-utf8.py', import.meta.url)), 3000);
    try {
      for (const rationale of ['expand 因"无扩张步骤" blocked；保留王城兵力。',
        '路径 C:\\地图\\"入口"；换行\n制表\t表情🛡️', '集兵"继续"。'.repeat(5000)]) {
        const payload = { goal: { kind: 'expand' }, rationale };
        const result = await channel.request({ kind: 'step', payload });
        expect(result.payload).toEqual(payload);
        expect(result.encoding).toBe('utf-8');
        expect(result.utf8Mode).toBe(1);
      }
    } finally { await channel.close(); }
  });
  it('terminates an unresponsive subprocess on timeout', async () => {
    const channel = new PythonChannel(GENERALS_DEFAULTS.agent.pythonExecutable,
      fileURLToPath(new URL('../fixtures/python-channel.py', import.meta.url)), 150);
    try { await expect(channel.request({ kind: 'delay' })).rejects.toThrow(/timed out/); }
    finally { await channel.close(); }
  });
  it('rejects malformed output instead of accepting a move', async () => {
    const channel = new PythonChannel(GENERALS_DEFAULTS.agent.pythonExecutable,
      fileURLToPath(new URL('../fixtures/python-channel.py', import.meta.url)), 3000);
    try { await expect(channel.request({ kind: 'malformed' })).rejects.toThrow(); }
    finally { await channel.close(); }
  });
});
