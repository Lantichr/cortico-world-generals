import type { CaseResult } from './runner.ts';

export interface TimingSample { durationMs: number; completed: boolean }
/** Failed or censored attempts have no finite completion time; all attempts stay in the denominator. */
export function operationalPercentile(samples: TimingSample[], fraction: number): number | null {
  if (!samples.length) return null;
  const finite = samples.filter(sample => sample.completed).map(sample => sample.durationMs).sort((a, b) => a - b);
  return finite[Math.ceil(samples.length * fraction) - 1] ?? null;
}

function clusterIntervals(results: CaseResult[]) {
  const groups = new Map<string, TimingSample[]>();
  for (const result of results) groups.set(result.scenario, [...groups.get(result.scenario) ?? [],
    ...result.cycles.map(row => ({ durationMs: row.durationMs, completed: row.outcome === 'completed' }))]);
  if (groups.size < 2) return null;
  const clusters = [...groups.values()], samples = { p50: [] as number[], p95: [] as number[] };
  let seed = 175;
  for (let repetition = 0; repetition < 1000; repetition++) {
    const draw: TimingSample[] = [];
    for (let i = 0; i < clusters.length; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; draw.push(...clusters[seed % clusters.length]); }
    samples.p50.push(operationalPercentile(draw, 0.5) ?? Infinity);
    samples.p95.push(operationalPercentile(draw, 0.95) ?? Infinity);
  }
  const interval = (values: number[]) => {
    values.sort((a, b) => a - b);
    const low = values[24], high = values[974];
    return { lowMs: Number.isFinite(low) ? low : null, highMs: Number.isFinite(high) ? high : null, upperUnbounded: !Number.isFinite(high) };
  };
  return { clusters: groups.size, repetitions: 1000, p50: interval(samples.p50), p95: interval(samples.p95) };
}

export function summarizeTiming(results: CaseResult[], requests: Array<TimingSample & { category: string }>, minimumCycles: number) {
  const cycles = results.flatMap(result => result.cycles), completed = cycles.filter(cycle => cycle.outcome === 'completed');
  const samples = cycles.map(cycle => ({ durationMs: cycle.durationMs, completed: cycle.outcome === 'completed' }));
  const distribution = (rows: TimingSample[]) => ({ attempts: rows.length, completed: rows.filter(row => row.completed).length,
    p50Ms: operationalPercentile(rows, 0.5), p90Ms: operationalPercentile(rows, 0.9), p95Ms: operationalPercentile(rows, 0.95) });
  const byCategory = Object.fromEntries([...new Set(requests.map(request => request.category))].map(category =>
    [category, distribution(requests.filter(request => request.category === category))]));
  const cycle = distribution(samples), request = distribution(requests);
  const requestTail = Math.max(request.p95Ms ?? Infinity, ...Object.entries(byCategory)
    .filter(([category]) => category !== 'incomplete').map(([, row]) => row.p95Ms ?? Infinity));
  const ready = cycles.length >= minimumCycles && cycle.p95Ms !== null && cycle.p90Ms !== null && Number.isFinite(requestTail);
  const recommendations = ready ? {
    requestTimeoutMs: Math.min(300_000, Math.ceil(requestTail * 1.25)),
    cycleTimeoutCandidatesMs: [0.75, 1, 1.5].map(factor => Math.min(600_000, Math.max(1, Math.ceil(cycle.p95Ms! * factor)))),
    reportIntervalCandidatesMs: [0.5, 1, 2].map(factor => Math.min(300_000, Math.max(2000, Math.ceil(cycle.p90Ms! * factor)))),
    minReportIntervalMs: 2000,
  } : null;
  return { cycle, request, byCategory,
    cycleClusterIntervals95: clusterIntervals(results),
    firstAccepted: distribution(cycles.map(row => ({ durationMs: row.firstAcceptedMs ?? 0, completed: row.firstAcceptedMs !== null }))),
    completionRate: cycles.length ? completed.length / cycles.length : null,
    outcomes: Object.fromEntries([...new Set(cycles.map(row => row.outcome))].map(outcome => [outcome, cycles.filter(row => row.outcome === outcome).length])),
    recommendations, recommendationStatus: ready ? 'candidates_require_realtime_validation' : 'insufficient_completion_or_samples',
    minimumCycles, inference: 'operational_quantiles_failures_have_no_finite_completion;not_service_latency_estimates',
  };
}
