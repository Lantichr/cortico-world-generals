import { parseEvaluationConfig, type GeneralsEvaluationConfig } from '../../src/evaluation-config.ts';
import { parseConfig, SUITE_DEFAULTS, type SuiteConfig, type SuiteModelConfig } from './config.ts';
import { TIMING_SITUATIONS } from './timing-scenarios.ts';

export interface TimingConfig {
  mode: 'scripted' | 'llm';
  models: Array<SuiteModelConfig & { id: string }>;
  backends: Array<SuiteConfig['s1Backend']>;
  formats: Array<'duel' | 'ffa'>;
  situations: Array<typeof TIMING_SITUATIONS[number]>;
  calibrationRepetitions: number;
  validationRepetitions: number;
  minimumCalibrationCycles: number;
  requestBudget: number;
  validationTurns: number;
  tickMs: number;
  injectedDelaysMs: number[];
  limits: GeneralsEvaluationConfig;
  s1: Pick<SuiteConfig, 'decisionBudgetMs' | 'maxSearchNodes' | 'pythonExecutable' | 'pythonTimeoutMs'
    | 'allowTaskReinforcement' | 'persistTaskTransport'>;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function parseTimingConfig(input: unknown, world?: unknown): TimingConfig {
  if (!record(input)) throw new Error('Timing config must be an object');
  const allowed = ['mode', 'models', 'backends', 'formats', 'situations', 'calibrationRepetitions', 'validationRepetitions',
    'minimumCalibrationCycles', 'requestBudget', 'validationTurns', 'tickMs', 'injectedDelaysMs', 'limits', 's1'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new Error(`Unknown timing configuration: ${key}`);
  for (const key of ['limits', 's1']) if (input[key] !== undefined && !record(input[key])) throw new Error(`Invalid timing setting: ${key}`);
  if (record(input.s1)) for (const key of Object.keys(input.s1))
    if (!['decisionBudgetMs', 'maxSearchNodes', 'pythonExecutable', 'pythonTimeoutMs',
      'allowTaskReinforcement', 'persistTaskTransport'].includes(key)) throw new Error(`Unknown S1 setting: ${key}`);
  let worldLimits: unknown = {};
  if (world !== undefined) {
    if (!record(world) || !record(world.worlds) || !record(world.worlds.generals)) throw new Error('World config must contain worlds.generals');
    worldLimits = world.worlds.generals.evaluation ?? {};
  }
  const config: TimingConfig = {
    mode: 'scripted', models: [], backends: ['s1-old', 'city-half-1'], formats: ['duel', 'ffa'], situations: [...TIMING_SITUATIONS],
    calibrationRepetitions: 3, validationRepetitions: 1, minimumCalibrationCycles: 32,
    requestBudget: 2000, validationTurns: 240, tickMs: 500, injectedDelaysMs: [],
    ...input, limits: parseEvaluationConfig({ ...parseEvaluationConfig(worldLimits), ...(record(input.limits) ? input.limits : {}) }),
    s1: { decisionBudgetMs: 50, maxSearchNodes: 4000, pythonExecutable: 'python', pythonTimeoutMs: 5000,
      allowTaskReinforcement: SUITE_DEFAULTS.allowTaskReinforcement,
      persistTaskTransport: SUITE_DEFAULTS.persistTaskTransport, ...(record(input.s1) ? input.s1 : {}) },
  } as TimingConfig;
  if (!['scripted', 'llm'].includes(config.mode)) throw new Error('Invalid timing mode');
  for (const [key, max] of Object.entries({ calibrationRepetitions: 100, validationRepetitions: 100, minimumCalibrationCycles: 10_000,
    requestBudget: 100_000, validationTurns: 100_000, tickMs: 10_000 })) {
    const value = config[key as keyof TimingConfig];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid timing setting: ${key}`);
  }
  for (const [key, choices] of Object.entries({ backends: ['legacy', 's1-old', 's1-new', 'city-half-1'], formats: ['duel', 'ffa'], situations: TIMING_SITUATIONS })) {
    const values = config[key as 'backends' | 'formats' | 'situations'];
    if (!Array.isArray(values) || !values.length || new Set(values).size !== values.length || values.some(value => !choices.includes(value as never)))
      throw new Error(`Invalid timing setting: ${key}`);
  }
  if (!Array.isArray(config.injectedDelaysMs) || config.injectedDelaysMs.some(value => !Number.isSafeInteger(value) || value < 0 || value > 300_000))
    throw new Error('Invalid injected delays');
  if (!Array.isArray(config.models) || config.mode === 'llm' && !config.models.length) throw new Error('LLM timing requires model profiles');
  const ids = new Set<string>();
  for (const entry of config.models) {
    if (!record(entry) || typeof entry.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(entry.id) || ids.has(entry.id)) throw new Error('Invalid or duplicate model profile id');
    ids.add(entry.id);
    const { id: _, ...model } = entry;
    parseConfig({ model, ...config.s1 });
  }
  parseConfig({ ...config.s1 });
  return config;
}
