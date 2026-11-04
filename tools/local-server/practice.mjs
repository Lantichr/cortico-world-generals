#!/usr/bin/env node
import { hasAllies, normalizeTeams } from '../../src/teams.ts';
/** Launch local companion seats; human seats enter first and retain room ownership. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { profiles, profileAliases, resolveProfile, assertSupported } from './practice/profiles.mjs';
import { localOrigin, startCompanion } from './practice/companion.mjs';

export function parsePracticeArgs(argv) {
  const options = { bots: ['city-half-1'], humanSeats: 1, room: 'practice', port: 3090, tickMs: 500, policyOptions: {} };
  const integers = { '--human-seats': ['humanSeats', 0, 31], '--port': ['port', 0, 65535], '--tick-ms': ['tickMs', 100, 5000] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '--list') { options[arg.slice(2)] = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    if (arg === '--bots') options.bots = value.split(',');
    else if (arg === '--teams') options.teams = value.split(',').map(team => Number(team) - 1);
    else if (arg === '--room') options.room = value;
    else if (arg === '--server') options.serverUrl = localOrigin(value);
    else if (arg === '--python') options.policyOptions.pythonExecutable = value;
    else if (arg === '--log-dir') options.logDir = path.resolve(value);
    else if (integers[arg]) {
      const [key, min, max] = integers[arg], number = Number(value);
      if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`Invalid ${arg}`);
      options[key] = number;
    } else throw new Error(`Unknown option ${arg}`);
  }
  return options;
}

export async function startPractice(options = {}) {
  const bots = (options.bots ?? ['city-half-1']).map(resolveProfile), humanSeats = options.humanSeats ?? 1, count = bots.length + humanSeats;
  if (!bots.length || !Number.isSafeInteger(humanSeats) || humanSeats < 0 || count < 2 || count > 32)
    throw new Error('Choose known profiles and human seats totaling 2-32 players');
  const teams = normalizeTeams(options.teams, count);
  if (hasAllies(teams)) for (const profile of bots) assertSupported(profile, { teams });
  const room = options.room ?? 'practice';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(room)) throw new Error('Invalid room name');
  const onEvent = options.onEvent ?? (() => {}), companions = [];
  let owned = null, stopped = false, timer = null, checking = false, launched = false, settling = false, admitting = null, stopPromise = null;
  let resolveJoined, rejectJoined;
  const joined = new Promise((resolve, reject) => { resolveJoined = resolve; rejectJoined = reject; });
  // A caller may inspect the session before awaiting admission.
  joined.catch(() => {});
  const logDir = path.resolve(options.logDir ?? path.join('data', 'practice', randomUUID()));
  let base;
  try {
    if (options.serverUrl) base = localOrigin(options.serverUrl);
    else {
      const { createLocalServer } = await import('./server.mjs');
      owned = createLocalServer({ ...options.serverOptions, port: options.port ?? 3090, tickMs: options.tickMs ?? 500, defaultPlayers: count, ...(hasAllies(teams) ? { defaultTeams: teams } : {}),
        replayDir: options.replayDir ?? path.join('data', 'replays') });
      base = (await owned.start()).url;
    }
  } catch (error) { await owned?.stop(); throw error; }
  const emit = event => onEvent(event);
  const fail = error => {
    if (stopped) return;
    rejectJoined(error); emit({ kind: 'failure', message: String(error.message ?? error) });
    void stop();
  };
  async function check() {
    if (stopped || checking || launched) return;
    checking = true;
    try {
      const response = await fetch(new URL(`api/rooms/${room}`, base), { signal: AbortSignal.timeout(5000) });
      const lobby = response.status === 404 ? null : await response.json();
      if (response.status !== 404 && !response.ok) throw new Error(lobby.error ?? `HTTP ${response.status}`);
      if (options.serverUrl && options.teams && (!lobby || JSON.stringify(lobby.teams ?? Array.from({ length: count }, (_, i) => i)) !== JSON.stringify(teams))) throw new Error('Configure matching teams in the existing server lobby before starting practice');
      if (lobby && lobby.phase !== 'lobby') throw new Error('Room is already playing or ended; select a lobby room');
      const branchLive = Array.isArray(lobby?.branch?.liveSeats) ? lobby.branch.liveSeats.length : null;
      const required = branchLive ?? lobby?.maxPlayers ?? count;
      if (lobby && branchLive !== null && required !== count) {
        throw new Error(`Branch room has ${required} live seats; start practice with ${required} total players`);
      }
      if (lobby && branchLive === null && lobby.maxPlayers !== count) return;
      const connectedHumans = lobby ? lobby.players.filter((player) => player.connected && !player.dead).length : 0;
      if (humanSeats && connectedHumans < humanSeats) return;
      const occupied = branchLive === null ? (lobby?.players.length ?? 0) : connectedHumans;
      if (occupied + bots.length > required) throw new Error('Not enough free live seats for these companions');
      launched = true;
      clearInterval(timer); timer = null;
      for (let i = 0; i < bots.length && !stopped; i++) {
        const profile = bots[i];
        admitting = startCompanion({ serverUrl: base, room, profile, label: `[Bot] ${profiles[profile].label} ${i + 1}`,
          logDir, policyOptions: options.policyOptions, onEvent: event => {
            emit(event); if (event.kind === 'failure') fail(new Error(event.message));
          } });
        const companion = await admitting;
        admitting = null;
        if (stopped) { await companion.stop(); return; }
        companions.push(companion);
      }
      if (stopped) { await Promise.allSettled(companions.map(c => c.stop())); return; }
      settling = true; resolveJoined(companions);
      emit({ kind: 'ready', room, bots, players: count,
        ...(branchLive !== null ? { slotCount: lobby?.maxPlayers ?? count, liveSeats: lobby?.branch?.liveSeats ?? [] } : {}) });
    } catch (error) { fail(error); }
    finally { checking = false; }
  }
  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    clearInterval(timer); timer = null;
    if (!settling) rejectJoined(new Error('Practice stopped before companion admission'));
    stopPromise = (async () => {
      await admitting?.then(c => c.stop(), () => {});
      await Promise.allSettled(companions.map(c => c.stop()));
      await owned?.stop();
    })();
    return stopPromise;
  }
  timer = setInterval(() => { void check(); }, 200);
  emit({ kind: 'waiting', room, serverUrl: base, humanSeats, players: count,
    url: new URL(`games/${room}`, base).href, viewerUrl: new URL(`viewer/${room}?player=0`, base).href });
  void check();
  return { serverUrl: base, room, joined, stop, companions, server: owned };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parsePracticeArgs(process.argv.slice(2));
    if (options.help || options.list) {
      console.log('用法: node practice.mjs [--bots city-half-1,naive,easy,medium,hard] [--human-seats 1] [--room practice]');
      console.log('团队分配: --teams 1,1,2,2；已有服务器须先在大厅配置同样分队。');
      console.log('新建服务器: --port 3090 --tick-ms 500；加入已有服务器: --server http://127.0.0.1:3090/');
      console.log('Python 路径: --python <命令或完整路径>；输出目录: --log-dir <目录>；人数合计须为 2-32。');
      for (const [id, info] of Object.entries(profiles)) console.log(`${id}: ${info.implementation}`);
      for (const [alias, id] of Object.entries(profileAliases)) console.log(`${alias} -> ${id}`);
    } else {
      const session = await startPractice({ ...options, onEvent: event => {
        if (event.kind === 'waiting') {
          console.log(`玩家页面: ${event.url}\n展示画面: ${event.viewerUrl}`);
          console.log(event.humanSeats ? `等待 ${event.humanSeats} 位真人先加入 ${event.players} 人大厅；陪练随后加入并准备。` : '正在加入机机对局。');
        } else if (['joined', 'initialized', 'ready', 'ended', 'failure'].includes(event.kind)) console.log(JSON.stringify(event));
        if (event.kind === 'failure') process.exitCode = 1;
      } });
      const stop = async () => { await session.stop(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      session.joined.catch(() => {});
      console.log('按 Ctrl+C 停止陪练及本命令创建的服务器。');
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
