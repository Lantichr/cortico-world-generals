/** Multi-model S2 timing calibration and independent realtime scheduling sweeps. */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseTimingConfig } from './llm-suite/timing-config.ts';
import { runTimingBenchmark } from './llm-suite/timing-runner.ts';

export async function timingMain(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help')) {
    process.stdout.write('pnpm eval:timing --config <JSON> --out <new directory> [--world-config <deployment JSON>] [--models id,id] [--stage calibrate|all] [--smoke]\n');
    return;
  }
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--smoke') { args.smoke = 'true'; continue; }
    if (!['--config', '--out', '--world-config', '--models', '--stage'].includes(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--'))
      throw new Error('Invalid timing arguments; use --help');
    args[argv[i].slice(2)] = argv[++i];
  }
  if (!args.config || !args.out) throw new Error('--config and --out are required');
  const read = (file: string): unknown => {
    try { return JSON.parse(readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('Cannot read timing configuration JSON.'); }
  };
  const config = parseTimingConfig(read(args.config), args['world-config'] ? read(args['world-config']) : undefined);
  if (args.models) {
    const ids = args.models.split(',');
    if (new Set(ids).size !== ids.length || ids.some(id => !config.models.some(profile => profile.id === id))) throw new Error('Unknown or duplicate model selection');
    config.models = config.models.filter(profile => ids.includes(profile.id));
  }
  const stage = args.stage ?? (args.smoke ? 'calibrate' : 'all');
  if (stage !== 'calibrate' && stage !== 'all') throw new Error('Invalid timing stage');
  if (args.smoke) {
    config.backends = ['legacy']; config.formats = ['duel']; config.situations = ['hold', 'city'];
    config.calibrationRepetitions = 1; config.requestBudget = Math.min(config.requestBudget, 24);
  }
  const root = fileURLToPath(new URL('../', import.meta.url)), files: Record<string, string> = {};
  const collect = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__pycache__') continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) collect(file);
      else if (/\.(ts|py|json)$/.test(entry.name)) files[relative(root, file).replaceAll('\\', '/')] = createHash('sha256').update(readFileSync(file)).digest('hex');
    }
  };
  for (const dir of ['src', 'scripts/llm-suite', 'tools/local-server/practice/policies']) collect(join(root, dir));
  for (const file of ['scripts/eval-timing.ts', 'tests/agent/ffa-arena.ts']) files[file] = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  let commit = 'source_archive';
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* Archives have no Git metadata. */ }
  const result = await runTimingBenchmark({ config, outDir: resolve(args.out), stage,
    provenance: { commit, files, node: process.version, smoke: !!args.smoke },
    log(event) {
      if (event.kind === 'timing_case_end') process.stdout.write(JSON.stringify({ model: event.model, backend: event.backend,
        stage: event.stage, policy: event.policy, cycles: (event.result as { cycles: unknown[] }).cycles.length }) + '\n');
    } });
  process.stdout.write(JSON.stringify({ requestAttempts: result.requestAttempts, budgetExhausted: result.budgetExhausted,
    results: result.rows.length, summary: resolve(args.out, 'summary.json') }) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) timingMain().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : 'Timing benchmark failed') + '\n'); process.exitCode = 1;
});
