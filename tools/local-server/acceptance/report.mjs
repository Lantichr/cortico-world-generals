/** Compares scenario acceptance results across profiles; fixed scripts are not a strength ranking. */
import fs from 'node:fs';
import path from 'node:path';

const statusLabel = { passed: 'pass', failed: 'fail', invalid: 'invalid' };
const cell = (result) => result ? `${statusLabel[result.status] ?? result.status}${result.turns ? ` ${result.turns}t` : ''}` : '—';
const conditionText = (condition) => `${condition.key}: ${condition.pass ? 'pass' : 'fail'} (${JSON.stringify(condition.detail)})`;

export function buildComparison(results) {
  const profiles = [...new Set(results.map((result) => result.profile.requested))].sort();
  const scenarios = [...new Set(results.map((result) => result.scenario.id))];
  const runs = results.map((result) => ({
    scenario: result.scenario.id, title: result.scenario.title, profile: result.profile.requested,
    resolvedProfile: result.profile.resolved, implementation: result.profile.implementation, options: result.profile.options,
    seat: result.seat, status: result.status, reason: result.reason, turns: result.turns,
    deadlineTurn: result.scenario.deadlineTurn ?? null, matchKind: result.scenario.matchKind ?? null,
    firstAchieved: result.firstAchieved, final: result.final, counters: result.counters,
    scenarioHash: result.frozen?.scenarioHash, scriptHash: result.scriptHash, error: result.error, writeError: result.writeError ?? null,
  })).sort((left, right) => left.scenario.localeCompare(right.scenario) || left.profile.localeCompare(right.profile));
  const summary = { total: runs.length, passed: runs.filter((run) => run.status === 'passed').length,
    failed: runs.filter((run) => run.status === 'failed').length, invalid: runs.filter((run) => run.status === 'invalid').length };
  return { generatedAt: new Date().toISOString(), summary, profiles, scenarios, runs };
}

export function comparisonMarkdown(comparison) {
  const lines = ['# 固定场景验收对照', '',
    `共 ${comparison.summary.total} 项：通过 ${comparison.summary.passed}，失败 ${comparison.summary.failed}，无效 ${comparison.summary.invalid}。`,
    '固定脚本只验证指定行为，不构成强度排名；同一冻结定义适用各档。', ''];
  lines.push('## 对照矩阵', '', `| 场景 | ${comparison.profiles.join(' | ')} |`, `|---|${comparison.profiles.map(() => '---:').join('|')}|`);
  for (const scenario of comparison.scenarios) {
    const cells = comparison.profiles.map((profile) => cell(comparison.runs.find((run) => run.scenario === scenario && run.profile === profile)));
    lines.push(`| ${scenario} | ${cells.join(' | ')} |`);
  }
  lines.push('', '## 冻结与来源', '', '| 场景 | 场景哈希 | 脚本哈希 | profile | implementation | options |', '|---|---|---|---|---|---|');
  for (const run of comparison.runs) lines.push(`| ${run.scenario} | ${run.scenarioHash?.slice(0, 16) ?? '—'} | ${run.scriptHash?.slice(0, 16) ?? '—'} | ${run.profile} | ${run.implementation ?? '—'} | ${JSON.stringify(run.options ?? null)} |`);
  lines.push('', '## 失败与异常证据', '');
  const bad = comparison.runs.filter((run) => run.status !== 'passed');
  if (!bad.length) lines.push('无。');
  for (const run of bad) {
    const achieved = Object.entries(run.firstAchieved ?? {}).map(([key, value]) =>
      `${key}@step ${value?.step ?? '—'}/turn ${value?.turn ?? '—'}`).join('；') || '无';
    const repro = path.join(path.resolve(comparison.outDir ?? '.'), 'repro', `${run.scenario}-${run.profile}`);
    const failedGoals = (run.final?.conditions ?? []).filter((condition) => !condition.pass
      && ['tile-owner', 'tile-armies-at-least', 'general-alive'].includes(condition.kind))
      .map((condition) => `${condition.key}（截止 turn ${run.deadlineTurn ?? '—'} 未达成）`);
    lines.push(`### ${run.scenario} / ${run.profile} — ${run.status}`, '',
      `- 原因：${run.reason}${run.error ? `；${run.error.split('\n')[0]}` : ''}`,
      `- 首达：${achieved}`,
      `- 终局：${(run.final?.conditions ?? []).map(conditionText).join('；') || '无'}`,
      ...(failedGoals.length ? [`- 未达成目标：${failedGoals.join('；')}`] : []),
      `- 计数器：${JSON.stringify(run.counters)}`,
      `- 复现：\`node acceptance/cli.mjs run --scenario ${run.scenario} --profile ${run.profile} --out ${repro}\``, '');
  }
  return lines.join('\n');
}

export function loadResults(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.result.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

export function writeComparison(dir) {
  const results = loadResults(dir);
  const comparison = buildComparison(results);
  comparison.outDir = dir;
  comparison.anomalies = results.filter((result) => result.writeError || result.closeError)
    .map((result) => ({ scenario: result.scenario.id, profile: result.profile.requested, writeError: result.writeError, closeError: result.closeError }));
  fs.writeFileSync(path.join(dir, 'comparison.json'), JSON.stringify(comparison, null, 2));
  fs.writeFileSync(path.join(dir, 'comparison.md'), comparisonMarkdown(comparison));
  return comparison;
}
