/** A loopback seat with an isolated policy worker, current-frame checks and one outstanding move. */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProtocolClient, decodeMap } from '../socket-client.mjs';
import { RpcClient } from '../referee/rpc-client.mjs';
import { assertSupported, profiles, resolveProfile } from './profiles.mjs';

export function localOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new Error('Use a loopback HTTP server origin');
  return url.href;
}

class CompanionClient extends ProtocolClient {
  onPacket(text) { super.onPacket(text); this.raw.length = 0; }
  deliver(event) { super.deliver(event); this.receive?.(event); if (this.admitted) this.queue.length = 0; }
}

export async function startCompanion({ serverUrl, room, profile, label, logDir, policyOptions = {}, onEvent = () => {} }) {
  const base = localOrigin(serverUrl);
  profile = resolveProfile(profile);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(room)) throw new Error('Invalid room name');
  fs.mkdirSync(logDir, { recursive: true });
  const events = new EventEmitter(), identity = randomUUID(), logId = randomUUID(), name = label ?? `[Bot] ${profiles[profile].label}`;
  const url = `${base.replace('http:', 'ws:')}socket.io/?EIO=4&transport=websocket`;
  let client = null;
  const stats = { decisions: 0, sent: 0, stale: 0, waits: 0, processed: 0, timeouts: 0, reconnects: 0 };
  let worker = null, initialized = null, game = null, latest = null, pending = null, generation = 0, controlEpoch = 0,
    paused = false, busy = false, stopped = false, joined = false, attemptedTurn = -1, attackIndex = 0,
    reconnectTimer = null, reconnectAttempt = 0;
  const closing = new Set();
  let stopPromise = null;
  const emit = (kind, details = {}) => { const event = { kind, profile, name, gameId: game?.gameId ?? null, ...details }; onEvent(event); events.emit(kind, event); };
  function closeWorker() {
    const old = worker; worker = null;
    if (!old) return;
    const promise = old.close().catch(() => {}).finally(() => closing.delete(promise));
    closing.add(promise);
  }
  function fail(error) {
    if (stopped) return;
    emit('failure', { message: String(error.message ?? error) });
    void stop();
  }
  async function pump() {
    if (busy || stopped || paused || !game || !latest || pending || latest.turn <= attemptedTurn) return;
    busy = true;
    const epoch = generation, control = controlEpoch, frame = latest, current = worker;
    attemptedTurn = frame.turn;
    try {
      await initialized;
      if (epoch !== generation || control !== controlEpoch || stopped || paused || latest.turn !== frame.turn) { stats.stale++; return; }
      const { response } = await current.request({ kind: 'step', observation: { ...frame, playerIndex: game.playerIndex,
        playerCount: game.playerCount, matchKind: game.matchKind } },
        (policyOptions.pythonTimeoutMs ?? 5000) + 5000);
      stats.decisions++;
      if (epoch !== generation || control !== controlEpoch || stopped || paused || latest.turn !== frame.turn) { stats.stale++; return; }
      emit('decision', { turn: frame.turn, move: response.move, reason: response.reason, task: response.task, execution: response.execution });
      if (response.move === null) { stats.waits++; return; }
      const m = response.move, size = frame.width * frame.height;
      if (!m || !Number.isSafeInteger(m.from) || !Number.isSafeInteger(m.to) || typeof m.half !== 'boolean'
        || m.from < 0 || m.to < 0 || m.from >= size || m.to >= size
        || Math.abs(m.from % frame.width - m.to % frame.width) + Math.abs(Math.floor(m.from / frame.width) - Math.floor(m.to / frame.width)) !== 1
        || frame.terrain[m.from] !== game.playerIndex || frame.armies[m.from] < 2)
        throw new Error('Policy returned an invalid departure');
      const sentIndex = ++attackIndex;
      client.attack(m.from, m.to, m.half, sentIndex);
      pending = { attackIndex: sentIndex, turn: frame.turn };
      stats.sent++;
      emit('sent', { turn: frame.turn, attackIndex: sentIndex, move: m });
    } catch (error) { if (epoch === generation && !stopped) fail(error); }
    finally { busy = false; queueMicrotask(() => { void pump(); }); }
  }
  function end(reason) {
    const active = !!game || !!worker;
    const gameId = game?.gameId ?? null;
    generation++; game = latest = pending = initialized = null; attemptedTurn = -1;
    closeWorker(); if (active) emit('ended', { reason, gameId });
  }
  function receive({ name: event, args }) {
    if (stopped) return;
    try {
      const active = client;
      if (!active) return;
      if (event === 'queue_update' && joined) {
        const lobby = args[0];
        assertSupported(profile, { modifiers: lobby.options?.modifiers, teams: lobby.teams,
          ...Object.fromEntries((lobby.options?.localTerrain ?? []).map(key => [key, [0]])) });
        if (!lobby.isForcing) active.ready_(room);
      } else if (event === 'game_start') {
        end('new_game');
        const start = args[0], count = start.usernames.length;
        game = { ...start, gameId: start.replay_id, playerCount: count, matchKind: start.options?.matchKind,
          modifiers: start.options?.modifiers ?? [] };
        assertSupported(profile, game);
        paused = false; attackIndex = 0;
        const epoch = generation;
        worker = new RpcClient([process.execPath, fileURLToPath(new URL('./rpc-agent.mjs', import.meta.url)), '--profile', profile],
          fileURLToPath(new URL('../', import.meta.url)), path.join(logDir, `${logId}-${generation}.stderr.log`));
        initialized = worker.request({ ...policyOptions, ...game, kind: 'init' }, 30000).then(({ response }) => {
          if (response.ready !== true) throw new Error('Policy initialization failed');
          if (epoch === generation) emit('initialized', { implementation: response.implementation, options: response.options });
        });
        initialized.catch(error => { if (epoch === generation) fail(error); });
        emit('started', { gameId: game.gameId, playerIndex: game.playerIndex });
      } else if (event === 'game_update' && game) {
        latest = decodeMap(args[0]);
        attackIndex = Math.max(attackIndex, latest.attackIndex ?? 0);
        if (pending && latest.attackIndex >= pending.attackIndex) { stats.processed++; pending = null; }
        if (pending && latest.turn - pending.turn >= 3) {
          active.clearMoves(); stats.timeouts++; pending = null; emit('unconfirmed', { turn: latest.turn });
        }
        active.raw.length = 0; active.queue.length = 0;
        void pump();
      } else if (event === 'game_control') {
        const next = !!args[0].paused;
        if (next !== paused) controlEpoch++;
        paused = next;
      }
      else if (['game_lost', 'game_won', 'game_over', 'game_aborted'].includes(event)) end(event);
      else if (event === 'gio_error') fail(new Error(String(args[0])));
    } catch (error) { fail(error); }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const attempt = reconnectAttempt++;
    const delay = Math.min(5000, 300 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 200);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; void reconnect(); }, delay);
  }

  async function reconnect() {
    if (stopped) return;
    const next = new CompanionClient(url, name);
    client = next; next.receive = receive;
    try {
      await next.connect();
      next.ws.on('close', () => onClose(next));
      next.send('join_private', room, identity);
      await next.waitFor('joined', () => true, 3000);
      joined = true; next.admitted = true; next.queue.length = 0;
      reconnectAttempt = 0; stats.reconnects++;
      emit('reconnected', { room });
    } catch (error) {
      if (client === next) client = null;
      try { await next.close(); } catch {}
      if (!stopped) { emit('reconnect_failure', { message: String(error.message ?? error) }); scheduleReconnect(); }
    }
  }

  function onClose(closed) {
    if (client !== closed || stopped) return;
    client = null;
    generation++; game = latest = pending = initialized = null; attemptedTurn = -1;
    closeWorker();
    emit('disconnected', { room });
    scheduleReconnect();
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true; generation++; game = latest = pending = null;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    closeWorker();
    stopPromise = (async () => {
      const active = client;
      if (active?.ready) try { active.leaveGame(); } catch {}
      if (active) await active.close();
      await Promise.allSettled([...closing]);
    })();
    return stopPromise;
  }
  try {
    const initial = new CompanionClient(url, name);
    client = initial; initial.receive = receive;
    await initial.connect();
    initial.ws.on('close', () => onClose(initial));
    const admission = await initial.joinAndName(room, identity, name);
    assertSupported(profile, { modifiers: admission.update.args[0].options?.modifiers, teams: admission.update.args[0].teams,
      ...Object.fromEntries((admission.update.args[0].options?.localTerrain ?? []).map(key => [key, [0]])) });
    joined = true; initial.admitted = true; initial.queue.length = 0; initial.ready_(room);
    emit('joined', { room });
  } catch (error) { await stop(); throw error; }
  return { events, stats, stop, get state() { return { stopped, paused, playing: !!game, turn: latest?.turn ?? null, pending: pending && { ...pending } }; } };
}
