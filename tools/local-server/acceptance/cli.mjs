#!/usr/bin/env node
/** CLI for bounded fixed-opponent acceptance scenarios. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadScenario, scenarioSummaries } from './definitions.mjs';
import { runScenario } from './runner.mjs';
import { writeComparison } from './report.mjs';

const toolDir = fileURLToPath(new URL('../', import.meta.url));

export function parseArgs(argv) {
  const options = { profiles: ['naive', 'easy', 'medium', 'hard'], scenarios: null, out: null, policy: {}, seat: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') continue;
    const value = argv[++index];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    if (arg === '--profiles') options.profiles = value.split(',').filter(Boolean);
    else if (arg === '--scenarios') options.scenarios = value.split(',').filter(Boolean);
    else if (arg === '--scenario') options.scenario = value;
    else if (arg === '--profile') options.profile = value;
    else if (arg === '--out') options.out = path.resolve(value);
    else if (arg === '--policy') options.policy = JSON.parse(value);
    else if (arg === '--seat') options.seat = Number(value);
    else throw new Error(`Unknown option ${arg}`);
  }
  return options;
}

function stamp() { return `${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${randomUUID().slice(0, 8)}`; }
function ensureNewDirectory(dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length)
    throw new Error(`output directory already exists and is not empty: ${dir}; choose a new --out`);
}
export function defaultOut() { return path.join(toolDir, 'runs', `acceptance-${stamp()}`); }

export async function runAll(options) {
  const out = options.out ?? defaultOut();
  ensureNewDirectory(out);
  const scenarios = (options.scenarios ?? scenarioSummaries().map((scenario) => scenario.id)).map((id) => loadScenario(id));
  const runs = [];
  for (const profile of options.profiles) for (const scenario of scenarios) {
    const result = await runScenario(scenario, { profile, outDir: out, seat: options.seat ?? scenario.testedSeat,
      policyOptions: options.policy });
    runs.push(result);
    console.log(JSON.stringify({ scenario: scenario.id, profile, status: result.status, reason: result.reason,
      turns: result.turns, firstAchieved: result.firstAchieved, writeError: result.writeError ?? null }));
  }
  const comparison = writeComparison(out);
  console.log(JSON.stringify({ out, summary: comparison.summary }));
  return { out, comparison, runs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'list') {
      console.log(JSON.stringify(scenarioSummaries(), null, 2));
    } else if (command === 'run') {
      const options = parseArgs(rest);
      if (!options.scenario || !options.profile) throw new Error('run needs --scenario and --profile');
      const scenario = loadScenario(options.scenario);
      const out = options.out ?? defaultOut();
      ensureNewDirectory(out);
      const result = await runScenario(scenario, { profile: options.profile, outDir: out, policyOptions: options.policy,
        seat: options.seat ?? scenario.testedSeat });
      writeComparison(out);
      console.log(JSON.stringify(result, null, 2));
    } else if (command === 'run-all') {
      await runAll(parseArgs(rest));
    } else if (command === 'report') {
      const options = parseArgs(rest);
      if (!options.out) throw new Error('report needs --out');
      console.log(JSON.stringify(writeComparison(options.out), null, 2));
    } else throw new Error('Usage: node acceptance/cli.mjs list | run --scenario <id> --profile <name> [--out <dir>] | run-all [--profiles a,b] [--scenarios a,b] [--out <dir>] | report --out <dir>');
  } catch (error) {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  }
}
