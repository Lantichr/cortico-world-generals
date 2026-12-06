import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import type { ToolCallContext, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { GENERALS_DEFAULTS } from '../src/config.ts';
import { GeneralsWorld } from '../src/world.ts';
import { CityHalfAgent } from '../src/agent/city-half.ts';

const context: ToolCallContext = { role: 'fixture', log: nullLogger() };
async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for city-half-1');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('default city-half-1 World control with a real Python process', () => {
  let server: WebSocketServer, peer: WebSocket, world: GeneralsWorld, dir: string;
  let packets: unknown[][];
  let host: WorldHost, serverUrl: string;
  const call = (name: string, args: Record<string, unknown> = {}) => world.tools().find((tool) => tool.name === `generals_${name}`)!.handler(args, context);
  const status = async () => JSON.parse(await call('agent_status') as string);
  const send = (name: string, value: unknown) => peer.send('42' + JSON.stringify([name, value]));
  const attacks = () => packets.filter(([name]) => name === 'attack');
  const frame = (turn: number, overrides: Record<string, unknown> = {}) => {
    const armies = Array(25).fill(0), terrain = Array(25).fill(-1);
    armies[0] = 30; armies[1] = 8; armies[24] = 5;
    terrain[0] = terrain[1] = 0; terrain[24] = 1;
    const map = [5, 5, ...armies, ...terrain];
    send('game_update', { turn, map_diff: [0, map.length, ...map], cities_diff: [0, 0], generals: [0, 24],
      scores: [{ i: 0, total: 38, tiles: 2 }, { i: 1, total: 5, tiles: 1 }], ...overrides });
  };
  const intent = async (revision: number, extra: Record<string, unknown> = {}) => {
    const report = await status();
    return call('set_intent', { gameId: report.gameId, controlEpoch: report.controlEpoch, revision,
      basedOnTurn: report.observedTurn, expiresTurn: 100, goal: { kind: 'expand' }, constraints: {}, ...extra });
  };
  async function start() {
    await call('start_agent', { room: 'fixture' });
    send('game_start', { playerIndex: 0, usernames: ['Fixture', 'Opponent'], teams: [0, 1] });
    frame(1);
    await until(async () => (await status()).lastDecision?.observedTurn === 1);
  }

  beforeEach(async () => {
    packets = [];
    dir = mkdtempSync(join(tmpdir(), 'generals-city-half-'));
    const store = new JsonlEventStore({ dataDir: dir, run: 'r-20260101-000000-fixture' });
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    server.on('connection', (socket) => {
      peer = socket;
      socket.on('message', (data) => {
        const raw = data.toString();
        if (raw === '40') socket.send('40{"sid":"namespace"}');
        else if (raw.startsWith('42')) packets.push(JSON.parse(raw.slice(2)));
      });
      socket.send('0{"sid":"fixture","pingInterval":30000,"pingTimeout":10000}');
    });
    serverUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket.io/?EIO=4&transport=websocket`;
    host = { store, log: nullLogger(),
      modelFacts: { model: () => { throw new Error('S1 cannot call a model'); }, accepts: () => false, contextWindow: () => undefined },
      pushEvent: async (event) => store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined }),
      pushDeferred: () => {}, drainPendingEvents: async () => [], blob: () => null, reportUsage: () => {},
    };
    world = new GeneralsWorld({ ...GENERALS_DEFAULTS, serverUrl }, 'fixture-id', 'UTC');
    await world.start(host);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await world.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes waiting for S2, executing, blocked and completed tasks on the World page', async () => {
    const panel = () => world.webUi().invoke!('room', 'status', []) as Promise<any>;
    await start();
    expect((await panel()).execution).toBe('等待 S2 下达任务');
    await intent(1, { goal: { kind: 'gather', target: { x: 1, y: 0 } } });
    frame(2);
    await until(() => attacks().length === 1);
    expect((await panel()).execution).toBe('正在执行任务');
    await intent(2, { goal: { kind: 'expand' }, constraints: { avoidTiles: [{ x: 0, y: 0 }, { x: 1, y: 0 }] } });
    frame(3, { attackIndex: 1 });
    await until(async () => (await status()).intent.status === 'blocked');
    expect((await panel()).execution).toBe('任务受阻');
    expect((await panel()).nextStep).toContain('任务受阻');
    await intent(3, { goal: { kind: 'scout', target: { x: 1, y: 0 } } });
    frame(4);
    await until(async () => (await status()).intent.status === 'completed');
    expect((await panel()).execution).toBe('任务已完成，等待 S2');
  });

  it('submits an S2 gather move through the shared ledger and shows its execution and arrow', async () => {
    await start();
    expect(await intent(1, { goal: { kind: 'gather', target: { x: 1, y: 0 } },
      constraints: { reserves: [{ tile: { x: 0, y: 0 }, armies: 12 }] } })).toBeTypeOf('string');
    frame(2);
    await until(() => attacks().length === 1);
    expect(attacks()[0]).toEqual(['attack', 0, 1, true, 1]);
    const report = await status();
    expect(report).toMatchObject({ backend: 'city-half-1', method: 'harris_city_half', intent: { status: 'following' },
      taskExecution: { allowTaskReinforcement: GENERALS_DEFAULTS.agent.allowTaskReinforcement,
        persistTaskTransport: GENERALS_DEFAULTS.agent.persistTaskTransport },
      pendingAction: { from: 0, to: 1, half: true }, lastDecision: { execution: { mode: 'constraint_fallback' } } });
    const brief = JSON.parse(await call('strategy_brief') as string);
    expect(brief.execution).toMatchObject({ mode: 'constraint_fallback', basedOnTurn: 2 });
    expect(brief.taskExecution).toEqual(report.taskExecution);
    const viewer = await (await fetch(new URL('/api/state', world.webUi().links![0].href))).json() as Record<string, any>;
    expect(viewer.selected.index).toBe(1);
    expect(viewer.queuedMoves).toHaveLength(1);
    await call('stop_agent');
    frame(3, { attackIndex: 1 });
    await until(async () => (await status()).observedTurn === 3);
    expect((await status()).control).toBe('manual');
    expect(attacks()).toHaveLength(1);
  });

  it('waits before an intent and after clear, and preserves the accepted task after auto rejection', async () => {
    await start();
    expect((await status()).lastDecision).toMatchObject({ kind: 'wait', task: { kind: 'wait' },
      execution: { mode: 'wait', phase: 'no_intent' } });
    expect(attacks()).toHaveLength(0);
    await intent(1);
    const rejected = await intent(2, { goal: { kind: 'auto' } }) as { failed: boolean; text: string };
    expect(rejected.failed).toBe(true);
    expect(rejected.text).toContain('intent_auto_not_supported');
    expect((await status()).intent).toMatchObject({ active: { revision: 1, goal: { kind: 'expand' } }, lastRevision: 1 });
    frame(2);
    await until(() => attacks().length === 1);
    const report = await status();
    await call('clear_intent', { gameId: report.gameId, controlEpoch: report.controlEpoch, revision: 2 });
    frame(3, { attackIndex: 1 });
    await until(async () => (await status()).lastDecision?.observedTurn === 3);
    expect(attacks()).toHaveLength(1);
    expect((await status()).lastDecision).toMatchObject({ kind: 'wait', execution: { phase: 'no_intent' } });
  });

  it('lets opt-in Harris act before and after a task, and gives the S2 task priority', async () => {
    await world.stop();
    world = new GeneralsWorld({ ...GENERALS_DEFAULTS, serverUrl,
      agent: { ...GENERALS_DEFAULTS.agent, autonomousWithoutTask: true } }, 'fixture-id', 'UTC');
    await world.start(host);
    await start();
    frame(2);
    await until(() => attacks().length === 1);
    expect((await status()).lastDecision).toMatchObject({ kind: 'move', task: { kind: 'auto' }, execution: { mode: 'native_auto' } });
    expect(JSON.parse(await call('strategy_brief') as string).autonomousWithoutTask).toBe(true);
    const panel = await world.webUi().invoke!('room', 'status', []) as { execution: string };
    expect(panel.execution).toContain('S1 自主对局');
    await intent(1, { goal: { kind: 'gather', target: { x: 1, y: 0 } } });
    frame(3, { attackIndex: 1 });
    await until(() => attacks().length === 2);
    expect((await status()).lastDecision).toMatchObject({ task: { kind: 'gather' } });
    const report = await status();
    await call('clear_intent', { gameId: report.gameId, controlEpoch: report.controlEpoch, revision: 2 });
    frame(4, { attackIndex: 2 });
    await until(() => attacks().length === 3);
    expect((await status()).lastDecision).toMatchObject({ kind: 'move', execution: { mode: 'native_auto' } });
  });

  it('paces blocked fallbacks at 50% and counts submitted moves without clearing the intent', async () => {
    await world.stop();
    world = new GeneralsWorld({ ...GENERALS_DEFAULTS, serverUrl,
      agent: { ...GENERALS_DEFAULTS.agent, autonomousWhenBlocked: true, blockedAutonomyPercent: 50 } }, 'fixture-id', 'UTC');
    await world.start(host);
    await start();
    expect(attacks()).toHaveLength(0);
    const map = [5, 5, ...Array(25).fill(0), ...Array(25).fill(-1)];
    map[2] = 60; map[3] = 15; map[8] = 1000; map[26] = 5;
    map[27] = map[28] = 0; map[33] = map[51] = 1;
    const overrides = { map_diff: [0, map.length, ...map], cities_diff: [0, 1, 6],
      scores: [{ i: 0, total: 75, tiles: 2 }, { i: 1, total: 1005, tiles: 2 }] };
    frame(2, overrides);
    await until(async () => (await status()).lastDecision?.observedTurn === 2);
    expect(attacks()).toHaveLength(0);
    await intent(1, { goal: { kind: 'capture_city', target: { x: 1, y: 1 } },
      constraints: { avoidTiles: [{ x: 1, y: 1 }], reserves: [{ tile: { x: 0, y: 0 }, armies: 60 }] } });
    frame(3, overrides);
    await until(async () => (await status()).lastDecision?.observedTurn === 3);
    expect(attacks()).toHaveLength(0);
    expect((await status()).blockedAutonomy).toMatchObject({ opportunities: 1, attempts: 0, sent: 0 });
    frame(4, overrides);
    await until(() => attacks().length === 1);
    expect(attacks()[0].slice(0, 2)).toEqual(['attack', 1]);
    expect(attacks()[0][2]).not.toBe(6);
    expect((await status())).toMatchObject({ autonomousWithoutTask: false, autonomousWhenBlocked: true, blockedAutonomyPercent: 50,
      blockedAutonomy: { opportunities: 2, attempts: 1, sent: 1 },
      intent: { status: 'blocked', active: { revision: 1 } }, lastDecision: { execution: { mode: 'blocked_autonomous' } } });
    const panel = await world.webUi().invoke!('room', 'status', []) as { execution: string };
    expect(panel.execution).toContain('S1 已用其他部队行动');
  });

  it.each(['stop', 'pause', 'intent', 'map'] as const)('discards a delayed real decision after %s changes', async (change) => {
    await start();
    await intent(1);
    const original = CityHalfAgent.prototype.decide;
    let release!: () => void, computed!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { computed = resolve; });
    // Delay only transport delivery; the move itself comes from the real policy subprocess.
    vi.spyOn(CityHalfAgent.prototype, 'decide').mockImplementationOnce(async function (this: CityHalfAgent, ...args) {
      const result = await original.apply(this, args);
      computed();
      await held;
      return result;
    });
    try {
      frame(2);
      await ready;
      if (change === 'stop') await call('stop_agent');
      if (change === 'pause') world.onOperatorPausedChanged(true);
      if (change === 'intent') await intent(2, { constraints: { avoidTiles: [{ x: 0, y: 0 }, { x: 1, y: 0 }] } });
      if (change === 'map') {
        frame(3);
        await until(async () => (await status()).observedTurn === 3);
      }
    } finally { release(); }
    if (change === 'map') {
      await until(async () => (await status()).lastDecision?.observedTurn === 3);
      await until(() => attacks().length === 1);
      expect(attacks()).toHaveLength(1);
      expect((await status()).pendingAction.observedTurn).toBe(3);
    } else {
      frame(3);
      await until(async () => (await status()).observedTurn === 3);
      if (change === 'intent') await until(async () => (await status()).lastDecision?.observedTurn === 3);
      expect(attacks()).toHaveLength(0);
    }
  });

  it('stops on unsupported terrain instead of submitting the backend proposal', async () => {
    await call('start_agent', { room: 'fixture' });
    send('game_start', { playerIndex: 0, teams: [0, 1] });
    const map = [3, 1, 20, 0, 5, 0, -7, 1];
    send('game_update', { turn: 1, map_diff: [0, map.length, ...map], cities_diff: [0, 0], generals: [0, 2], scores: [] });
    await until(async () => (await status()).error !== null);
    expect(await status()).toMatchObject({ control: 'manual', error: expect.stringContaining('special terrain') });
    expect(attacks()).toHaveLength(0);
  });
});
