import { describe, expect, it } from 'vitest';
import { GENERALS_DEFAULTS } from '../src/config.ts';
import { GeneralsWorld } from '../src/world.ts';
import { GeneralsState } from '../src/state.ts';
import { createSimulationBoard } from '../src/simulation.ts';

function state(swamps = [1], modifiers: unknown[] = [0], terrain = [0, -5, 1], options: Record<string, unknown> = {}): GeneralsState {
  const value = new GeneralsState(0, {
    usernames: ['a', 'b'], playerColors: [0, 1], teams: [0, 1], swamps,
    options: { modifiers, ...options },
  });
  const armies = [10, 0, 10];
  value.update({ turn: 10, map_diff: [0, 8, 3, 1, ...armies, ...terrain],
    cities_diff: [0, 0], generals: [0, 2],
    scores: [{ i: 0, total: 10, tiles: 1, dead: false }, { i: 1, total: 10, tiles: 1, dead: false }] });
  return value;
}

describe('city-half rule metadata gates', () => {
  it('allows Leapfrog alone', () => {
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = state([], [0], [0, -1, 1]);
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).not.toThrow();
  });

  it('allows swamp and Lookout terrain without a modifier', () => {
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = state([1], [], [0, -5, 1]);
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).not.toThrow();
  });

  it('rejects a modifier combined with special terrain', () => {
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = state([1], [0], [0, -5, 1]);
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/combining/);
  });

  it('keeps simulation tools strict for special terrain', () => {
    expect(() => createSimulationBoard(state([1], [], [0, -5, 1]))).toThrow(/Simulation supports|does not support|swamps|lookout/i);
  });

  it('rejects a modifier combined with fogged building metadata', () => {
    const value = state([], [0], [0, -1, 1]);
    value.start.lookouts = [2];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/combining/);
  });

  it('allows fogged building metadata without a modifier', () => {
    const value = state([], [], [0, -1, 1]);
    value.start.observatories = [2];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).not.toThrow();
  });

  it('allows desert metadata without a modifier', () => {
    const value = state([], [], [0, -1, 1]);
    value.start.deserts = [2];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).not.toThrow();
  });

  it('rejects desert metadata combined with a modifier', () => {
    const value = state([], [0], [0, -1, 1]);
    value.start.deserts = [2];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/combining/);
  });

  it('rejects an illegal desert index', () => {
    const value = state([], [], [0, -1, 1]);
    value.start.deserts = [99];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/Invalid desert/);
  });

  it('keeps the strict simulation desert rejection', () => {
    const value = state([], [], [0, -1, 1]);
    value.start.deserts = [2];
    expect(() => createSimulationBoard(value)).toThrow(/deserts/i);
  });

  it('keeps the legacy World desert rejection', () => {
    const value = state([], [], [0, -1, 1]);
    value.start.deserts = [2];
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS, agent: { ...GENERALS_DEFAULTS.agent, backend: 'legacy' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/deserts/i);
  });

  it('rejects an unsupported modifier combination under city-half', () => {
    const value = state([], [7], [0, -1, 1]);
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = value;
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/city-half-1 supports/);
  });

  it('rejects malformed modifier metadata instead of filtering it', () => {
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = state([], ['0'], [0, -1, 1]);
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/Invalid modifier/);
  });

  it('retains the old custom-map and chess-clock rejections', () => {
    const world = new GeneralsWorld({ ...GENERALS_DEFAULTS,
      agent: { ...GENERALS_DEFAULTS.agent, backend: 'city-half-1' } }, 'test-user', 'UTC');
    (world as unknown as { state: GeneralsState }).state = state([], [], [0, -1, 1], { map: 'custom' });
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/custom maps/);
    (world as unknown as { state: GeneralsState }).state = state([], [], [0, -1, 1], { chessClock: {} });
    expect(() => (world as unknown as { assertAgentRules(): void }).assertAgentRules()).toThrow(/chess clocks/);
  });
});
