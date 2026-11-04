import { hasAllies, matchKind as classifyMatch } from '../../src/teams.ts';
/** RPC backends compete through local Socket.IO rooms; scheduling and ranking use the frozen benchmark. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalServer } from './server.mjs';
import { ProtocolClient, decodeMap } from './socket-client.mjs';
import { normalizeMapSpec } from './referee-adapter.mjs';
import { sourceVersion } from './replay-store.mjs';
import { modeModifiers, terrainKinds } from './rules-engine.mjs';
import { RpcClient } from './referee/rpc-client.mjs';
import { makeSchedule } from './referee/schedule.mjs';
import { buildSummary, report } from './referee/standings.mjs';
import { matchKindForFormat, matchKindForPlayers, MAX_ENGINE_PLAYERS, MIN_PLAYERS } from './referee-adapter.mjs';

const hash = (value) => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const toolDir = fileURLToPath(new URL('./', import.meta.url));
const safeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
export const DEFAULT_POLICY = { deadlineMs: 500, hardWatchdogMs: 10000, initWatchdogMs: 180000, maxTurns: 3000 };
const MAX_LATENCY_SAMPLES = 20000;
const millis = (value) => Math.round(value * 1000) / 1000;

function checkedPolicy(value = {}) {
  const policy = { ...DEFAULT_POLICY, ...value };
  for (const key of Object.keys(DEFAULT_POLICY)) if (!Number.isSafeInteger(policy[key]) || policy[key] < 1) throw new Error(`invalid ${key}`);
  if (policy.hardWatchdogMs < policy.deadlineMs) throw new Error('hard watchdog must cover the soft deadline');
  return policy;
}
function serverBase(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password || url.pathname !== '/') {
    throw new Error('serverUrl must be a loopback HTTP origin');
  }
  return url.href;
}
const post = async (base, route, body) => {
  const response = await fetch(new URL(route, base), { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
};
const get = async (base, route) => {
  const response = await fetch(new URL(route, base), { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

async function enqueue(client, base, room, seat, move, attackIndex) {
  client.attack(move?.from, move?.to, move?.half, attackIndex);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const error = client.drain('gio_error').find((event) => event.args[1]?.attackIndex === attackIndex);
    if (error) return { rejected: error.args[1].reason };
    const view = await get(base, `api/rooms/${room}/view?player=${seat}`);
    if (view.acceptedAttackIndex >= attackIndex) return { accepted: true };
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('move admission barrier timed out');
}

export async function playServerGame(spec, roster, outputDir, options = {}) {
  if (!safeId.test(spec.id)) throw new Error('invalid game id');
  const count = spec.players.length;
  if (count < MIN_PLAYERS || count > MAX_ENGINE_PLAYERS || new Set(spec.players).size !== count) throw new Error(`games require ${MIN_PLAYERS}-${MAX_ENGINE_PLAYERS} distinct roster entries`);
  const map = normalizeMapSpec(spec.map, count), policy = checkedPolicy(options.policy);
  if (spec.format !== classifyMatch(count, map.teams)) throw new Error('format does not match seat count');
  const matchKind = classifyMatch(count, map.teams);
  fs.mkdirSync(outputDir, { recursive: true });
  const clients = [], rpcs = [], identities = spec.players.map(() => randomUUID()), surrendered = new Set();
  const stats = spec.players.map(() => ({ steps: 0, pass: 0, late: 0, wallMs: 0, maxWallMs: 0, computeMs: 0, invalid: 0, rejected: 0,
    engineInvalid: 0, contested: 0, moves: 0, surrenders: 0, wallSamplesMs: [], computeSamplesMs: [], latencySamplesTruncated: false }));
  const result = { id: spec.id, format: spec.format, matchKind, mapId: spec.map.id, mapSeed: spec.map.seed ?? spec.seed, mode: map.mode,
    players: spec.players, valid: false, winner: null, censor: null, eliminatedAt: spec.players.map(() => null), stats,
    startupMs: [], profiles: [], reportedOptions: [], implementations: [],
    budgets: spec.players.map((id) => roster.find((entry) => entry.id === id)?.init ?? {}),
    versions: spec.players.map((id) => roster.find((entry) => entry.id === id)?.version ?? null) };
  const fd = fs.openSync(path.join(outputDir, `${spec.id}.jsonl`), 'wx');
  const write = (entry) => fs.writeSync(fd, JSON.stringify(entry) + '\n');
  let owned, base, roomState, observations, replayId;
  const room = `eval-${randomUUID().slice(0, 18)}`;
  const ownerIdentity = () => identities[clients.findIndex((_, seat) => !surrendered.has(seat)
    && !observations?.[seat]?.scores.find((score) => score.i === seat)?.dead)];
  const control = (action, extra = {}) => post(base, `api/rooms/${room}/control`, { privateId: ownerIdentity(), action, ...extra });
  try {
    if (options.serverUrl) base = serverBase(options.serverUrl);
    else {
      owned = createLocalServer({ port: options.port ?? 0, autoTick: false, replayDir: path.join(outputDir, 'replays') });
      base = (await owned.start()).url;
    }
    result.serverUrl = base; result.room = room;
    write({ kind: 'header', spec, policy, source: sourceVersion(), serverUrl: base, room });
    for (let seat = 0; seat < count; seat++) {
      const entry = roster.find((e) => e.id === spec.players[seat]);
      if (!entry || !Array.isArray(entry.command) || !entry.command.length) throw new Error('missing adapter command');
      const rpc = new RpcClient(entry.command, entry.cwd ?? options.adapterCwd ?? toolDir,
        path.join(outputDir, `${spec.id}-${seat}.stderr.log`));
      rpcs.push(rpc);
      const init = await rpc.request({ ...(entry.init ?? {}), kind: 'init', gameId: spec.id, playerIndex: seat, playerCount: count,
        matchKind, ...(map.teams ? { teams: [...map.teams] } : {}),
        modifiers: modeModifiers(map.mode), ...Object.fromEntries(terrainKinds.map(key => [key, map[key] ?? []])),
        width: map.width, height: map.height, mode: map.mode, seed: spec.seed + seat * 7919 }, policy.initWatchdogMs);
      if (init.response.ready !== true) throw new Error(`adapter not ready: ${entry.id}`);
      result.startupMs.push(init.wallMs); write({ kind: 'init', seat, wallMs: init.wallMs, response: init.response });
      result.reportedOptions.push(init.response.options ?? null);
      result.implementations.push(init.response.implementation ?? null);
      result.profiles.push(init.response.profile ?? entry.profile ?? null);
      const client = new ProtocolClient(`${base.replace('http:', 'ws:')}socket.io/?EIO=4&transport=websocket`, `seat-${seat}`);
      clients.push(client); await client.connect(); await client.joinAndName(room, identities[seat], entry.id.slice(0, 24));
      if (seat === 0) await post(base, `api/rooms/${room}/options`, { privateId: identities[0], players: count });
    }
    await post(base, `api/rooms/${room}/options`, { privateId: identities[0], seed: spec.map.seed ?? spec.seed });
    await post(base, `api/rooms/${room}/scenario`, { privateId: identities[0], scenario: { version: 1, id: spec.id, title: spec.id, map } });
    for (const client of clients) client.send('set_force_start', room, true);
    const starts = await Promise.all(clients.map((c) => c.waitFor('game_start')));
    replayId = starts[0].args[0].replay_id; result.replayId = replayId;
    await control('pause');
    observations = (await Promise.all(clients.map((c) => c.waitFor('game_update')))).map((event) => decodeMap(event.args[0]));
    roomState = await get(base, `api/rooms/${room}`);
    write({ kind: 'gameStart', replayId, turn: observations[0].turn });
    while (roomState.phase === 'playing' && observations[0].turn <= policy.maxTurns) {
      const turn = observations[0].turn, raw = [], moves = [], timings = [], admissions = [];
      for (let seat = 0; seat < count; seat++) {
        const alive = !surrendered.has(seat) && !observations[seat].scores.find((score) => score.i === seat)?.dead;
        if (!alive) { raw.push(null); moves.push(null); timings.push(null); admissions.push(null); continue; }
        const observation = { ...observations[seat], playerIndex: seat, playerCount: count, matchKind,
          teams: map.teams ?? Array.from({ length: count }, (_, i) => i) };
        const { response, wallMs } = await rpcs[seat].request({ kind: 'step', turn, observation }, policy.hardWatchdogMs);
        if (!Object.hasOwn(response, 'move') || (response.surrender !== undefined && typeof response.surrender !== 'boolean')) throw new Error('invalid adapter response');
        const stat = stats[seat], late = wallMs > policy.deadlineMs;
        stat.steps++; stat.wallMs += wallMs; stat.maxWallMs = Math.max(stat.maxWallMs, wallMs);
        if (stat.wallSamplesMs.length < MAX_LATENCY_SAMPLES) stat.wallSamplesMs.push(millis(wallMs));
        else stat.latencySamplesTruncated = true;
        if (Number.isFinite(response.computeMs)) {
          stat.computeMs += response.computeMs;
          if (stat.computeSamplesMs.length < MAX_LATENCY_SAMPLES) stat.computeSamplesMs.push(millis(response.computeMs));
          else stat.latencySamplesTruncated = true;
        }
        if (late) stat.late++;
        if (!late && response.move === null && response.surrender !== true) stat.pass++;
        raw.push(response.move); moves.push(late ? null : response.move); timings.push({ wallMs, late, computeMs: response.computeMs ?? null });
        if (response.surrender === true && !late) {
          clients[seat].leaveGame(); await clients[seat].waitFor('queue_left'); surrendered.add(seat);
          stat.surrenders++;
          result.eliminatedAt[seat] ??= turn;
          admissions.push({ surrendered: true });
        } else if (!late && response.move !== null) {
          const admission = await enqueue(clients[seat], base, room, seat, response.move, turn);
          if (admission.rejected) { stat.invalid++; stat.rejected++; }
          admissions.push(admission);
        } else admissions.push(null);
      }
      roomState = await get(base, `api/rooms/${room}`);
      if (roomState.phase === 'playing') {
        const stepped = await control('step');
        for (let seat = 0; seat < count; seat++) {
          if (surrendered.has(seat)) continue;
          const update = await clients[seat].waitFor('game_update', (e) => e.args[0].turn === stepped.control.turn);
          observations[seat] = decodeMap(update.args[0]);
          const outcome = update.args[0].localOutcome?.kind;
          if (outcome === 'executed') stats[seat].moves++;
          else if (outcome === 'contested') stats[seat].contested++;
          else if (outcome && !['pass', 'dead', 'surrender'].includes(outcome)) { stats[seat].invalid++; stats[seat].engineInvalid++; }
        }
        const current = observations.find((_, seat) => !surrendered.has(seat));
        for (let seat = 0; seat < count; seat++) {
          if ((surrendered.has(seat) || current?.scores.find((s) => s.i === seat)?.dead) && result.eliminatedAt[seat] === null) result.eliminatedAt[seat] = turn;
        }
        // Keep one common turn even after the original seat zero has surrendered.
        if (current) observations[0] = { ...observations[0], turn: current.turn };
      }
      write({ kind: 'tick', turn, raw, moves, timings, admissions, observationHashes: observations.map(hash) });
      roomState = await get(base, `api/rooms/${room}`);
      for (const client of clients) { client.raw.length = 0; client.queue.length = 0; }
      if (options.progress && turn % 100 === 0) options.progress({ id: spec.id, turn });
    }
    if (roomState.phase === 'playing') { await control('abort', { reason: 'turn_cap' }); roomState = await get(base, `api/rooms/${room}`); }
    if (roomState.control?.archiveError || !roomState.result || (roomState.result.winner === null
      && !['turn_cap', '1000_ticks_without_effective_moves', 'no_active_players'].includes(roomState.result.censorReason))) {
      throw new Error(`server ended abnormally: ${roomState.result?.censorReason ?? 'missing result'}`);
    }
    result.valid = true;
    result.winner = roomState.result?.winner ?? null;
    if (hasAllies(map.teams)) Object.assign(result, { teams: [...map.teams], winningTeam: roomState.result.winningTeam ?? null, winners: roomState.result.winners ?? [] });
    result.censor = result.winner === null ? roomState.result?.censorReason ?? 'unknown_end' : null;
    result.turn = roomState.result?.turn ?? observations[0].turn;
    result.endReason = result.winner !== null ? 'winner' : result.censor;
  } catch (error) {
    result.error = String(error.stack ?? error);
    if (base && clients.length) try { await control('abort', { reason: 'adapter_failure' }); } catch { /* room may not have started */ }
  } finally {
    result.seatMetadata = spec.players.map((id, seat) => ({ id, profile: result.profiles[seat] ?? null,
      implementation: result.implementations[seat] ?? null, options: result.reportedOptions[seat] ?? null,
      declaredVersion: result.versions[seat] ?? null, declaredInit: result.budgets[seat] ?? null }));
    result.replayId = replayId ?? null;
    result.turn ??= observations?.[0]?.turn ?? null;
    write({ kind: 'result', result }); fs.fsyncSync(fd); fs.closeSync(fd);
    fs.writeFileSync(path.join(outputDir, `${spec.id}.result.json`), JSON.stringify(result, null, 2));
    await Promise.allSettled(rpcs.map((rpc) => rpc.close()));
    await Promise.allSettled(clients.map((client) => client.close()));
    if (owned) await owned.stop();
  }
  return result;
}

function fingerprints(manifest) {
  const files = { server: sourceVersion() };
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules', '__pycache__', '.venv', 'venv'].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file); else if (entry.isFile()) files[file] = hash(fs.readFileSync(file));
    }
  };
  for (const dir of manifest.sourceDirs) visit(dir);
  for (const entry of manifest.roster) for (const arg of entry.command) {
    const file = path.resolve(entry.cwd ?? manifest.adapterCwd, arg);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) files[file] = hash(fs.readFileSync(file));
  }
  for (const file of [fileURLToPath(import.meta.url), fileURLToPath(new URL('socket-client.mjs', import.meta.url)),
    ...['schedule.mjs', 'standings.mjs', 'rpc-client.mjs', 'maps.mjs'].map((f) => path.join(toolDir, 'referee', f))]) files[file] = hash(fs.readFileSync(file));
  return files;
}

export function freezeTournament(config, configDir) {
  const resolve = (name) => path.resolve(configDir, name);
  const roster = JSON.parse(fs.readFileSync(resolve(config.rosterFile), 'utf8'));
  if (!Array.isArray(roster) || new Set(roster.map((e) => e.id)).size !== roster.length) throw new Error('invalid roster');
  for (const entry of roster) {
    if (!safeId.test(entry.id) || !Array.isArray(entry.command) || !entry.command.length || entry.command.some((arg) => typeof arg !== 'string')) throw new Error('invalid roster entry');
    if (entry.profile !== undefined && (typeof entry.profile !== 'string' || !entry.profile)) throw new Error('invalid roster profile');
    if (entry.cwd) entry.cwd = resolve(entry.cwd);
  }
  const format = config.format ?? 'all';
  if (!['all', 'duel', 'ffa', 'team'].includes(format)) throw new Error('invalid format');
  const original = config.scheduleFile ? JSON.parse(fs.readFileSync(resolve(config.scheduleFile), 'utf8')) : makeSchedule(roster).filter((spec) => spec.map.mode === 'standard');
  const schedule = original.filter((spec) => format === 'all' || spec.format === format).map((spec, index) => {
    const count = spec.players.length;
    normalizeMapSpec(spec.map, count);
    if (count < MIN_PLAYERS || count > MAX_ENGINE_PLAYERS || new Set(spec.players).size !== count || spec.players.some((id) => !roster.some((entry) => entry.id === id))
      || spec.format !== classifyMatch(count, spec.map?.teams) || !Number.isSafeInteger(spec.seed)) throw new Error('invalid schedule');
    return { ...spec, sourceId: spec.id, id: `g${String(index + 1).padStart(4, '0')}-${hash(spec).slice(0, 12)}` };
  });
  if (!schedule.length) throw new Error('empty schedule');
  const runDir = resolve(config.runDir);
  fs.mkdirSync(runDir, { recursive: true });
  const manifest = { version: 1, createdAt: new Date().toISOString(), roster, schedule, policy: checkedPolicy(config.policy),
    adapterCwd: config.adapterCwd ? resolve(config.adapterCwd) : path.resolve(configDir),
    sourceDirs: (config.sourceDirs ?? []).map(resolve), serverUrl: config.serverUrl ? serverBase(config.serverUrl) : null,
    port: config.port ?? 0 };
  manifest.files = fingerprints(manifest);
  manifest.integrity = hash(manifest);
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return { runDir, manifest };
}

export async function runTournament(runDir, progress) {
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  const { integrity, ...content } = manifest;
  if (hash(content) !== integrity || hash(manifest.files) !== hash(fingerprints(manifest))) throw new Error('frozen sources or manifest changed; use a new run');
  const games = [];
  for (const spec of manifest.schedule) {
    const filename = path.join(runDir, `${spec.id}.result.json`);
    let result;
    if (fs.existsSync(filename)) result = JSON.parse(fs.readFileSync(filename, 'utf8'));
    else {
      result = await playServerGame(spec, manifest.roster, runDir, { ...manifest, progress });
      if (progress) progress({ id: spec.id, valid: result.valid, winner: result.winner, censor: result.censor });
    }
    games.push(result);
    const summary = buildSummary(manifest, games);
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(runDir, 'report.md'), report(summary));
    if (!result.valid) throw new Error(`invalid game ${spec.id}: ${result.error}; inspect its logs before continuing`);
  }
  return buildSummary(manifest, games);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, filename] = process.argv.slice(2);
  if (command === 'freeze') {
    const configFile = path.resolve(filename);
    const { runDir, manifest } = freezeTournament(JSON.parse(fs.readFileSync(configFile, 'utf8')), path.dirname(configFile));
    console.log(JSON.stringify({ runDir, planned: manifest.schedule.length, integrity: manifest.integrity }));
  } else if (command === 'run') {
    const summary = await runTournament(path.resolve(filename), (progress) => console.log(JSON.stringify(progress)));
    console.log(JSON.stringify({ finished: summary.finished, planned: summary.planned, valid: summary.valid }));
  } else throw new Error('Usage: node tournament.mjs freeze config.json | run run-dir');
}
