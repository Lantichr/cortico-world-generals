import { describe, expect, it } from 'vitest';
import { GENERALS } from '../src/definition.ts';
import { GENERALS_CONFIG_GROUPS } from '../src/config.ts';
import { GENERALS_EVALUATION_DEFAULTS, parseEvaluationConfig } from '../src/evaluation-config.ts';

describe('World evaluation settings', () => {
  it('declares every evaluator setting in the World schema and isolates deployment defaults', () => {
    const first = GENERALS.defaults(), second = GENERALS.defaults();
    first.evaluation!.cycleTimeoutMs++;
    expect(second.evaluation).toEqual(GENERALS_EVALUATION_DEFAULTS);
    const properties = GENERALS_CONFIG_GROUPS.find((group) => group.id === 'world:generals:evaluation')!.schema.properties;
    for (const key of Object.keys(GENERALS_EVALUATION_DEFAULTS)) {
      const property = properties[`worlds.generals.evaluation.${key}`] as { description: string };
      expect(property).toBeDefined();
      expect(property.description).toContain('不限制 Persona');
    }
    expect(parseEvaluationConfig()).toEqual(GENERALS_EVALUATION_DEFAULTS);
    expect(() => parseEvaluationConfig({ cycleTimeoutMs: 0 })).toThrow();
    expect(() => parseEvaluationConfig({ apiKey: 'fixture' })).toThrow();
  });
});
