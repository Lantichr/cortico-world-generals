#!/usr/bin/env node
/** Builds and runs the fixed 32-game standard tournament: 24 duels plus 8 FFA games. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateLocalMap } from '../maps.mjs';
import { freezeTournament, runTournament } from '../tournament.mjs';
import { profiles } from '../practice/profiles.mjs';

const toolDir = fileURLToPath(new URL('../', import.meta.url));
export const TOURNAMENT_SEEDS = Object.freeze([20261103, 20261104]);
export const TOURNAMENT_PROFILES = Object.freeze(['naive', 'easy', 'medium', 'hard']);

function stamp() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, ''); }
function pairs(items) {
  return items.flatMap((left, index) => items.slice(index + 1).map((right) => [left, right]));
}

export function buildSchedule() {
  const schedule = [];
  for (const [left, right] of pairs(TOURNAMENT_PROFILES)) for (const seed of TOURNAMENT_SEEDS) {
    const map = generateLocalMap(seed, 15, 15, 2, 'standard');
    for (const swap of [false, true]) schedule.push({
      id: `duel-${left}-${right}-${seed}-${swap ? 'swap' : 'seat'}`, format: 'duel', seed,
      players: swap ? [right, left] : [left, right], map: structuredClone(map),
    });
  }
  for (const seed of TOURNAMENT_SEEDS) {
    const map = generateLocalMap(seed, 17, 17, 4, 'standard');
    for (let rotation = 0; rotation < 4; rotation++) schedule.push({
      id: `ffa-${TOURNAMENT_PROFILES.join('-')}-${seed}-r${rotation}`, format: 'ffa', seed,
      players: [...TOURNAMENT_PROFILES.slice(rotation), ...TOURNAMENT_PROFILES.slice(0, rotation)], map: structuredClone(map),
    });
  }
  return schedule;
}

export function buildRoster() {
  return TOURNAMENT_PROFILES.map((profile) => ({ id: profile, profile, version: profiles[profile].implementation, modes: ['duel', 'ffa'],
    command: [process.execPath, 'practice/rpc-agent.mjs', '--profile', profile],
    init: { decisionBudgetMs: 50, maxSearchNodes: 4000 } }));
}

export function freeze32(options = {}) {
  const tag = options.tag ?? stamp();
  const configDir = path.resolve(options.configDir ?? path.join(toolDir, 'runs', `tournament32-config-${tag}`));
  const runDir = path.resolve(options.runDir ?? path.join(toolDir, 'runs', `tournament32-${tag}`));
  const schedule = buildSchedule(), roster = buildRoster();
  if (schedule.length !== 32) throw new Error(`expected 32 games, built ${schedule.length}`);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'roster.json'), JSON.stringify(roster, null, 2));
  fs.writeFileSync(path.join(configDir, 'schedule.json'), JSON.stringify(schedule, null, 2));
  const config = { rosterFile: path.join(configDir, 'roster.json'), scheduleFile: path.join(configDir, 'schedule.json'), runDir,
    adapterCwd: toolDir, sourceDirs: [path.join(toolDir, 'practice')],
    policy: { deadlineMs: 1000, hardWatchdogMs: 15000, maxTurns: 2000, initWatchdogMs: 180000 } };
  const frozen = freezeTournament(config, configDir);
  return { ...frozen, configDir, schedule, roster };
}

export async function run32(options = {}) {
  const frozen = freeze32(options);
  console.log(JSON.stringify({ runDir: frozen.runDir, configDir: frozen.configDir, planned: frozen.manifest.schedule.length,
    duel: frozen.manifest.schedule.filter((game) => game.format === 'duel').length,
    ffa: frozen.manifest.schedule.filter((game) => game.format === 'ffa').length }));
  const summary = await runTournament(frozen.runDir, (progress) => console.log(JSON.stringify(progress)));
  console.log(JSON.stringify({ runDir: frozen.runDir, planned: summary.planned, recorded: summary.recorded,
    valid: summary.valid, invalid: summary.invalidGames, completed: summary.completed, censored: summary.censored, missing: summary.missing.length }));
  return { ...frozen, summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  try {
    if (args.includes('--freeze-only')) {
      const frozen = freeze32({ runDir: option('--run-dir'), configDir: option('--config-dir'), tag: option('--tag') });
      console.log(JSON.stringify({ runDir: frozen.runDir, planned: frozen.manifest.schedule.length, integrity: frozen.manifest.integrity }));
    } else {
      const { runDir } = await run32({ runDir: option('--run-dir'), configDir: option('--config-dir'), tag: option('--tag') });
      console.log(runDir);
    }
  } catch (error) { console.error(error.stack ?? error.message); process.exitCode = 1; }
}
