import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rng } from './maps.mjs';

const average = (values) => values.length ? values.reduce((left, right) => left + right, 0) / values.length : null;
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const total = (values) => values.reduce((sum, value) => sum + (finite(value) ? value : 0), 0);
const count = (values, key) => values.reduce((sum, value) => sum + (finite(value?.[key]) ? value[key] : 0), 0);
const has = (values, key) => values.some((value) => value && Object.hasOwn(value, key));
const pct = (value) => value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`;
const num = (value) => value === null || value === undefined ? '—' : `${value.toFixed(1)} ms`;
const integer = (value) => value === null || value === undefined ? '—' : String(value);

/** Nearest-rank percentiles over exact per-decision samples. */
export function percentiles(samples) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const values = samples.filter(finite).sort((left, right) => left - right);
  if (!values.length) return null;
  const at = (quantile) => values[Math.min(values.length - 1, Math.max(0, Math.ceil(quantile * values.length) - 1))];
  return { samples: values.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), minMs: values[0], maxMs: values[values.length - 1],
    meanMs: average(values) };
}

export function outcomesFor(game, id) {
  const seat = game.players.indexOf(id);
  if (seat < 0 || !game.valid) return null;
  const won = game.winners ? game.winners.includes(seat) : game.winner === seat, censored = game.winner === null;
  const death = game.eliminatedAt?.[seat] ?? Infinity;
  const survival = average(game.players.flatMap((_, other) => other === seat || game.teams && game.teams[other] === game.teams[seat] ? [] : [
    death > (game.eliminatedAt?.[other] ?? Infinity) ? 1 : death === (game.eliminatedAt?.[other] ?? Infinity) ? 0.5 : 0,
  ]));
  return { win: won ? 1 : 0, loss: !won && !censored ? 1 : 0, censored: censored ? 1 : 0,
    points: won ? 1 : censored ? 0.5 : 0, survival };
}

export function bootstrap(games, id, metric, iterations = 2000) {
  const relevant = games.filter((game) => game.valid && game.players.includes(id));
  const groups = [...Map.groupBy(relevant, (game) => game.mapSeed ?? game.seed ?? null).values()];
  if (groups.length < 2) return null;
  const random = rng(10251), values = [];
  for (let rep = 0; rep < iterations; rep++) {
    const sample = [];
    for (let index = 0; index < groups.length; index++) sample.push(...groups[Math.floor(random() * groups.length)]);
    const outcomes = sample.map((game) => outcomesFor(game, id)).filter(Boolean);
    if (outcomes.length) values.push(average(outcomes.map((outcome) => outcome[metric])));
  }
  if (!values.length) return null;
  values.sort((left, right) => left - right);
  const size = values.length;
  return [values[Math.floor(size * 0.025)], values[Math.min(size - 1, Math.floor(size * 0.975))]];
}

function turns(games) {
  const values = games.map((game) => game.turn).filter(finite);
  return values.length ? { games: values.length, mean: average(values), min: Math.min(...values), max: Math.max(...values) } : null;
}
function rowsFor(games, id) {
  return games.filter((game) => game.valid && game.players.includes(id))
    .map((game) => ({ game, seat: game.players.indexOf(id), outcome: outcomesFor(game, id) }));
}
function optionsFor(rows, id) {
  const values = rows.map((row) => row.game.reportedOptions?.[row.seat]).filter((value) => value !== null && value !== undefined);
  return values.length ? values[0] : null;
}

export function standings(games, format, ids, roster = []) {
  const selected = games.filter((game) => game.format === format);
  const metadata = Object.fromEntries(roster.map((entry) => [entry.id, entry]));
  return ids.map((id) => {
    const all = selected.filter((game) => game.players.includes(id)), valid = all.filter((game) => game.valid);
    const rows = rowsFor(selected, id), outcomes = rows.map((row) => row.outcome);
    const stats = rows.map((row) => row.game.stats?.[row.seat]).filter(Boolean);
    const wins = total(outcomes.map((outcome) => outcome.win)), losses = total(outcomes.map((outcome) => outcome.loss));
    const steps = count(stats, 'steps');
    const passStats = stats.filter((stat) => Object.hasOwn(stat, 'pass'));
    const passDecisions = count(passStats, 'steps');
    const pass = passStats.length ? count(passStats, 'pass') : null;
    const invalid = count(stats, 'invalid'), rejected = has(stats, 'rejected') ? count(stats, 'rejected') : null;
    const engineInvalid = has(stats, 'engineInvalid') ? count(stats, 'engineInvalid') : null;
    const contested = count(stats, 'contested'), late = count(stats, 'late'), moves = count(stats, 'moves');
    const wallSamples = stats.flatMap((stat) => Array.isArray(stat.wallSamplesMs) ? stat.wallSamplesMs : []);
    const computeSamples = stats.flatMap((stat) => Array.isArray(stat.computeSamplesMs) ? stat.computeSamplesMs : []).filter(finite);
    const startupSamples = valid.flatMap((game) => {
      const value = game.startupMs?.[game.players.indexOf(id)];
      return finite(value) ? [value] : [];
    });
    const wall = percentiles(wallSamples), compute = percentiles(computeSamples), startup = percentiles(startupSamples);
    const completed = valid.filter((game) => game.winner !== null), censored = valid.filter((game) => game.winner === null);
    const entry = metadata[id];
    const reported = rows.map((row) => row.game.profiles?.[row.seat]).find(Boolean) ?? null;
    return {
      id, profile: reported ?? entry?.profile ?? null,
      implementation: rows.map((row) => row.game.implementations?.[row.seat]).find(Boolean) ?? entry?.implementation ?? null,
      declaredBudget: entry?.init ?? null, declaredVersion: entry?.version ?? null, reportedOptions: optionsFor(rows, id),
      games: valid.length, invalidGames: all.length - valid.length, wins, losses,
      censored: total(outcomes.map((outcome) => outcome.censored)),
      points: total(outcomes.map((outcome) => outcome.points)), pointRate: average(outcomes.map((outcome) => outcome.points)),
      winRate: average(outcomes.map((outcome) => outcome.win)), resolvedWinRate: wins + losses ? wins / (wins + losses) : null,
      survivalRate: average(outcomes.map((outcome) => outcome.survival)),
      metricInterval: bootstrap(valid, id, format === 'duel' ? 'points' : 'win'),
      survivalInterval: format !== 'duel' ? bootstrap(valid, id, 'survival') : undefined,
      decisions: steps, steps, pass, passRate: pass !== null && passDecisions ? pass / passDecisions : null,
      passCoverage: { decisions: passDecisions, totalDecisions: steps, ratio: steps ? passDecisions / steps : null,
        stats: passStats.length, totalStats: stats.length },
      illegal: invalid, illegalRate: steps ? invalid / steps : null, rejected, engineInvalid,
      contested, contestedRate: steps ? contested / steps : null, late, lateRate: steps ? late / steps : null,
      moves, executedRate: steps ? moves / steps : null, surrenders: count(stats, 'surrenders'),
      meanWallMs: steps ? count(stats, 'wallMs') / steps : null,
      maxWallMs: Math.max(0, ...stats.map((stat) => finite(stat.maxWallMs) ? stat.maxWallMs : 0)),
      meanComputeMs: compute?.meanMs ?? null, maxComputeMs: compute?.maxMs ?? null,
      wall, compute, startup,
      latencySamplesTruncated: stats.some((stat) => stat.latencySamplesTruncated === true),
      wallCoverage: { samples: wallSamples.length, decisions: steps, truncated: stats.some((stat) => stat.latencySamplesTruncated === true) },
      computeCoverage: { samples: computeSamples.length, decisions: steps, truncated: stats.some((stat) => stat.latencySamplesTruncated === true) },
      completedTurns: turns(completed), censoredTurns: turns(censored),
    };
  }).filter((row) => row.games + row.invalidGames > 0).sort((left, right) =>
    format === 'duel' ? (right.pointRate ?? -1) - (left.pointRate ?? -1)
      : (right.winRate ?? -1) - (left.winRate ?? -1) || (right.survivalRate ?? -1) - (left.survivalRate ?? -1));
}

function seatRows(games, format) {
  const selected = games.filter((game) => game.format === format && game.valid);
  const rows = [];
  const maxSeats = Math.max(0, ...selected.map((game) => game.players.length));
  for (let seat = 0; seat < maxSeats; seat++) {
    const matches = selected.filter((game) => game.players.length > seat);
    if (!matches.length) continue;
    const wins = matches.filter((game) => game.winners ? game.winners.includes(seat) : game.winner === seat).length;
    const censored = matches.filter((game) => game.winner === null).length;
    const losses = matches.filter((game) => game.winner !== null && !(game.winners ? game.winners.includes(seat) : game.winner === seat)).length;
    rows.push({ seat, games: matches.length, wins, losses, censored, winRate: matches.length ? wins / matches.length : null,
      resolvedWinRate: wins + losses ? wins / (wins + losses) : null });
  }
  return rows;
}

function mapRows(games, format) {
  const selected = games.filter((game) => game.format === format && game.valid);
  const groups = new Map();
  for (const game of selected) {
    const key = `${game.mapId ?? 'unknown'}|${game.mapSeed ?? game.seed ?? 'unknown'}`;
    if (!groups.has(key)) groups.set(key, { format, mapId: game.mapId ?? 'unknown', seed: game.mapSeed ?? game.seed ?? null,
      games: 0, completed: 0, censored: 0, winners: {} });
    const row = groups.get(key);
    row.games++;
    if (game.winner === null) row.censored++; else row.completed++;
    const winners = game.winner === null ? [] : (game.winners ?? [game.winner]).map(seat => game.players[seat]);
    for (const winner of winners) if (winner) row.winners[winner] = (row.winners[winner] ?? 0) + 1;
  }
  return [...groups.values()].sort((left, right) => String(left.mapId).localeCompare(String(right.mapId)) || (left.seed ?? 0) - (right.seed ?? 0));
}

function endReason(game) {
  if (!game.valid) return 'invalid';
  if (game.winner !== null) return 'winner';
  return game.censor ?? game.endReason ?? 'unknown_end';
}

function summaryRow(games, id, roster) {
  const row = games.find((game) => game.players.includes(id)) ?? null;
  const seat = row?.players.indexOf(id) ?? -1;
  const entry = roster.find((item) => item.id === id) ?? null;
  return { profile: row?.profiles?.[seat] ?? entry?.profile ?? null, declaredProfile: entry?.profile ?? null,
    implementation: row?.implementations?.[seat] ?? entry?.implementation ?? null, options: row?.reportedOptions?.[seat] ?? null,
    version: entry?.version ?? null, init: entry?.init ?? null };
}

function anomalies(summary, games, manifest) {
  const list = [];
  for (const game of games.filter((item) => !item.valid)) list.push({ kind: 'invalid_game', id: game.id, error: game.error ?? null });
  for (const game of games.filter((item) => item.valid && item.winner === null)) list.push({ kind: 'censored_game', id: game.id, reason: endReason(game) });
  for (const id of summary.missing) list.push({ kind: 'missing_game', id });
  for (const game of games) for (let seat = 0; seat < (game.stats?.length ?? 0); seat++) {
    const stat = game.stats[seat];
    if (!stat) continue;
    if ((stat.steps ?? 0) === 0) list.push({ kind: 'zero_step_seat', id: game.id, seat });
    if ((stat.late ?? 0) > 0) list.push({ kind: 'late_decisions', id: game.id, seat, late: stat.late, decisions: stat.steps });
    if ((stat.invalid ?? 0) > 0) list.push({ kind: 'illegal_actions', id: game.id, seat, illegal: stat.invalid, decisions: stat.steps });
    if ((stat.contested ?? 0) > 0) list.push({ kind: 'contested_actions', id: game.id, seat, contested: stat.contested, decisions: stat.steps });
  }
  for (const [format, rows] of Object.entries({ duel: summary.duel, ffa: summary.ffa, ...(summary.team ? { team: summary.team } : {}) })) for (const row of rows) {
    if (row.games && row.metricInterval === null) list.push({ kind: 'insufficient_seed_clusters', format, id: row.id, games: row.games });
  }
  for (const [format, rows] of Object.entries(summary.bySeat)) if (rows.length === 2) {
    const [first, second] = rows;
    if (first.games + second.games >= 4) {
      const gap = Math.abs((first.winRate ?? 0) - (second.winRate ?? 0));
      if (gap >= 0.25) list.push({ kind: 'seat_win_rate_gap', format, seats: [first.seat, second.seat], rates: [first.winRate, second.winRate], gap });
    }
  }
  const ids = manifest.roster.map((entry) => entry.id);
  for (let left = 0; left < ids.length; left++) for (let right = left + 1; right < ids.length; right++) {
    const row = summary.pairwise[ids[left]]?.[ids[right]];
    if (row && row.games === 0) list.push({ kind: 'missing_pairing', ids: [ids[left], ids[right]] });
  }
  return list;
}

export function buildSummary(manifest, games) {
  const ids = manifest.roster.map((entry) => entry.id), present = new Set(games.map((game) => game.id));
  const schedule = manifest.schedule ?? [];
  const valid = games.filter((game) => game.valid), invalid = games.filter((game) => !game.valid);
  const censored = valid.filter((game) => game.winner === null), completed = valid.filter((game) => game.winner !== null);
  const missing = schedule.filter((game) => !present.has(game.id)).map((game) => game.id);
  const modes = [...new Set(games.map((game) => game.mode ?? 'standard'))];
  const reasons = {};
  for (const game of games) { const reason = endReason(game); reasons[reason] = (reasons[reason] ?? 0) + 1; }
  const summary = {
    planned: schedule.length, finished: games.length, recorded: games.length, valid: valid.length, invalidGames: invalid.length,
    censored: censored.length, completed: completed.length, missing, unfinished: missing.length, endReasons: reasons,
    duel: standings(games, 'duel', ids, manifest.roster), ffa: standings(games, 'ffa', ids, manifest.roster),
    byMode: Object.fromEntries(modes.map((mode) => [mode, {
      duel: standings(games.filter((game) => (game.mode ?? 'standard') === mode), 'duel', ids, manifest.roster),
      ffa: standings(games.filter((game) => (game.mode ?? 'standard') === mode), 'ffa', ids, manifest.roster),
      gameCounts: {
        duel: valid.filter((game) => (game.mode ?? 'standard') === mode && game.format === 'duel').length,
        ffa: valid.filter((game) => (game.mode ?? 'standard') === mode && game.format === 'ffa').length,
      },
    }])),
    bySeat: { duel: seatRows(games, 'duel'), ffa: seatRows(games, 'ffa') },
    byMap: [...mapRows(games, 'duel'), ...mapRows(games, 'ffa')],
    pairwise: Object.fromEntries(ids.map((a) => [a, Object.fromEntries(ids.filter((b) => b !== a).map((b) => {
      const matches = games.filter((game) => game.format === 'duel' && game.valid && game.players.includes(a) && game.players.includes(b));
      const outcomes = matches.map((game) => outcomesFor(game, a)).filter(Boolean);
      return [b, { games: matches.length, wins: total(outcomes.map((outcome) => outcome.win)),
        losses: total(outcomes.map((outcome) => outcome.loss)), censored: total(outcomes.map((outcome) => outcome.censored)) }];
    }))])),
    invalid: invalid.map((game) => ({ id: game.id, error: game.error })),
  };
  if (games.some(game => game.format === 'team')) {
    summary.team = standings(games, 'team', ids, manifest.roster);
    summary.bySeat.team = seatRows(games, 'team');
    summary.byMap.push(...mapRows(games, 'team'));
    for (const mode of modes) { summary.byMode[mode].team = standings(games.filter(game => (game.mode ?? 'standard') === mode), 'team', ids, manifest.roster);
      summary.byMode[mode].gameCounts.team = valid.filter(game => (game.mode ?? 'standard') === mode && game.format === 'team').length; }
  }
  summary.metadata = Object.fromEntries(ids.map((id) => [id, summaryRow(games, id, manifest.roster)]));
  summary.anomalies = anomalies(summary, games, manifest);
  return summary;
}

function table(rows, format) {
  const lines = format === 'duel'
    ? ['| 策略 | 有效局 | 胜 / 负 / 截止 | 积分率 | 非截止胜率 | 积分率95%区间 | 完成/截止局长 |', '|---|---:|---:|---:|---:|---|---:|']
    : ['| 策略 | 有效局 | 胜 / 负 / 截止 | 获胜率 | 生存分 | 获胜率95%区间 | 生存分95%区间 | 完成/截止局长 |', '|---|---:|---:|---:|---:|---|---|---:|'];
  for (const row of rows) {
    const turnsText = `${row.completedTurns ? row.completedTurns.mean.toFixed(1) : '—'} / ${row.censoredTurns ? row.censoredTurns.mean.toFixed(1) : '—'}`;
    const metric = row.metricInterval?.map(pct).join('–') ?? 'null（种子簇不足）';
    if (format === 'duel') lines.push(`| ${row.id} | ${row.games} | ${row.wins} / ${row.losses} / ${row.censored} | ${pct(row.pointRate)} | ${pct(row.resolvedWinRate)} | ${metric} | ${turnsText} |`);
    else lines.push(`| ${row.id} | ${row.games} | ${row.wins} / ${row.losses} / ${row.censored} | ${pct(row.winRate)} | ${pct(row.survivalRate)} | ${metric} | ${row.survivalInterval?.map(pct).join('–') ?? 'null（种子簇不足）'} | ${turnsText} |`);
  }
  return lines.join('\n');
}

function actionsTable(rows) {
  const lines = ['| 策略 | 决策 | pass 覆盖 | pass 率（覆盖决策） | 非法率 | 争抢率 | 迟到率 | 执行率 | wall p50/p95/p99 (n) | compute p50/p95/p99 (n) | startup p50 (n) |', '|---|---:|---:|---:|---:|---:|---:|---|---|---|---|'];
  for (const row of rows) {
    const coverage = row.passCoverage?.totalDecisions ? `${row.passCoverage.decisions}/${row.passCoverage.totalDecisions}` : '—';
    const truncated = row.latencySamplesTruncated ? ', truncated' : '';
    const wall = row.wall ? `${num(row.wall.p50Ms)} / ${num(row.wall.p95Ms)} / ${num(row.wall.p99Ms)} (${row.wall.samples}${truncated})` : `null (no wall samples; mean ${num(row.meanWallMs)} / max ${num(row.maxWallMs)})`;
    const compute = row.compute ? `${num(row.compute.p50Ms)} / ${num(row.compute.p95Ms)} / ${num(row.compute.p99Ms)} (${row.compute.samples}${truncated})` : 'null (no compute samples)';
    const startup = row.startup ? `${num(row.startup.p50Ms)} (${row.startup.samples})` : 'null (no startup samples)';
    lines.push(`| ${row.id} | ${integer(row.decisions)} | ${coverage} | ${pct(row.passRate)} | ${pct(row.illegalRate)} | ${pct(row.contestedRate)} | ${pct(row.lateRate)} | ${pct(row.executedRate)} | ${wall} | ${compute} | ${startup} |`);
  }
  return lines.join('\n');
}

export function report(summary) {
  const invalid = summary.invalidGames ?? summary.invalid?.length ?? 0;
  let out = `# Offline Generals benchmark\n\n计划 ${summary.planned} 局，记录 ${summary.recorded} 局：有效 ${summary.valid}，无效 ${invalid}，完成 ${summary.completed}，截止 ${summary.censored}，未记录 ${summary.unfinished}。\n\n`;
  out += '截止未结束局没有胜者；积分率给截止局 0.5 仅用于排序，胜率(非截止)排除截止局。FFA 四人数据相关，不能当作独立 1v1。区间按地图种子分簇重采样；少于两个种子簇时为 null，不伪造区间。\n';
  out += '动作率的分母都是该策略的决策数（decisions）：执行率=moves/decisions，非法率=invalid/decisions（含 rejected 与 engineInvalid），争抢率=contested/decisions，迟到率=late/decisions。pass 率只用带有 pass 字段的决策作分母，并在“pass 覆盖”列给出覆盖决策/总决策；旧 result 混合时不会把缺失字段当 0。\n';
  out += 'wall/compute 分位使用精确逐决策样本；旧 result 没有 compute 样本时 compute 均值/最大值和分位都为 null，不把累计 computeMs 当单步最大值。样本达到采集上限时标 `truncated`，此时分位只描述已采样本，不是完整分布。\n';
  out += '\n## 状态与结束原因\n\n| 计划 | 记录 | 有效 | 无效 | 完成 | 截止 | 未记录 |\n|---:|---:|---:|---:|---:|---:|---:|\n';
  out += `| ${summary.planned} | ${summary.recorded} | ${summary.valid} | ${invalid} | ${summary.completed} | ${summary.censored} | ${summary.unfinished} |\n\n`;
  out += `| 结束原因 | 局数 |\n|---|---:|\n${Object.entries(summary.endReasons).map(([reason, value]) => `| ${reason} | ${value} |`).join('\n')}\n`;
  for (const format of ['duel', 'ffa', ...(summary.team ? ['team'] : [])]) {
    out += `\n## ${format === 'duel' ? '1v1' : format === 'team' ? '团队' : 'FFA'}\n\n` + table(summary[format], format) + '\n\n' + actionsTable(summary[format]) + '\n';
    if (format === 'ffa') out += '\nFFA 的获胜率与生存分分别对应各自的 bootstrap 区间；四人有相关性，不能拆成三组独立 1v1。\n';
  }
  out += '\n## 座位\n\n| 格式 | 座位 | 局数 | 胜 | 负 | 截止 | 胜率 | 非截止胜率 |\n|---|---:|---:|---:|---:|---:|---:|---:|\n';
  for (const [format, rows] of Object.entries(summary.bySeat)) for (const row of rows)
    out += `| ${format} | ${row.seat} | ${row.games} | ${row.wins} | ${row.losses} | ${row.censored} | ${pct(row.winRate)} | ${pct(row.resolvedWinRate)} |\n`;
  out += '\n## 地图与种子\n\n| 格式 | 地图 | 种子 | 局数 | 完成 | 截止 | 胜者分布 |\n|---|---|---:|---:|---:|---:|---|\n';
  for (const row of summary.byMap) out += `| ${row.format} | ${row.mapId} | ${row.seed} | ${row.games} | ${row.completed} | ${row.censored} | ${Object.entries(row.winners).map(([id, value]) => `${id}:${value}`).join(', ') || '—'} |\n`;
  out += '\n## 模式\n\n| 模式 | 1v1 有效局 | FFA 有效局 |\n|---|---:|---:|\n';
  for (const [mode, rows] of Object.entries(summary.byMode))
    out += `| ${mode} | ${rows.gameCounts?.duel ?? 0} | ${rows.gameCounts?.ffa ?? 0} |\n`;
  out += '\n## 元数据\n\n| 策略 | profile | implementation | options |\n|---|---|---|---|\n';
  for (const [id, meta] of Object.entries(summary.metadata)) out += `| ${id} | ${meta.profile ?? '—'} | ${meta.implementation ?? '—'} | ${JSON.stringify(meta.options ?? null)} |\n`;
  out += '\n## 异常\n\n';
  out += summary.anomalies.length ? summary.anomalies.map((item) => `- ${item.kind}: ${JSON.stringify(item)}`).join('\n') : '无。';
  out += '\n';
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2], manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const games = fs.readdirSync(dir).filter((file) => file.endsWith('.result.json')).map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
  const summary = buildSummary(manifest, games);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(dir, 'report.md'), report(summary));
  console.log(JSON.stringify({ finished: summary.finished, planned: summary.planned, valid: summary.valid, missing: summary.missing.length }));
}
