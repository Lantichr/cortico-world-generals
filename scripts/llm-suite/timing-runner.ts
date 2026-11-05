import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parseConfig, type SuiteModelConfig } from './config.ts';
import { createHttpModel, type ModelClient } from './provider.ts';
import { createScriptedModel } from './scripted.ts';
import { runCase, type CaseResult, type SuiteLog } from './runner.ts';
import { timingScenario } from './timing-scenarios.ts';
import { summarizeTiming, type TimingSample } from './timing-statistics.ts';
import { suitePrompt } from './prompt.ts';
import type { TimingConfig } from './timing-config.ts';
import type { GeneralsEvaluationConfig } from '../../src/evaluation-config.ts';

interface TimingRow { model: string; backend: string; format: string; stage: string; policy: string; repetition: number; result: CaseResult;
  task: { outcome: 'passed' | 'failed' | 'censored' | 'diagnostic'; homeSurvived: boolean; observedChecks: number } }
type RequestRow = TimingSample & { category: string };

export async function runTimingBenchmark(options: { config: TimingConfig; outDir: string; stage?: 'calibrate' | 'all';
  modelFactory?: (profile: SuiteModelConfig & { id: string }) => ModelClient; log?: SuiteLog;
  provenance?: Record<string, unknown> }) {
  const { config, outDir } = options, prompt = suitePrompt(), runId = randomUUID();
  const profiles = config.mode === 'llm' ? config.models : [{ id: 'scripted' }];
  const clients = profiles.map(profile => {
    if (config.mode === 'scripted') return createScriptedModel();
    const typed = profile as SuiteModelConfig & { id: string };
    if (options.modelFactory) return options.modelFactory(typed);
    const apiKey = typed.apiKeyEnv ? process.env[typed.apiKeyEnv] : undefined;
    if (typed.apiKeyEnv && !apiKey) throw new Error(`Missing credential environment variable: ${typed.apiKeyEnv}`);
    return createHttpModel({ ...typed, apiKey });
  });
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, 'events.jsonl'); writeFileSync(file, '', { flag: 'wx' });
  const manifest = { schemaVersion: 1, runId, config, prompt, provenance: options.provenance ?? {},
    startedAt: new Date().toISOString(), clock: 'frozen_calibration_then_realtime_without_catchup',
    rule: 'one_inflight_cycle_per_seat;no_automatic_intent_renewal;late_results_not_applied' };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const rows: TimingRow[] = [], requests = new Map<string, RequestRow[]>(), calibrations: Record<string, ReturnType<typeof summarizeTiming>> = Object.create(null);
  const disabledProfiles: Record<string, string> = Object.create(null);
  let used = 0, delayIndex = 0;
  const emit: SuiteLog = event => { appendFileSync(file, JSON.stringify(event) + '\n'); options.log?.(event); };
  const wrapped = clients.map((client, index) => ({ async complete(messages, tools, signal, context) {
    if (used >= config.requestBudget) throw new Error('Timing request budget exhausted');
    used++;
    // A scripted reply is computed from request-time facts, then delivered after the sampled delay.
    if (config.mode === 'scripted' && config.injectedDelaysMs.length) {
      const reply = await client.complete(messages, tools, signal, context);
      await delay(config.injectedDelaysMs[delayIndex++ % config.injectedDelaysMs.length], undefined, { signal });
      return reply;
    }
    try { return await client.complete(messages, tools, signal, context); }
    catch (error) {
      const code = error instanceof Error ? error.message.match(/^Model request failed \(HTTP (400|401|403|404)\)\.$/)?.[1] : undefined;
      if (code) disabledProfiles[profiles[index].id] = `HTTP ${code}`;
      throw error;
    }
  } } satisfies ModelClient));

  const run = async (profileIndex: number, backend: TimingConfig['backends'][number], format: 'duel' | 'ffa',
    situation: TimingConfig['situations'][number], repetition: number, stage: string, policy: string,
    limits: GeneralsEvaluationConfig, baseline = false): Promise<boolean> => {
    if (!baseline && (used >= config.requestBudget || disabledProfiles[profiles[profileIndex].id])) return false;
    const model = profiles[profileIndex].id, scenario = timingScenario(situation, format);
    const modelProfile = config.mode === 'llm' ? config.models[profileIndex] : undefined;
    const modelOptions = modelProfile ? (({ id: _, ...rest }) => rest)(modelProfile) : undefined;
    const settings = parseConfig({ ...config.s1, mode: config.mode, s1Backend: backend,
      timing: stage === 'calibration' ? 'paused' : 'realtime', tickMs: config.tickMs,
      maxTurns: config.validationTurns, snapshotTurns: 0,
      requestTimeoutMs: limits.requestTimeoutMs, cycleTimeoutMs: limits.cycleTimeoutMs,
      reportIntervalTurns: Math.ceil(limits.reportIntervalMs / config.tickMs),
      minReportTurns: Math.ceil(limits.minReportIntervalMs / config.tickMs),
      maxToolRounds: limits.maxToolRounds, maxToolCalls: limits.maxToolCalls, maxContextChars: limits.maxContextChars,
      maxModelCalls: Math.max(1, Math.min(1000, config.requestBudget - used)),
      ...(modelOptions ? { model: modelOptions } : {}) });
    const requestRows = requests.get(model) ?? []; requests.set(model, requestRows);
    let homeSurvived = true, cityCaptured = false, generalCaptured = false, held = true, observedChecks = 0;
    const result = await runCase({ scenario, kind: stage === 'calibration' ? 'snapshot' : 'game',
      variant: baseline ? 's1' : config.mode, repetition, gameId: `${runId}/${rows.length}`, config: settings,
      prepareS1: true,
      modelAvailable: () => !disabledProfiles[model],
      prompt, ...(baseline ? {} : { model: wrapped[profileIndex] }), log(event) {
        if (event.kind === 'arena_applied') {
          const cells = event.cells as Array<{ owner: number | null; armies: number }>, alive = event.alive as boolean[];
          homeSurvived &&= alive[0];
          cityCaptured ||= cells[16].owner === 0;
          generalCaptured ||= !alive[1];
          if ((event.turn as number) >= 131) { observedChecks++; held &&= cells[1].owner === 0 && cells[1].armies >= 40; }
        }
        if (stage === 'calibration' && event.kind === 'model_reply') {
          const reply = event.reply as { message: { tool_calls?: Array<{ function: { name: string } }> } };
          const calls = reply.message.tool_calls ?? [];
          requestRows.push({ durationMs: event.latencyMs as number, completed: true,
            category: calls.some(call => ['generals_set_intent', 'generals_clear_intent'].includes(call.function.name)) ? 'intent' : calls.length ? 'query' : 'no_tool' });
        } else if (stage === 'calibration' && event.kind === 'model_error') requestRows.push({ durationMs: event.latencyMs as number,
          completed: false, category: 'incomplete' });
        emit({ ...event, modelProfile: model, backend, format, stage, policy });
      } });
    const endedEarly = result.elapsedTurns < config.validationTurns;
    const taskOutcome = stage === 'calibration' || !['defend', 'sustained', 'city', 'general'].includes(situation) ? 'diagnostic'
      : !homeSurvived ? 'failed'
        : situation === 'city' ? cityCaptured ? 'passed' : 'failed'
          : situation === 'general' ? generalCaptured ? 'passed' : 'failed'
            : endedEarly ? 'censored' : situation === 'sustained' ? observedChecks > 0 && held ? 'passed' : 'failed' : 'passed';
    rows.push({ model, backend, format, stage, policy, repetition, result, task: { outcome: taskOutcome, homeSurvived, observedChecks } });
    writeSummary(); emit({ kind: 'timing_case_end', model, backend, format, stage, policy, result });
    return true;
  };

  function writeSummary() {
    const groups = new Map<string, TimingRow[]>();
    for (const row of rows.filter(row => row.stage === 'validation')) {
      const key = `${row.model}/${row.backend}/${row.format}/${row.policy}`;
      groups.set(key, [...groups.get(key) ?? [], row]);
    }
    const policies = Object.fromEntries([...groups].map(([key, group]) => {
      const sum = (field: keyof CaseResult) => group.reduce((total, row) => total + (typeof row.result[field] === 'number' ? row.result[field] as number : 0), 0);
      const wallMs = sum('wallMs');
      return [key, { cases: group.length, passed: group.filter(row => row.task.outcome === 'passed').length,
        failed: group.filter(row => row.task.outcome === 'failed').length, censored: group.filter(row => row.task.outcome === 'censored').length,
        diagnostic: group.filter(row => row.task.outcome === 'diagnostic').length,
        requests: sum('modelCalls'), requestsPerMinute: wallMs ? sum('modelCalls') * 60_000 / wallMs : null,
        inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), timeouts: sum('timeouts'),
        acceptedIntents: sum('acceptedIntents'), rejectedIntents: sum('rejectedIntents'),
        intentMoves: sum('intentMoves'), autonomousMoves: sum('autonomousMoves'), preemptedMoves: sum('preemptedMoves'),
        invalidMoves: sum('invalidMoves'), acceptedFactAgeTurns: group.flatMap(row => row.result.acceptedFactAgeTurns),
        eventToCycleStartTurns: group.flatMap(row => row.result.eventToCycleStartTurns) }];
    }));
    const summary = { schemaVersion: 1, runId, requestAttempts: used, requestBudget: config.requestBudget,
      budgetExhausted: used >= config.requestBudget, disabledProfiles, calibrations, policies, rows,
      plannedCalibrationCases: profiles.length * config.backends.length * config.formats.length * config.situations.length * config.calibrationRepetitions,
      recordedCalibrationCases: rows.filter(row => row.stage === 'calibration').length,
      validationSkipped: profiles.filter(profile => calibrations[profile.id] && !calibrations[profile.id].recommendations).map(profile => profile.id),
      interpretation: 'candidates_only;validation_is_not_automatic_promotion;missing_or_cancelled_is_not_zero_latency' };
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
    return summary;
  }

  // Rotate model order between matched positions instead of exhausting one vendor before the next.
  let block = 0;
  for (let repetition = 1; repetition <= config.calibrationRepetitions; repetition++)
    for (const backend of config.backends) for (const format of config.formats) for (const situation of config.situations) {
      for (let offset = 0; offset < profiles.length; offset++) {
        const index = (block + offset) % profiles.length;
        await run(index, backend, format, situation, repetition, 'calibration', 'original', config.limits);
      }
      block++;
    }
  for (const profile of profiles) calibrations[profile.id] = summarizeTiming(rows.filter(row => row.model === profile.id && row.stage === 'calibration')
    .map(row => row.result), requests.get(profile.id) ?? [], config.minimumCalibrationCycles);
  writeSummary();

  if (options.stage !== 'calibrate') for (let repetition = 1; repetition <= config.validationRepetitions; repetition++)
    for (const backend of config.backends) for (const format of config.formats) for (const situation of config.situations) {
      for (let index = 0; index < profiles.length; index++) {
        const recommendation = calibrations[profiles[index].id].recommendations;
        if (!recommendation) continue;
        const seen = new Set<string>();
        const policies = [
          { id: 'original', limits: config.limits },
          ...recommendation.cycleTimeoutCandidatesMs.map((cycleTimeoutMs, i) => ({ id: `deadline-${i}`, limits: {
            ...config.limits, requestTimeoutMs: recommendation.requestTimeoutMs, cycleTimeoutMs } })),
          ...recommendation.reportIntervalCandidatesMs.map((reportIntervalMs, i) => ({ id: `interval-${i}`, limits: {
            ...config.limits, requestTimeoutMs: recommendation.requestTimeoutMs,
            cycleTimeoutMs: recommendation.cycleTimeoutCandidatesMs[1], reportIntervalMs,
            minReportIntervalMs: recommendation.minReportIntervalMs } })),
        ].filter(policy => { const key = JSON.stringify(policy.limits); if (seen.has(key)) return false; seen.add(key); return true; });
        // Every setting gets the same initial position; rotate which setting runs first.
        for (let offset = 0; offset < policies.length; offset++) {
          const policy = policies[(block + offset) % policies.length];
          if (!await run(index, backend, format, situation, repetition, 'validation', policy.id, policy.limits)) break;
        }
        await run(index, backend, format, situation, repetition, 'validation', 's1-only', config.limits, true);
      }
      block++;
    }
  const summary = writeSummary();
  const value = (number: number | null) => number === null ? '未确定' : `${(number / 1000).toFixed(2)}s`;
  let report = `# S2 计时评测\n\n模式：${config.mode}；请求 ${used}/${config.requestBudget}；校准案例 ${summary.recordedCalibrationCases}/${summary.plannedCalibrationCases}。\n\n`;
  report += '| 模型配置 | 周期数 | 完成 | 周期p50 | 周期p90 | 周期p95 | 请求p95 | 参数状态 |\n|---|---:|---:|---:|---:|---:|---:|---|\n';
  for (const [id, row] of Object.entries(calibrations)) report += `| ${id} | ${row.cycle.attempts} | ${row.cycle.completed} | ${value(row.cycle.p50Ms)} | ${value(row.cycle.p90Ms)} | ${value(row.cycle.p95Ms)} | ${value(row.request.p95Ms)} | ${row.recommendationStatus} |\n`;
  report += '\n候选必须通过实时任务验收；未自动修改部署。失败和取消保留在分母中，缺失首次发令时间不计为零。\n';
  for (const [id, row] of Object.entries(calibrations)) if (row.recommendations) report += `\n${id}：单请求 ${value(row.recommendations.requestTimeoutMs)}；整轮候选 ${row.recommendations.cycleTimeoutCandidatesMs.map(value).join(' / ')}；常规间隔候选 ${row.recommendations.reportIntervalCandidatesMs.map(value).join(' / ')}。\n`;
  report += '\n| 模型/后端/赛制/条件 | 案例 | 通过 | 失败 | 截断 | 诊断 | 请求/分钟 | 超时 | 任务/自主/抢占动作 | 非法动作 |\n|---|---:|---:|---:|---:|---:|---:|---:|---|---:|\n';
  for (const [id, row] of Object.entries(summary.policies)) report += `| ${id} | ${row.cases} | ${row.passed} | ${row.failed} | ${row.censored} | ${row.diagnostic} | ${row.requestsPerMinute?.toFixed(1) ?? '—'} | ${row.timeouts} | ${row.intentMoves}/${row.autonomousMoves}/${row.preemptedMoves} | ${row.invalidMoves} |\n`;
  report += '\n量化的是完整响应与工具边界，不测TTFT。任务与自主动作按后端执行反馈分类，接口接受不等于战略成功。未提供价格时只报告tokens用量。\n';
  writeFileSync(join(outDir, 'report.md'), report);
  return summary;
}
