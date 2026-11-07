import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseTimingConfig } from '../../scripts/llm-suite/timing-config.ts';
import { operationalPercentile } from '../../scripts/llm-suite/timing-statistics.ts';
import { runTimingBenchmark } from '../../scripts/llm-suite/timing-runner.ts';
import { runCase } from '../../scripts/llm-suite/runner.ts';
import { parseConfig } from '../../scripts/llm-suite/config.ts';
import { timingScenario } from '../../scripts/llm-suite/timing-scenarios.ts';
import { GENERALS_EVALUATION_DEFAULTS } from '../../src/evaluation-config.ts';
import type { ModelClient, Message, Reply } from '../../scripts/llm-suite/provider.ts';
import { createScriptedModel } from '../../scripts/llm-suite/scripted.ts';
import { FfaArena } from '../agent/ffa-arena.ts';
import { timingMain } from '../../scripts/eval-timing.ts';

const text: Reply = { message: { role: 'assistant', content: '保持当前任务。' }, usage: { inputTokens: 1, outputTokens: 1 } };
const proposal = (messages: Message[]): Reply => {
  const brief = JSON.parse(messages.find(message => message.role === 'user')!.content!);
  return { ...text, message: { role: 'assistant', tool_calls: [{ id: 'write', type: 'function', function: {
    name: 'generals_set_intent', arguments: JSON.stringify({ gameId: brief.gameId, controlEpoch: brief.controlEpoch,
      revision: brief.intent.lastRevision + 1, basedOnTurn: brief.turn, expiresTurn: brief.turn + 200,
      goal: { kind: 'expand' }, constraints: {} }),
  } }] } };
};
const settings = parseConfig({ requestTimeoutMs: 200, cycleTimeoutMs: 25, snapshotTurns: 0, maxModelCalls: 6 });

describe('model timing calibration', () => {
  it('does not reveal malformed deployment JSON fragments in CLI errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generals-timing-json-'));
    try {
      const file = join(dir, 'invalid.json'); writeFileSync(file, '{"secret":fixture-secret}');
      await expect(timingMain(['--config', file, '--out', join(dir, 'out')])).rejects.toThrow('Cannot read timing configuration JSON.');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('distinguishes submitted moves skipped after elimination from executed actions', () => {
    const arena = new FfaArena(3, 3, [0, 8, 6]);
    arena.cells[0].armies = 20;
    Object.assign(arena.cells[1], { owner: 1, armies: 100 });
    Object.assign(arena.cells[3], { owner: 0, armies: 20 });
    arena.step([{ from: 3, to: 4, half: false }, { from: 1, to: 0, half: false }, null], [1, 0, 2]);
    expect(arena.alive[0]).toBe(false);
    expect(arena.invalidMoves[0]).toBe(0);
    expect(arena.contestedMoves[0]).toBe(0);
    expect(arena.lastExecutedMoves).toEqual([false, true, false]);
  });
  it('keeps failed and censored attempts in operational quantile denominators', () => {
    const values = [{ durationMs: 10, completed: true }, { durationMs: 20, completed: true }, { durationMs: 5, completed: false }];
    expect(operationalPercentile(values, 0.5)).toBe(20);
    expect(operationalPercentile(values, 0.95)).toBeNull();
    expect(operationalPercentile([], 0.5)).toBeNull();
  });

  it('reads World evaluation settings with explicit experiment overrides and rejects secret values in model configs', () => {
    const config = parseTimingConfig({ limits: { cycleTimeoutMs: 70 } }, { worlds: { generals: { evaluation: { requestTimeoutMs: 50 } } } });
    expect(config.limits).toEqual({ ...GENERALS_EVALUATION_DEFAULTS, requestTimeoutMs: 50, cycleTimeoutMs: 70 });
    expect(() => parseTimingConfig({ limits: false })).toThrow();
    expect(() => parseTimingConfig({ s1: { maxTurns: 2 } })).toThrow('Unknown S1 setting');
    expect(parseTimingConfig({ s1: { allowTaskReinforcement: false, persistTaskTransport: true } }).s1)
      .toMatchObject({ allowTaskReinforcement: false, persistTaskTransport: true });
    expect(() => parseTimingConfig({ s1: { persistTaskTransport: 'false' } })).toThrow('Invalid suite config');
    expect(() => parseTimingConfig({ mode: 'llm', models: [{ id: 'fixture', model: 'fixture', protocol: 'chat_completions',
      baseUrl: 'https://endpoint.example/v1', maxOutputTokens: 100, apiKey: 'fixture-secret' }] })).toThrow();
  });

  it('cancels a whole tool cycle across otherwise timely individual requests', async () => {
    const model: ModelClient = { async complete() {
      await delay(15);
      return { ...text, message: { role: 'assistant', tool_calls: [{ id: 'read', type: 'function',
        function: { name: 'generals_strategy_brief', arguments: '{}' } }] } };
    } };
    const result = await runCase({ scenario: timingScenario('hold', 'duel'), kind: 'snapshot', variant: 'llm',
      repetition: 1, gameId: 'whole-cycle', config: settings, prompt: '', model });
    expect(result.cycles[0].outcome).toBe('cycle_timeout');
    expect(result.timeouts).toBe(1);
    expect(result.cycles[0].firstAcceptedMs).toBeNull();
    expect(result.finalIntent.active?.revision).toBe(1);
  });

  it('rejects a late complete tool reply even when a model ignores cancellation', async () => {
    const result = await runCase({ scenario: timingScenario('hold', 'duel'), kind: 'snapshot', variant: 'llm',
      repetition: 1, gameId: 'late-write', config: settings, prompt: '', model: { async complete(messages) {
        await delay(55); return proposal(messages);
      } } });
    await delay(60);
    expect(result.acceptedIntents).toBe(0);
    expect(result.finalIntent.active?.revision).toBe(1);
    expect(result.cycles[0].outcome).toBe('cycle_timeout');
  });

  it('keeps S1 moving without overlapping requests that ignore timeout cancellation', async () => {
    let active = 0, peak = 0;
    const result = await runCase({ scenario: timingScenario('expand', 'duel'), kind: 'game', variant: 'llm',
      repetition: 1, gameId: 'realtime', config: { ...settings, tickMs: 2, maxTurns: 50, reportIntervalTurns: 1,
        minReportTurns: 1, maxModelCalls: 3, requestTimeoutMs: 5 }, prompt: '', model: { async complete() {
        active++; peak = Math.max(peak, active);
        try { await delay(20); return text; } finally { active--; }
      } } });
    expect(result.cycles.length).toBeGreaterThan(1);
    expect(result.s1Moves).toBeGreaterThan(0);
    expect(peak).toBe(1);
  });

  it.each(['s1-old', 's1-new', 'city-half-1'] as const)('runs the actual %s backend and closes its resources', async s1Backend => {
    const events: Array<Record<string, unknown>> = [];
    const result = await runCase({ scenario: timingScenario('expand', 'duel'), kind: 'snapshot', variant: 'scripted',
      repetition: 1, gameId: s1Backend, config: parseConfig({ s1Backend, snapshotTurns: 2, maxModelCalls: 3 }),
      prompt: '', model: createScriptedModel(), log: event => events.push(event) });
    expect(result.invalidMoves).toBe(0);
    expect(result.elapsedTurns).toBe(2);
    const report = events.find(event => event.kind === 'report')!.brief as { backend: string };
    expect(report.backend).toBe(s1Backend === 'city-half-1' ? 'city-half-1' : 'legacy');
  });

  it('runs multiple profiles in paired rotation, freezes settings and refuses an existing output directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generals-timing-')), order: string[] = [];
    const models = ['alpha', 'beta'].map(id => ({ id, model: 'fixture-strategist', protocol: 'chat_completions',
      baseUrl: 'https://endpoint.example/v1', maxOutputTokens: 100 }));
    const config = parseTimingConfig({ mode: 'llm', models, backends: ['legacy'], formats: ['duel'], situations: ['hold', 'city'],
      calibrationRepetitions: 1, minimumCalibrationCycles: 1, requestBudget: 16 });
    try {
      const summary = await runTimingBenchmark({ config, outDir: dir, stage: 'calibrate', modelFactory(profile) {
        return { async complete() { order.push(profile.id); return text; } };
      } });
      expect(order).toEqual(['alpha', 'beta', 'beta', 'alpha']);
      expect(summary.requestAttempts).toBe(4);
      expect(summary.rows).toHaveLength(4);
      expect(summary.calibrations.alpha.recommendations).not.toBeNull();
      expect(config.models.map(profile => profile.id)).toEqual(['alpha', 'beta']);
      expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).config.models).toEqual(models);
      await expect(runTimingBenchmark({ config, outDir: dir, stage: 'calibrate', modelFactory: () => createScriptedModel() })).rejects.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs realtime deadline and interval sweeps with an independent S1 control', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generals-timing-sweep-'));
    try {
      const config = parseTimingConfig({ backends: ['legacy'], formats: ['duel'], situations: ['city'],
        calibrationRepetitions: 1, minimumCalibrationCycles: 1, validationTurns: 10, tickMs: 2, requestBudget: 100,
        s1: { maxSearchNodes: 100, decisionBudgetMs: 100 } });
      const summary = await runTimingBenchmark({ config, outDir: dir });
      expect(summary.rows.some(row => row.policy === 'original' && row.stage === 'validation')).toBe(true);
      expect(summary.rows.some(row => row.policy.startsWith('deadline-'))).toBe(true);
      expect(summary.rows.some(row => row.policy.startsWith('interval-'))).toBe(true);
      expect(summary.rows.find(row => row.policy === 's1-only')?.result.modelCalls).toBe(0);
      expect(summary.rows.every(row => row.result.invalidMoves === 0)).toBe(true);
      expect(readFileSync(join(dir, 'report.md'), 'utf8')).toContain('任务/自主/抢占动作');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not keep calling an unauthorized model while other profiles continue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generals-timing-auth-'));
    try {
      const config = parseTimingConfig({ mode: 'llm', models: ['blocked', 'working'].map(id => ({ id,
        model: 'fixture', baseUrl: 'https://endpoint.example/v1', protocol: 'chat_completions', maxOutputTokens: 100 })),
        backends: ['legacy'], formats: ['duel'], situations: ['hold', 'city'], calibrationRepetitions: 2 });
      let blockedCalls = 0;
      const summary = await runTimingBenchmark({ config, outDir: dir, stage: 'calibrate', modelFactory(profile) {
        return { async complete() {
          if (profile.id === 'blocked') { blockedCalls++; throw new Error('Model request failed (HTTP 401).'); }
          return text;
        } };
      } });
      expect(blockedCalls).toBe(1);
      expect(summary.disabledProfiles.blocked).toBe('HTTP 401');
      expect(summary.rows.filter(row => row.model === 'working')).toHaveLength(4);
      expect(summary.recordedCalibrationCases).toBeLessThan(summary.plannedCalibrationCases);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
