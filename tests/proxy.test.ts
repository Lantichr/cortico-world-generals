import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import type { CoreConfig, DeferredEventSpec, ToolCallContext, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { CORE_DEFAULTS } from 'cortico/core/config.ts';
import { WorldAssembly, type WorldDefinition } from 'cortico/world.ts';
import { GENERALS_DEFAULTS, GENERALS_SECRET } from '../src/config.ts';
import { GENERALS } from '../src/definition.ts';
import type { GeneralsOnboardingState } from '../src/onboarding.ts';
import { GeneralsWorldProxy } from '../src/proxy.ts';
import { GeneralsWorld } from '../src/world.ts';

const context: ToolCallContext = { role: 'fixture', log: nullLogger() };
const cleanup: Array<() => Promise<void>> = [];

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for Generals engine');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture(options: { handshake?: boolean; initialPaused?: boolean; pauseHook?: boolean; start?: boolean; userId?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'generals-proxy-'));
  const store = new JsonlEventStore({ dataDir: dir, run: 'r-20260101-000000-fixture' });
  const deferred: Array<Pick<DeferredEventSpec, 'type' | 'render'>> = [];
  const host: WorldHost = {
    store, log: nullLogger(), modelFacts: { model: () => 'fixture', accepts: () => false, contextWindow: () => undefined },
    pushEvent: async (event) => store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined }),
    pushDeferred: (event) => { deferred.push(event); },
    drainPendingEvents: async () => [], blob: () => null, reportUsage: () => {},
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const packets: string[] = [];
  const peers: WebSocket[] = [];
  server.on('connection', (peer) => {
    peers.push(peer);
    const ping = setInterval(() => { if (peer.readyState === 1 && options.handshake !== false) peer.send('2'); }, 100);
    peer.on('close', () => clearInterval(ping));
    peer.on('message', (raw) => {
      const packet = raw.toString();
      packets.push(packet);
      if (packet === '40') peer.send('40' + JSON.stringify({ sid: 'fixture-namespace' }));
    });
    if (options.handshake !== false) peer.send('0' + JSON.stringify({ sid: 'fixture', pingInterval: 100, pingTimeout: 2000 }));
  });
  const cfg = { ...GENERALS_DEFAULTS, agent: { ...GENERALS_DEFAULTS.agent, backend: 'legacy' as const }, serverUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket.io/?EIO=4&transport=websocket`, connectTimeoutMs: 1000, snapshotIntervalMs: 0 };
  const proxy = new GeneralsWorldProxy(cfg, options.userId ?? 'fixture-private-account', 'UTC');
  if (options.pauseHook !== false) proxy.onOperatorPausedChanged(options.initialPaused ?? false);
  cleanup.push(async () => {
    await proxy.stop();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (verb: string, args: Record<string, unknown> = {}) => proxy.tools().find((tool) => tool.name === `generals_${verb}`)!.handler(args, context);
  const send = (name: string, value: unknown): void => { peers[peers.length - 1].send('42' + JSON.stringify([name, value])); };
  const events = () => store.range({ source: 'generals' });
  const child = (): ChildProcess => (proxy as unknown as { child: ChildProcess }).child;
  const update = (turn: number, armies = [10, 0, 5], terrain = [0, -1, 1], extra: Record<string, unknown> = {}): void => {
    const map = [3, 1, ...armies, ...terrain];
    send('game_update', { turn, map_diff: [0, map.length, ...map], cities_diff: [0, 0], generals: [0, 2], scores: [{ i: 0, total: armies[0], tiles: 1 }, { i: 1, total: armies[2], tiles: 1 }], ...extra });
  };
  const game = async (): Promise<void> => {
    await call('join_private', { room: 'fixture-room' });
    send('game_start', { playerIndex: 0, replay_id: 'fixture-replay', teams: [1, 2], options: { modifiers: [] } });
    await waitFor(() => events().some((event) => event.type === 'generals.start'));
  };
  if (options.start !== false) await proxy.start(host);
  return { proxy, host, store, deferred, cfg, dir, packets, peers, call, send, events, child, update, game };
}

afterEach(async () => {
  try { for (const stop of cleanup.splice(0).reverse()) await stop(); }
  finally { vi.unstubAllEnvs(); }
});

async function assembled(pythonExecutable = GENERALS_DEFAULTS.agent.pythonExecutable, enabled = true) {
  const fixtureWorld = await fixture({ start: false });
  vi.stubEnv(GENERALS_SECRET, undefined);
  const { cfg, dir, host } = fixtureWorld;
  const config = { ...CORE_DEFAULTS, worlds: { generals: { ...cfg, enabled,
    agent: { ...GENERALS_DEFAULTS.agent, pythonExecutable } } } } as CoreConfig;
  const assembly = new WorldAssembly({ config, rootDir: dir, dataDir: dir, memoryDir: dir,
    secret: name => process.env[name] ?? '' }, [GENERALS as unknown as WorldDefinition], ['generals']);
  const current = () => assembly.slots[0].instance;
  assembly.bind({
    mount: async world => { await world.start(host); assembly.mounted.push(world); },
    unmount: async id => {
      const index = assembly.mounted.findIndex(world => world.id === id);
      if (index >= 0) await assembly.mounted.splice(index, 1)[0].stop();
    },
  });
  cleanup.push(() => current().stop());
  if (enabled) await current().start(host);
  const panel = (method: string, args: unknown[] = []) => current().webUi!().invoke!('room', method, args);
  const status = () => panel('status') as Promise<GeneralsOnboardingState>;
  const eventsSent = () => fixtureWorld.packets.filter(p => p.startsWith('42')).map(p => JSON.parse(p.slice(2)));
  const call = (verb: string, args: Record<string, unknown> = {}) => current().tools()
    .find(tool => tool.name === `generals_${verb}`)!.handler(args, { ...context, role: 'main' });
  return { ...fixtureWorld, assembly, panel, status, eventsSent, call };
}

describe('GeneralsWorldProxy with a real engine and local protocol server', () => {
  it('creates a private ID through the host and registers a public name before joining', async () => {
    const f = await assembled();
    expect(await f.status()).toMatchObject({ canSaveAccount: true, canJoin: false });
    expect(JSON.parse(await f.call('observe') as string).setup).toMatchObject({ accountConfigured: false, usernameRegistration: 'unknown' });
    expect(f.peers).toHaveLength(0);
    await expect(f.panel('save_account', ['bad\nvalue'])).rejects.toThrow('Bot ID');
    await f.panel('create_account');
    const id = process.env[GENERALS_SECRET]!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(join(f.dir, '.env'), 'utf8')).toContain(GENERALS_SECRET + '=' + id);
    await expect(f.panel('save_account', ['another-id'])).rejects.toThrow('已配置');
    expect(JSON.parse(await f.call('set_username', { username: '[Bot] New Player' }) as string))
      .toMatchObject({ sent: 'set_username' });
    expect(JSON.parse(await f.call('observe') as string).setup).toMatchObject({ accountConfigured: true, usernameRegistration: 'requested' });
    expect(await f.status()).toMatchObject({ canSaveAccount: false, canSetUsername: false, canJoin: false });
    await waitFor(() => f.eventsSent().some(p => p[0] === 'set_username'));
    expect(f.eventsSent()).toContainEqual(['set_username', id, '[Bot] New Player']);
    f.send('error_set_username', '');
    await waitFor(async () => (await f.status()).canJoin);
    expect(await f.status()).toMatchObject({ account: '用户名注册已确认', backendCheck: 'ready', modelName: 'fixture' });
    expect(JSON.parse(await f.call('observe') as string).setup).toMatchObject({ usernameRegistration: 'confirmed' });
    expect(JSON.stringify(await f.status())).not.toContain(id);
    await f.panel('join', ['new-player']);
    await expect(f.panel('vote')).rejects.toThrow('大厅确认');
    f.send('queue_update', { isForcing: false });
    await waitFor(async () => (await f.status()).canVote);
    await f.panel('vote');
    await waitFor(() => f.eventsSent().some(p => p[0] === 'set_force_start'));
  });

  it('saves an existing ID while disabled and activates without asking for it again', async () => {
    const f = await assembled(GENERALS_DEFAULTS.agent.pythonExecutable, false);
    await f.panel('save_account', ['saved-fixture-id']);
    expect(f.peers).toHaveLength(0);
    expect((await f.status()).canSaveAccount).toBe(false);
    await f.assembly.activate('generals');
    await waitFor(async () => (await f.status()).canJoin);
    await f.panel('join', ['existing-player']);
    await waitFor(() => f.eventsSent().some(p => p[0] === 'join_private'));
    expect(f.eventsSent()).toContainEqual(['join_private', 'existing-player', 'saved-fixture-id']);
  });

  it('checks a broken Python backend before joining and starts legacy only when selected', async () => {
    const f = await assembled('missing-python-executable-fixture');
    await f.panel('save_account', ['saved-fixture-id']);
    await waitFor(async () => (await f.status()).backendCheck === 'failed');
    expect(await f.status()).toMatchObject({ canJoin: false, canVote: false, canUseLegacy: true });
    await expect(f.panel('join', ['broken-python'])).rejects.toThrow('Python');
    await expect(f.panel('vote')).rejects.toThrow('Python');
    expect(f.eventsSent()).toEqual([]);
    await f.panel('retry_backend');
    await waitFor(async () => (await f.status()).backendCheck === 'failed');
    await f.panel('use_legacy');
    expect(await f.status()).toMatchObject({ backendCheck: 'not-required', canJoin: true, canUseLegacy: false });
    expect(JSON.parse(readFileSync(join(f.dir, 'config.json'), 'utf8')).worlds.generals.agent.backend).toBe('legacy');
    await f.panel('join', ['legacy-room']);
    f.send('queue_update', { isForcing: false });
    await waitFor(async () => (await f.status()).canVote);
    await f.panel('vote');
    await waitFor(() => f.eventsSent().some(p => p[0] === 'set_force_start'));
  });

  it('forwards room-panel admission and vote operations through the engine and clears links after disconnect', async () => {
    const f = await fixture();
    const panel = (method: string, args: unknown[] = []) => f.proxy.webUi().invoke!('room', method, args) as Promise<any>;
    expect(await panel('status')).toMatchObject({ canJoin: true, canVote: false });
    const link = f.cfg.serverUrl.replace('ws:', 'http:').split('/socket.io/')[0] + '/games/panel-fixture';
    await panel('join', [link]);
    expect(await panel('status')).toMatchObject({ phase: 'join-requested', room: 'panel-fixture' });
    await expect(panel('vote')).rejects.toThrow('大厅确认');
    f.send('queue_update', { isForcing: false });
    await waitFor(async () => (await panel('status')).canVote);
    await panel('vote');
    await waitFor(() => f.packets.some(p => p.includes('set_force_start')));
    expect(f.packets.filter(p => p.startsWith('42')).map(p => JSON.parse(p.slice(2))))
      .toEqual([['join_private', 'panel-fixture', 'fixture-private-account'], ['set_force_start', 'panel-fixture', true]]);
    f.peers.at(-1)!.terminate();
    await waitFor(async () => (await panel('status')).phase === 'disconnected');
    expect(await panel('status')).toMatchObject({ roomUrl: null, canJoin: false, canVote: false,
      error: expect.any(String) });
  });

  it('joins, votes and moves without the optional pause hook, then stops autonomous moves through stop_agent', async () => {
    const f = await fixture({ pauseHook: false });
    const requests = () => f.packets.filter((packet) => packet.startsWith('42')).map((packet) => JSON.parse(packet.slice(2)));
    expect(f.proxy.webUi().lamps).toContainEqual(expect.objectContaining({ label: '暂停联动', state: 'offline' }));
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ operatorPauseLinked: false, operatorPaused: false });
    expect(JSON.parse(await f.call('observe') as string).agent).toMatchObject({ operatorPauseLinked: false });
    expect(JSON.parse(await f.call('strategy_brief') as string)).toMatchObject({ operatorPauseLinked: false });
    expect(await f.call('start_agent', { room: 'fixture-room', forceStart: true })).toBeTypeOf('string');
    await waitFor(() => requests().some((packet) => packet[0] === 'join_private'));
    expect(requests()).toContainEqual(['join_private', 'fixture-room', 'fixture-private-account']);
    f.send('queue_update', { players: 2 });
    await waitFor(() => requests().some((packet) => packet[0] === 'set_force_start'));
    expect(requests()).toContainEqual(['set_force_start', 'fixture-room', true]);
    f.send('game_start', { playerIndex: 0, replay_id: 'fixture-replay', teams: [1, 2], options: { modifiers: [] } });
    await waitFor(() => f.events().some((event) => event.type === 'generals.start'));
    f.update(1, [20, 0, 0]);
    await waitFor(() => requests().some((packet) => packet[0] === 'attack'));
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'autonomous', operatorPauseLinked: false, operatorPaused: false });
    expect(await f.call('stop_agent')).toBeTypeOf('string');
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'manual' });
    const attacks = requests().filter((packet) => packet[0] === 'attack').length;
    f.update(2, [21, 0, 0], [0, -1, 1], { attackIndex: 1 });
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view?.turn === 2);
    f.update(3, [22, 0, 0], [0, -1, 1], { attackIndex: 1 });
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view?.turn === 3);
    expect(requests().filter((packet) => packet[0] === 'attack')).toHaveLength(attacks);
  });

  it('preserves declarations and forwards room tools, failures and console state', async () => {
    const f = await fixture();
    const local = new GeneralsWorld(f.cfg, 'fixture-private-account', 'UTC');
    expect(f.proxy.tools().map(({ handler: _handler, ...decl }) => decl)).toEqual(local.tools().map(({ handler: _handler, ...decl }) => decl));
    expect(f.proxy.webUi().promptDocs).toEqual(local.webUi().promptDocs);
    expect(f.proxy.webUi().config).toEqual(local.webUi().config);
    await waitFor(() => Boolean(f.proxy.webUi().links?.length));
    const viewerUrl = f.proxy.webUi().links![0].href;
    expect(await (await fetch(new URL('/api/state', viewerUrl))).json()).toMatchObject({ phase: 'connected', board: null });
    expect(await f.call('attack', { from: 0, to: 1 })).toMatchObject({ failed: true, text: expect.stringContaining('No active map') });
    expect(await f.call('join_private', { room: 'fixture room' })).toContain('fixture%20room');
    f.send('queue_update', { players: 2 });
    await waitFor(() => f.proxy.webUi().badges?.some((badge) => badge.value === '已入房') === true);
    await f.call('set_force_start', { enabled: true });
    await waitFor(() => f.packets.some((packet) => packet.includes('set_force_start')));
    expect(f.packets.filter((packet) => packet.startsWith('42')).map((packet) => JSON.parse(packet.slice(2)))).toEqual([
      ['join_private', 'fixture room', 'fixture-private-account'], ['set_force_start', 'fixture room', true],
    ]);
    expect(f.events().map((event) => event.text).join()).not.toContain('fixture-private-account');
  });

  it('restarts without the optional hook using an unpaused state after the previous host paused it', async () => {
    const f = await fixture({ initialPaused: true });
    expect(await f.call('start_agent', { room: 'fixture-room' })).toMatchObject({ failed: true, text: expect.stringContaining('Operator paused') });
    await f.proxy.stop();
    await f.proxy.start(f.host);
    expect(f.proxy.webUi().lamps).toContainEqual(expect.objectContaining({ label: '暂停联动', state: 'offline' }));
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'manual', operatorPauseLinked: false, operatorPaused: false });
    expect(await f.call('start_agent', { room: 'fixture-room' })).toBeTypeOf('string');
    await waitFor(() => f.packets.some((packet) => packet.startsWith('42') && JSON.parse(packet.slice(2))[0] === 'join_private'));
    f.send('game_start', { playerIndex: 0, replay_id: 'fixture-replay', teams: [1, 2], options: { modifiers: [] } });
    await waitFor(() => f.events().some((event) => event.type === 'generals.start'));
    f.update(1, [20, 0, 0]);
    await waitFor(() => f.packets.some((packet) => packet.startsWith('42') && JSON.parse(packet.slice(2))[0] === 'attack'));
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'autonomous', operatorPaused: false });
  });

  it('links a late host pause callback to an already running agent and resumes its moves', async () => {
    const f = await fixture({ pauseHook: false });
    await f.game();
    expect(await f.call('start_agent')).toBeTypeOf('string');
    f.update(1, [20, 0, 0]);
    await waitFor(() => f.packets.some((packet) => packet.includes('attack')));
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ operatorPauseLinked: false, control: 'autonomous' });

    f.proxy.onOperatorPausedChanged(false);
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ operatorPauseLinked: true, operatorPaused: false, control: 'autonomous' });
    expect(JSON.parse(await f.call('strategy_brief') as string)).toMatchObject({ operatorPauseLinked: true, operatorPaused: false });
    f.proxy.onOperatorPausedChanged(true);
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ operatorPauseLinked: true, operatorPaused: true, control: 'autonomous' });
    expect(f.proxy.webUi().lamps).toContainEqual(expect.objectContaining({ label: '暂停联动', state: 'online' }));
    const attacks = f.packets.filter((packet) => packet.includes('attack')).length;
    f.update(2, [1, 20, 0], [0, 0, 1], { attackIndex: 1 });
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view?.turn === 2);
    expect(f.packets.filter((packet) => packet.includes('attack'))).toHaveLength(attacks);
    expect(JSON.parse(await f.call('observe') as string).agent).toMatchObject({ operatorPauseLinked: true, operatorPaused: true });
    expect(JSON.parse(await f.call('strategy_brief') as string)).toMatchObject({ operatorPauseLinked: true, operatorPaused: true });

    f.proxy.onOperatorPausedChanged(false);
    f.update(3, [2, 21, 0], [0, 0, 1], { attackIndex: 1 });
    await waitFor(() => f.packets.filter((packet) => packet.includes('attack')).length > attacks);
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ operatorPauseLinked: true, operatorPaused: false, control: 'autonomous' });
  });

  it('renders only the latest pending map using facts updated after event creation', async () => {
    const f = await fixture();
    await f.game();
    f.update(1);
    await waitFor(() => f.deferred.length === 1);
    f.update(2, [12, 0, 6]);
    await waitFor(() => f.deferred.length === 2);
    expect(await f.deferred[0].render()).toBeNull();
    const rendered = await f.deferred[1].render();
    expect(typeof rendered).toBe('string');
    expect(JSON.parse(rendered as string)).toMatchObject({ turn: 2 });
    expect(JSON.parse(rendered as string).grid).toContain('p0:12G');
    f.update(3);
    await waitFor(() => f.deferred.length === 3);
    f.send('game_won', {});
    await waitFor(() => f.events().some((event) => event.type === 'generals.result'));
    expect(await f.deferred[2].render()).toBeNull();
  });

  it('keeps calculation read only and forwards manual moves without changing the observed map', async () => {
    const f = await fixture();
    await f.game();
    f.update(1);
    await waitFor(() => f.deferred.length === 1);
    const before = JSON.parse(await f.call('observe') as string);
    const simulation = JSON.parse(await f.call('simulate_moves', { moves: [{ from: 0, to: 1 }] }) as string);
    expect(simulation).toHaveProperty('steps');
    expect(JSON.parse(await f.call('observe') as string)).toEqual(before);
    expect(f.packets.some((packet) => packet.includes('attack'))).toBe(false);
    await f.call('attack', { from: 0, to: 1 });
    await waitFor(() => f.packets.some((packet) => packet.includes('attack')));
    expect(f.packets.filter((packet) => packet.includes('attack')).map((packet) => JSON.parse(packet.slice(2)))).toEqual([['attack', 0, 1, false, 1]]);
    expect(JSON.parse(await f.call('observe') as string).view.armies).toEqual(before.view.armies);
  });

  it('runs autonomous moves without model replies and suspends and resumes across operator pauses', async () => {
    const f = await fixture({ initialPaused: true });
    expect(f.proxy.webUi().lamps).toContainEqual(expect.objectContaining({ label: '暂停联动', state: 'online' }));
    expect(await f.call('join_private', { room: 'fixture-room' })).toMatchObject({ failed: true, text: expect.stringContaining('Operator paused') });
    expect(await f.call('start_agent')).toMatchObject({ failed: true, text: expect.stringContaining('Operator paused') });
    f.proxy.onOperatorPausedChanged(false);
    await f.game();
    await f.call('start_agent');
    f.proxy.onOperatorPausedChanged(true);
    await f.call('agent_status');
    f.update(1, [20, 0, 0]);
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view?.turn === 1);
    const status = JSON.parse(await f.call('agent_status') as string);
    expect(status).toMatchObject({ operatorPauseLinked: true, operatorPaused: true, control: 'autonomous' });
    expect(f.packets.some((packet) => packet.includes('attack'))).toBe(false);
    f.proxy.onOperatorPausedChanged(false);
    await waitFor(async () => JSON.parse(await f.call('agent_status') as string).operatorPaused === false);
    f.update(2, [21, 0, 0]);
    await waitFor(() => f.packets.some((packet) => packet.includes('attack'))).catch(async () => { throw new Error(`S1 did not send: ${String(await f.call('agent_status'))}`); });
    f.proxy.onOperatorPausedChanged(true);
    await f.call('agent_status');
    const attacks = f.packets.filter((packet) => packet.includes('attack')).length;
    f.update(3, [1, 20, 0], [0, 0, 1], { attackIndex: 1 });
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view.turn === 3);
    expect(f.packets.filter((packet) => packet.includes('attack'))).toHaveLength(attacks);
    f.proxy.onOperatorPausedChanged(false);
    await waitFor(async () => JSON.parse(await f.call('agent_status') as string).operatorPaused === false);
    f.update(4, [2, 21, 0], [0, 0, 1], { attackIndex: 1 });
    await waitFor(() => f.packets.filter((packet) => packet.includes('attack')).length > attacks);
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'autonomous', operatorPaused: false });
  });

  it('waits for namespace readiness and closes the engine after startup connection failure', async () => {
    const f = await fixture({ handshake: false, start: false });
    const starting = f.proxy.start(f.host);
    const outcome = starting.then(() => null, (error: unknown) => error);
    await waitFor(() => f.peers.length === 1);
    expect(await f.call('observe')).toMatchObject({ failed: true });
    const child = f.child();
    expect(await outcome).toBeInstanceOf(Error);
    await waitFor(() => child.exitCode !== null || child.signalCode !== null);
    expect(f.peers).toHaveLength(1);
    expect(await f.call('observe')).toMatchObject({ failed: true });
    const status = await f.proxy.webUi().invoke!('room', 'status', []) as any;
    expect(status).toMatchObject({ canJoin: false, phaseLabel: '引擎不可用', error: expect.stringContaining('Connection timed out') });
  });

  it('rejects startup when its engine exits and does not reconnect automatically', async () => {
    const f = await fixture({ handshake: false, start: false });
    const outcome = f.proxy.start(f.host).then(() => null, (error: unknown) => error);
    await waitFor(() => f.peers.length === 1);
    f.child().kill('SIGKILL');
    expect(await outcome).toBeInstanceOf(Error);
    expect(await f.call('observe')).toMatchObject({ failed: true });
    expect(f.peers).toHaveLength(1);
  });

  it('closes the socket and exits when the parent IPC disconnects', async () => {
    const f = await fixture();
    await f.game();
    const child = f.child();
    child.disconnect();
    await waitFor(() => child.exitCode !== null || child.signalCode !== null);
    await waitFor(() => f.peers[0].readyState === 3);
    expect(await f.call('observe')).toMatchObject({ failed: true });
    expect(f.proxy.webUi().lamps?.some((lamp) => lamp.state === 'error')).toBe(true);
    expect(f.peers).toHaveLength(1);
  });

  it('stops the real engine without leaving a socket or child process', async () => {
    const f = await fixture();
    await f.game();
    const child = f.child();
    await f.proxy.stop();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(f.peers[0].readyState).toBe(3);
    expect(await f.call('observe')).toMatchObject({ failed: true });
    expect(f.packets.some((packet) => packet.includes('leave_game'))).toBe(true);
  });

  it('restarts explicitly with a new engine and invalidates callbacks from the stopped game', async () => {
    const f = await fixture();
    await expect(f.proxy.start(f.host)).rejects.toThrow('already started');
    await f.game();
    f.update(1);
    await waitFor(() => f.deferred.length === 1);
    const renderOld = f.deferred[0].render;
    const first = f.child();
    const firstViewerUrl = f.proxy.webUi().links![0].href;
    await Promise.all([f.proxy.stop(), f.proxy.stop()]);
    await f.proxy.start(f.host);
    expect(f.child().pid).not.toBe(first.pid);
    expect(await renderOld()).toBeNull();
    expect(JSON.parse(await f.call('observe') as string)).toMatchObject({ phase: 'connected', room: null, view: null });
    expect(f.peers).toHaveLength(2);
    expect(f.proxy.webUi().links![0].href).toBe(firstViewerUrl);
  });

  it('reuses the original viewer URL after rebuilding the World proxy and reconnects SSE there', async () => {
    const f = await fixture();
    const viewerUrl = f.proxy.webUi().links![0].href;
    const stateUrl = new URL('/api/state', viewerUrl);
    await f.game();
    f.update(1);
    await waitFor(async () => (await (await fetch(stateUrl)).json() as { turn: number }).turn === 1);
    await f.proxy.stop();
    await expect(fetch(stateUrl)).rejects.toThrow();
    const rebuilt = new GeneralsWorldProxy(f.cfg, 'fixture-private-account', 'UTC');
    cleanup.push(async () => { await rebuilt.stop(); });
    await rebuilt.start(f.host);
    expect(rebuilt.webUi().links![0].href).toBe(viewerUrl);
    expect(f.cfg.viewer.port).toBe(GENERALS_DEFAULTS.viewer.port);
    expect(await (await fetch(stateUrl)).json()).toMatchObject({ phase: 'connected', board: null, selected: null, queuedMoves: [] });
    const stream = await fetch(new URL('/stream', viewerUrl));
    const reader = stream.body!.getReader();
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(frame.slice('data: '.length))).toMatchObject({ phase: 'connected', board: null });
    await reader.cancel();
    const other = await fixture();
    expect(other.proxy.webUi().links![0].href).not.toBe(viewerUrl);
    expect(await (await fetch(stateUrl)).json()).toMatchObject({ phase: 'connected' });
  });

  it('honors a newly configured port over the remembered automatic port and keeps gameplay available on a conflict', async () => {
    const f = await fixture();
    await f.proxy.stop();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    f.cfg.viewer = { ...f.cfg.viewer, port: (blocker.address() as AddressInfo).port };
    const rebuilt = new GeneralsWorldProxy(f.cfg, 'fixture-private-account', 'UTC');
    cleanup.push(async () => { await rebuilt.stop(); });
    try {
      await rebuilt.start(f.host);
      expect(rebuilt.webUi().links).toEqual([]);
      expect(rebuilt.webUi().lamps).toContainEqual({ label: '画面', state: 'error', hint: expect.stringContaining('EADDRINUSE') });
      const result = await rebuilt.tools().find((tool) => tool.name === 'generals_observe')!.handler({}, context);
      expect(JSON.parse(result as string)).toMatchObject({ connected: true, phase: 'connected' });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('reports missing account setup without connecting or registering a username', async () => {
    const f = await fixture({ userId: '' });
    expect(JSON.parse(await f.call('observe') as string)).toMatchObject({ connected: false, setup: { accountConfigured: false } });
    expect(await f.call('set_username', { username: '[Bot] Fixture' }))
      .toMatchObject({ failed: true, text: expect.stringContaining(GENERALS_SECRET) });
    expect(f.peers).toHaveLength(0);
    expect(f.proxy.webUi().lamps?.[0]).toMatchObject({ state: 'offline' });
  });

  it('round trips strategy intents, rejection and clearing through the engine IPC', async () => {
    const f = await fixture();
    await f.game();
    f.update(10, [20, 0, 1]);
    await waitFor(async () => JSON.parse(await f.call('observe') as string).view?.turn === 10);
    await f.call('start_agent');
    const current = JSON.parse(await f.call('agent_status') as string);
    const intent = { gameId: current.gameId, controlEpoch: current.controlEpoch, revision: 1,
      basedOnTurn: current.observedTurn, expiresTurn: current.observedTurn + 20,
      goal: { kind: 'expand' }, constraints: {} };
    expect(await f.call('set_intent', intent)).toBeTypeOf('string');
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ activeIntentRevision: intent.revision,
      intent: { active: intent } });
    expect(f.packets.some((packet) => packet.includes('attack'))).toBe(false);
    expect(await f.call('set_intent', intent)).toMatchObject({ failed: true });
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ activeIntentRevision: intent.revision });
    const brief = JSON.parse(await f.call('strategy_brief') as string);
    expect(JSON.stringify(brief)).not.toContain('"grid"');
    expect(await f.call('clear_intent', { gameId: intent.gameId, controlEpoch: intent.controlEpoch, revision: intent.revision + 1 })).toBeTypeOf('string');
    expect(JSON.parse(await f.call('agent_status') as string)).toMatchObject({ control: 'autonomous', activeIntentRevision: null,
      intent: { active: null, status: 'cancelled' } });
    f.update(11, [20, 0, 1]);
    await waitFor(() => f.packets.some((packet) => packet.includes('attack')));
  });
});
