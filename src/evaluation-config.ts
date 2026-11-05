/** Independent evaluation limits. These values do not cancel the Persona's model requests. */
export interface GeneralsEvaluationConfig {
  requestTimeoutMs: number;
  cycleTimeoutMs: number;
  reportIntervalMs: number;
  minReportIntervalMs: number;
  maxToolRounds: number;
  maxToolCalls: number;
  maxContextChars: number;
}

export const GENERALS_EVALUATION_DEFAULTS: GeneralsEvaluationConfig = {
  requestTimeoutMs: 120_000, cycleTimeoutMs: 180_000, reportIntervalMs: 10_000,
  minReportIntervalMs: 2000, maxToolRounds: 6, maxToolCalls: 24, maxContextChars: 120_000,
};

export const GENERALS_EVALUATION_LIMITS: Record<keyof GeneralsEvaluationConfig, readonly [number, number]> = {
  requestTimeoutMs: [1, 300_000], cycleTimeoutMs: [1, 600_000], reportIntervalMs: [1, 300_000],
  minReportIntervalMs: [1, 300_000], maxToolRounds: [1, 32], maxToolCalls: [1, 128], maxContextChars: [1000, 2_000_000],
};

export function parseEvaluationConfig(input: unknown = {}): GeneralsEvaluationConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid evaluation configuration');
  const values = input as Record<string, unknown>;
  for (const key of Object.keys(values)) if (!Object.hasOwn(GENERALS_EVALUATION_DEFAULTS, key)) throw new Error(`Unknown evaluation setting: ${key}`);
  const result = { ...GENERALS_EVALUATION_DEFAULTS, ...values } as GeneralsEvaluationConfig;
  for (const [key, [min, max]] of Object.entries(GENERALS_EVALUATION_LIMITS)) {
    const value = result[key as keyof GeneralsEvaluationConfig];
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid evaluation setting: ${key}`);
  }
  return result;
}
