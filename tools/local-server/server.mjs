import { hasAllies, normalizeTeams, matchKind } from '../../src/teams.ts';
/**
 * Loopback Generals-compatible server: HTTP page routes, Engine.IO 4 / Socket.IO default namespace,
 * rooms, replay branches, the frozen Referee tick loop, clock controls and participant-scoped durable fog replays.
 */

import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { MIN_MAP_SIDE, MAX_MAP_SIDE } from './maps.mjs';
import { MAX_SCENARIO_BYTES, normalizeScenario, presetScenario, scenarioPresets, scenarioSummary } from './scenarios.mjs';
import { ruleModes, terrainKinds, modeModifiers } from './rules-engine.mjs';
import { ReplayStore, stateHash } from './replay-store.mjs';
import {
  ReplayBranchError, branchMetadata, buildBranchSeed, createRefereeFromBranchSeed, initialRefereeForReplay,
} from './replay-branch.mjs';
import {
  DEFAULT_PING_INTERVAL, DEFAULT_PING_TIMEOUT, MAX_MESSAGE_BYTES,
  computeMoveError, encodeConnectAck, encodeEvent, encodeOpen, encodePing,
  encodePong, isSafeInteger, normalizeUsername, parseEnginePacket, parseSocketPacket,
  validPrivateId, validRoomName,
} from './protocol.mjs';
import {
  Referee, buildFrame, buildGameStart, buildGameUpdate, createMapSpec, defaultMapFactory,
  mapSizeForPlayers, matchKindForPlayers, normalizeMapSpec, MAX_ENGINE_PLAYERS, MIN_PLAYERS,
} from './referee-adapter.mjs';

const HOST = '127.0.0.1';
const PUBLIC_DIR = new URL('./public/', import.meta.url);
const INDEX_FILE = new URL('index.html', PUBLIC_DIR);
const LANDING_FILE = new URL('landing.html', PUBLIC_DIR);
const STATIC_FILES = new Map([
  ['app.js', { file: new URL('app.js', PUBLIC_DIR), mime: 'text/javascript; charset=utf-8' }],
  ['styles.css', { file: new URL('styles.css', PUBLIC_DIR), mime: 'text/css; charset=utf-8' }],
  ['landing.js', { file: new URL('landing.js', PUBLIC_DIR), mime: 'text/javascript; charset=utf-8' }],
  ['editor-model.mjs', { file: new URL('editor-model.mjs', PUBLIC_DIR), mime: 'text/javascript; charset=utf-8' }],
  ['editor.mjs', { file: new URL('editor.mjs', PUBLIC_DIR), mime: 'text/javascript; charset=utf-8' }],
  ['editor-host.mjs', { file: new URL('editor-host.mjs', PUBLIC_DIR), mime: 'text/javascript; charset=utf-8' }],
  ['editor.css', { file: new URL('editor.css', PUBLIC_DIR), mime: 'text/css; charset=utf-8' }],
]);
const MAX_BODY_BYTES = 16 * 1024;
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
  + "connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function noopLogger() {
  return { info() {}, warn() {}, error() {} };
}

function readInteger(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (!isSafeInteger(value, min, max)) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function normalizeOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) options = {};
  const tickMs = readInteger(options.tickMs, 500, 50, 10_000, 'tickMs');
  const port = readInteger(options.port, 3090, 0, 65_535, 'port');
  const defaultPlayers = options.defaultPlayers ?? 2;
  if (!Number.isSafeInteger(defaultPlayers) || defaultPlayers < MIN_PLAYERS || defaultPlayers > MAX_ENGINE_PLAYERS)
    throw new Error(`defaultPlayers must be an integer from ${MIN_PLAYERS} to ${MAX_ENGINE_PLAYERS}`);
  if (options.host !== undefined && options.host !== HOST) throw new Error(`host must be ${HOST}`);
  return {
    host: HOST,
    port,
    defaultPlayers,
    defaultTeams: options.defaultTeams == null ? null : normalizeTeams(options.defaultTeams, defaultPlayers),
    reconnectGraceMs: readInteger(options.reconnectGraceMs, 30_000, 0, 300_000, 'reconnectGraceMs'),
    tickMs,
    autoTick: options.autoTick !== false,
    replayDir: options.replayDir,
    mapFactory: typeof options.mapFactory === 'function' ? options.mapFactory : defaultMapFactory,
    logger: options.logger && ['info', 'warn', 'error'].every((key) => typeof options.logger[key] === 'function')
      ? options.logger
      : noopLogger(),
    maxRooms: readInteger(options.maxRooms, 32, 1, 1024, 'maxRooms'),
    maxQueue: readInteger(options.maxQueue, 64, 1, 1024, 'maxQueue'),
    maxUsername: readInteger(options.maxUsername, 24, 1, 64, 'maxUsername'),
    maxReplays: readInteger(options.maxReplays, 8, 1, 64, 'maxReplays'),
    maxReplayFrames: readInteger(options.maxReplayFrames, 4000, 1, 20_000, 'maxReplayFrames'),
    branchRoomTtlMs: readInteger(options.branchRoomTtlMs, 600_000, 1_000, 3_600_000, 'branchRoomTtlMs'),
    branchReservationTtlMs: readInteger(options.branchReservationTtlMs, 120_000, 100, 3_600_000, 'branchReservationTtlMs'),
    pingInterval: readInteger(options.pingInterval, DEFAULT_PING_INTERVAL, 1000, 120_000, 'pingInterval'),
    pingTimeout: readInteger(options.pingTimeout, DEFAULT_PING_TIMEOUT, 1000, 120_000, 'pingTimeout'),
  };
}

function censorLabel(reason) {
  if (reason === '1000_ticks_without_effective_moves') return '连续 1000 回合没有有效移动';
  if (reason === 'no_active_players') return '没有仍在场的玩家';
  return reason;
}

/**
 * Creates a server object. Nothing binds until start().
 * tick() is the explicit manual tick injection point used by tests; autoTick drives it in normal play.
 */
export function createLocalServer(options = {}) {
  const cfg = normalizeOptions(options);
  const events = new EventEmitter();
  let archive = null;
  const state = {
    http: null,
    wss: null,
    host: cfg.host,
    port: null,
    rooms: new Map(),
    sockets: new Set(),
    identities: new Map(),
    replays: new Map(),
    nextLobbyIndex: 1,
    stopping: false,
  };

  function baseUrl() {
    return `http://${state.host}:${state.port ?? cfg.port}`;
  }

  function allowedHosts() {
    const port = state.port ?? cfg.port;
    return new Set([`${HOST}:${port}`, `localhost:${port}`]);
  }

  function allowedOrigins() {
    const port = state.port ?? cfg.port;
    return new Set([`http://${HOST}:${port}`, `http://localhost:${port}`]);
  }

  function hostAllowed(request) {
    return allowedHosts().has(request.headers.host ?? '');
  }

  function originAllowed(request) {
    const origin = request.headers.origin;
    if (origin && !allowedOrigins().has(origin)) return false;
    return request.headers['sec-fetch-site'] !== 'cross-site';
  }

  function securityHeaders(extra = {}) {
    return {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      ...extra,
    };
  }

  function sendJson(response, status, value) {
    response.writeHead(status, securityHeaders(JSON_HEADERS)).end(JSON.stringify(value));
  }

  function sendText(response, status, text, mime = 'text/plain; charset=utf-8', extra = {}) {
    response.writeHead(status, securityHeaders({ 'Content-Type': mime, ...extra })).end(text);
  }

  function playerDisplayName(player, index) {
    if (player?.dead) return '已淘汰';
    return player?.username || `玩家 ${index + 1}`;
  }

  function publicPlayer(player, index) {
    const dead = !!player.dead;
    return {
      index,
      name: playerDisplayName(player, index),
      ready: !!player.ready && !dead,
      connected: !dead && !!player.socket && player.socket.ws.readyState === WebSocket.OPEN,
      surrendered: !!player.surrendered,
      dead,
      alive: !dead,
      ...(player.reserved ? { reserved: true } : {}),
    };
  }

  function publicResult(room) {
    const result = room.result;
    if (!result) return null;
    return {
      winner: Number.isInteger(result.winner) ? result.winner : null,
      winnerName: result.winnerName ?? null,
      ...(result.winners ? { winningTeam: result.winningTeam, winners: [...result.winners] } : {}),
      reason: result.reason,
      censorReason: result.censorReason ?? null,
      turn: result.turn ?? null,
      matchKind: room.matchKind ?? matchKindForPlayers(room.maxPlayers),
    };
  }

  function firstConnected(room) {
    return room.players.findIndex((player, index) => !player.dead && player.socket?.ws.readyState === WebSocket.OPEN
      && (room.phase !== 'playing' || (!player.surrendered && room.game.referee.alive[index])));
  }

  function isBranchRoom(room) {
    return !!room?.branchSeed;
  }

  function liveSeats(room) {
    return isBranchRoom(room) ? room.branchSeed.liveSeats : room.players.map((_, index) => index);
  }

  function requiredSeats(room) {
    return isBranchRoom(room) ? room.branchSeed.liveSeats.length : room.maxPlayers;
  }

  /** Branch creators keep ownership while connected; otherwise the normal first-connected rule applies. */
  function ownerIndex(room) {
    if (!room) return 0;
    if (isBranchRoom(room)) {
      const seat = room.branchCreatorSeat;
      const player = room.players[seat];
      if (player && !player.dead && player.socket?.ws.readyState === WebSocket.OPEN) return seat;
    }
    const index = firstConnected(room);
    if (index >= 0) return index;
    if (isBranchRoom(room)) {
      const seat = room.branchCreatorSeat;
      if (Number.isInteger(seat) && room.players[seat] && !room.players[seat].dead) return seat;
    }
    return 0;
  }

  function publicRoom(room) {
    const branch = isBranchRoom(room);
    const includeSeed = room.phase !== 'playing' && !branch;
    return {
      room: room.id,
      roomNumber: room.lobbyIndex,
      phase: room.phase,
      maxPlayers: room.maxPlayers,
      ...(room.teams ? { teams: [...room.teams] } : {}),
      requiredPlayers: requiredSeats(room),
      matchKind: room.matchKind ?? matchKindForPlayers(room.maxPlayers),
      reconnectGraceMs: cfg.reconnectGraceMs,
      mode: room.mode,
      terrain: room.terrain,
      width: room.width,
      height: room.height,
      useDefaultMapSize: room.useDefaultMapSize,
      scenario: scenarioSummary(room.scenario),
      ...(branch ? { branch: { ...room.branch } } : {}),
      owner: ownerIndex(room),
      tickMs: room.tickMs,
      control: controlState(room),
      ...(includeSeed ? { seed: room.seed } : {}),
      players: room.players.map(publicPlayer),
      result: publicResult(room),
    };
  }

  /** queue_update carries the receiver's seat as lobbyIndex and the receiver's own ready vote as isForcing. */
  function queuePayload(room, seat) {
    const names = room.players.map((player, index) => playerDisplayName(player, index));
    const force = room.players.flatMap((player, index) => player.ready && !player.dead ? [index] : []);
    const branch = isBranchRoom(room);
    return {
      playerIndices: room.players.map((_, index) => index),
      playerColors: room.players.map((_, index) => index),
      roomNumber: room.lobbyIndex,
      lobbyIndex: seat,
      lobbyRevision: room.lobbyRevision,
      isForcing: !!room.players[seat]?.ready,
      numPlayers: room.players.length,
      numForce: force,
      playerCap: room.maxPlayers,
      requiredPlayers: requiredSeats(room),
      ...(branch ? { branch: { ...room.branch }, liveSeats: [...room.branchSeed.liveSeats],
        deadSeats: room.players.flatMap((player, index) => player.dead ? [index] : []),
        reservedSeats: room.players.flatMap((player, index) => player.reserved ? [index] : []) } : {}),
      teamSize: hasAllies(room.teams) ? Math.max(...room.teams.map(team => room.teams.filter(value => value === team).length)) : 1,
      teams: room.teams?.slice(0, room.players.length) ?? room.players.map((_, index) => index),
      usernames: names,
      options: {
        map: null,
        width: room.width,
        height: room.height,
        useDefaultMapSize: room.useDefaultMapSize,
        localScenario: scenarioSummary(room.scenario),
        game_speed: room.tickMs / 1000,
        modifiers: modeModifiers(room.mode),
        ...(room.teams ? { localTeams: [...room.teams] } : {}),
        localMode: room.mode,
        localTerrain: room.terrain,
        ...(branch ? { localBranch: { ...room.branch } } : {}),
        matchKind: room.matchKind ?? matchKindForPlayers(room.maxPlayers),
        mountain_density: 0.3,
        public: false,
        players: room.maxPlayers,
        ...(branch ? {} : { seed: room.seed }),
        tickMs: room.tickMs,
      },
      owner: ownerIndex(room),
      bans: [],
      kicks: [],
    };
  }

  function sendEvent(conn, name, args = []) {
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(encodeEvent(name, args));
      return true;
    } catch (error) {
      cfg.logger.warn('socket send failed', { error: String(error) });
      return false;
    }
  }

  function sendGioError(conn, message, detail) {
    const { room, player } = playerFor(conn);
    if (room?.game && player && detail?.event === 'attack') {
      writeJournal(room, { kind: 'command', playerIndex: player.playerIndex, action: 'attack',
        status: 'rejected', attackIndex: detail.attackIndex, reason: detail.reason,
        from: detail.from, to: detail.to, half: detail.half });
    }
    sendEvent(conn, 'gio_error', detail === undefined ? [message] : [message, detail]);
  }

  function sendUsernameError(conn, message) {
    sendEvent(conn, 'error_set_username', [message]);
  }

  function sendQueueLeft(conn) {
    sendEvent(conn, 'queue_left', []);
  }

  function sendJoined(conn, room, playerIndex) {
    sendEvent(conn, 'joined', [{
      room: room.id,
      playerIndex,
      roomNumber: room.lobbyIndex,
      owner: ownerIndex(room),
      lobbyRevision: room.lobbyRevision,
    }]);
  }

  function broadcastLobby(room) {
    if (room.phase !== 'lobby') return;
    room.lobbyRevision++;
    room.players.forEach((player, index) => {
      if (!player.socket) return;
      sendJoined(player.socket, room, index);
      sendEvent(player.socket, 'queue_update', [queuePayload(room, index)]);
    });
  }

  function broadcastEvent(room, name, args) {
    for (const player of room.players) if (player.socket) sendEvent(player.socket, name, args);
  }

  function createRoom(id) {
    const room = {
      id,
      lobbyIndex: state.nextLobbyIndex++,
      lobbyRevision: 0,
      editToken: randomUUID(),
      maxPlayers: cfg.defaultPlayers,
      matchKind: matchKind(cfg.defaultPlayers, cfg.defaultTeams),
      ...(hasAllies(cfg.defaultTeams) ? { teams: [...cfg.defaultTeams] } : {}),
      mode: 'standard',
      terrain: [],
      width: mapSizeForPlayers(cfg.defaultPlayers),
      height: mapSizeForPlayers(cfg.defaultPlayers),
      useDefaultMapSize: true,
      scenario: null,
      seed: randomInt(1, 2_147_483_647),
      tickMs: cfg.tickMs,
      phase: 'lobby',
      players: [],
      game: null,
      result: null,
      branchSeed: null,
      branch: null,
      branchCreatorSeat: null,
      branchCreatorPrivateId: null,
      branchCleanupTimer: null,
      branchReservationTimer: null,
    };
    state.rooms.set(id, room);
    return room;
  }

  function clearBranchCleanup(room) {
    if (room?.branchCleanupTimer) {
      clearTimeout(room.branchCleanupTimer);
      room.branchCleanupTimer = null;
    }
  }

  function clearBranchReservation(room) {
    if (room?.branchReservationTimer) {
      clearTimeout(room.branchReservationTimer);
      room.branchReservationTimer = null;
    }
  }

  function scheduleBranchReservation(room) {
    clearBranchReservation(room);
    if (!isBranchRoom(room) || room.phase !== 'lobby' || state.stopping) return;
    const player = room.players[room.branchCreatorSeat];
    if (!player?.reserved) return;
    const timer = setTimeout(() => {
      room.branchReservationTimer = null;
      if (state.stopping || room.phase !== 'lobby') return;
      const current = room.players[room.branchCreatorSeat];
      if (!current?.reserved) return;
      current.reserved = false;
      current.privateId = null;
      current.username = '';
      current.ready = false;
      room.branchCreatorPrivateId = null;
      broadcastLobby(room);
      if (!room.players.some((entry) => entry.socket)) scheduleBranchCleanup(room);
    }, cfg.branchReservationTtlMs);
    timer.unref?.();
    room.branchReservationTimer = timer;
  }

  function scheduleBranchCleanup(room) {
    clearBranchCleanup(room);
    if (!isBranchRoom(room) || room.phase !== 'lobby' || state.stopping) return;
    if (room.players.some((player) => player.socket)) return;
    const timer = setTimeout(() => {
      room.branchCleanupTimer = null;
      if (state.stopping || room.phase !== 'lobby') return;
      if (!room.players.some((player) => player.socket)) deleteRoom(room);
    }, cfg.branchRoomTtlMs);
    timer.unref?.();
    room.branchCleanupTimer = timer;
  }

  function branchSeat(seed, index, creatorSeat, creatorPrivateId, creatorName) {
    const dead = !seed.seats[index]?.alive;
    const reserved = !dead && index === creatorSeat;
    return {
      privateId: reserved ? creatorPrivateId : null,
      username: reserved ? creatorName : '',
      dead,
      reserved,
      ready: false,
      socket: null,
      connected: false,
      playerIndex: index,
      queue: [],
      lastAccepted: 0,
      lastConsumed: 0,
      resultSent: false,
      surrendered: false,
      disconnectedAt: null,
      reconnectTimer: null,
    };
  }

  /** A branch lobby keeps every original seat; only live seats can be claimed. */
  function createBranchRoom(id, seed, creator, creatorSeat) {
    const room = createRoom(id);
    try {
      room.branchSeed = seed;
      room.branch = branchMetadata(seed);
      room.branchCreatorSeat = creatorSeat;
      room.branchCreatorPrivateId = creator.privateId;
      room.maxPlayers = seed.playerCount;
      room.matchKind = seed.matchKind;
      room.teams = seed.mapSpec.teams ? [...seed.mapSpec.teams] : null;
      room.mode = seed.mapSpec.mode ?? 'standard';
      room.terrain = terrainKinds.filter((key) => seed.mapSpec[key]?.length);
      room.width = seed.mapSpec.width;
      room.height = seed.mapSpec.height;
      room.useDefaultMapSize = false;
      room.scenario = null;
      room.seed = 0;
      room.players = seed.seats.map((_, index) => branchSeat(seed, index, creatorSeat, creator.privateId, creator.name));
      scheduleBranchReservation(room);
      scheduleBranchCleanup(room);
      return room;
    } catch (error) {
      deleteRoom(room);
      throw error;
    }
  }

  function deleteRoom(room) {
    clearRoomTimer(room);
    clearReconnectTimers(room);
    clearBranchCleanup(room);
    clearBranchReservation(room);
    state.rooms.delete(room.id);
  }

  /** Lobby map edit token: rotates when the editable layout changes, never on ready/member updates. */
  function rotateEditToken(room) {
    room.editToken = randomUUID();
    return room.editToken;
  }

  function clearRoomTimer(room) {
    if (room?.game?.tickTimer) {
      clearTimeout(room.game.tickTimer);
      room.game.tickTimer = null;
    }
  }

  function playerFor(conn) {
    const room = conn.roomId ? state.rooms.get(conn.roomId) : null;
    if (!room) return { room: null, player: null };
    const player = room.players.find((entry) => entry.socket === conn);
    return { room, player: player ?? null };
  }

  function removePlayer(room, player) {
    clearReconnectTimer(player);
    const index = room.players.indexOf(player);
    if (index < 0) return;
    if (isBranchRoom(room)) {
      if (player.dead) return;
      if (player.socket?.roomId === room.id) player.socket.roomId = null;
      player.socket = null;
      player.privateId = null;
      player.username = '';
      player.connected = false;
      player.ready = false;
      player.reserved = false;
      player.queue = [];
      player.displaySelected = null;
      player.surrendered = false;
      player.resultSent = false;
      if (room.branchCreatorSeat === index) room.branchCreatorPrivateId = null;
      if (room.phase === 'lobby') broadcastLobby(room);
      if (!room.players.some((entry) => entry.socket)) scheduleBranchCleanup(room);
      return;
    }
    room.players.splice(index, 1);
    if (room.teams) { room.teams = room.scenario?.map.teams ? [...room.scenario.map.teams] : null; room.matchKind = matchKind(room.maxPlayers, room.teams); for (const entry of room.players) entry.ready = false; rotateEditToken(room); }
    if (player.socket?.roomId === room.id) player.socket.roomId = null;
    if (room.players.length === 0) {
      deleteRoom(room);
      return;
    }
    if (room.phase === 'lobby') broadcastLobby(room);
  }

  /** Ended rooms keep their seats so the recorded winner index stays stable until every player leaves. */
  function markLeftInEnded(room, player) {
    clearReconnectTimer(player);
    player.socket = null;
    player.connected = false;
    player.privateId = null;
    player.ready = false;
    player.queue = [];
    if (isBranchRoom(room) && room.players.indexOf(player) === room.branchCreatorSeat) room.branchCreatorPrivateId = null;
    if (room.players.every((entry) => !entry.socket)) {
      deleteRoom(room);
      return;
    }
    const owner = Math.max(0, firstConnected(room));
    for (const entry of room.players) {
      if (!entry.socket) continue;
      sendEvent(entry.socket, 'room_update', [{
        owner,
        phase: room.phase,
        result: publicResult(room),
        roomNumber: room.lobbyIndex,
        lobbyRevision: room.lobbyRevision,
      }]);
    }
  }

  function detachDuringGame(room, player) {
    const index = room.players.indexOf(player);
    if (index < 0) return;
    clearReconnectTimer(player);
    forgetIdentity(player.privateId);
    player.surrendered = true;
    player.connected = false;
    player.socket = null;
    player.privateId = null;
    player.queue = [];
    if (room.game) room.game.surrenderSeats.add(index);
    writeJournal(room, { kind: 'command', action: 'surrender', playerIndex: index, status: 'queued' });
    if (room.players.every((entry) => !entry.socket)) abortGame(room, 'no_active_players');
    else broadcastControl(room);
  }

  function releaseIdentity(conn) {
    if (!conn.identity) return;
    const entry = state.identities.get(conn.identity);
    if (entry && entry.socket === conn) entry.socket = null;
    conn.identity = null;
  }

  function forgetIdentity(privateId) {
    if (!privateId) return;
    const entry = state.identities.get(privateId);
    if (entry && !entry.socket) state.identities.delete(privateId);
  }

  function clearReconnectTimer(player) {
    if (player?.reconnectTimer) {
      clearTimeout(player.reconnectTimer);
      player.reconnectTimer = null;
    }
  }

  function clearReconnectTimers(room) {
    for (const player of room.players) clearReconnectTimer(player);
  }

  function expireReconnect(room, player) {
    if (player.socket) return;
    clearReconnectTimer(player);
    const privateId = player.privateId;
    if (room.phase === 'lobby') removePlayer(room, player);
    else if (room.phase === 'playing') detachDuringGame(room, player);
    else if (room.phase === 'ended') markLeftInEnded(room, player);
    forgetIdentity(privateId);
  }

  function scheduleReconnect(room, player) {
    clearReconnectTimer(player);
    if (!player.socket && cfg.reconnectGraceMs > 0) {
      const timer = setTimeout(() => {
        player.reconnectTimer = null;
        if (!player.socket) expireReconnect(room, player);
      }, cfg.reconnectGraceMs);
      timer.unref?.();
      player.reconnectTimer = timer;
    } else if (!player.socket) {
      queueMicrotask(() => { if (!player.socket) expireReconnect(room, player); });
    }
  }

  function disconnectPlayer(room, player) {
    if (player.socket) {
      const conn = player.socket;
      if (conn.roomId === room.id) conn.roomId = null;
      releaseIdentity(conn);
    }
    player.socket = null;
    player.connected = false;
    player.ready = false;
    player.queue = [];
    player.displaySelected = null;
    player.disconnectedAt = Date.now();
    scheduleReconnect(room, player);
    if (room.phase === 'lobby') {
      broadcastLobby(room);
      if (isBranchRoom(room) && !room.players.some((entry) => entry.socket)) scheduleBranchCleanup(room);
    } else if (room.phase === 'playing') broadcastControl(room);
  }

  function claimReconnect(conn, room, player, privateId) {
    if (room.phase === 'playing' && room.game && !room.game.referee.alive[player.playerIndex]) {
      sendGioError(conn, '该席位已淘汰，不能重连', { reason: 'reconnect_dead' });
      unbindIdentity(conn);
      return;
    }
    clearReconnectTimer(player);
    clearBranchCleanup(room);
    const wasReserved = !!player.reserved;
    if (wasReserved) clearBranchReservation(room);
    player.socket = conn;
    player.connected = true;
    player.disconnectedAt = null;
    player.queue = [];
    player.displaySelected = null;
    player.ready = false;
    if (isBranchRoom(room) && player.reserved && !player.username) {
      player.username = state.identities.get(privateId)?.username || '';
    }
    player.reserved = false;
    conn.roomId = room.id;
    const identityEntry = state.identities.get(privateId);
    if (identityEntry) identityEntry.roomId = room.id;
    if (player.privateId === null) player.privateId = privateId;
    sendJoined(conn, room, room.players.indexOf(player));
    if (room.phase === 'lobby') {
      broadcastLobby(room);
      return;
    }
    if (room.phase !== 'playing' || !room.game) {
      sendGioError(conn, '对局已结束，无法恢复', { reason: 'reconnect_unavailable' });
      return;
    }
    sendEvent(conn, 'game_start', [gameStartPayload(room, room.game, player)]);
    const update = buildGameUpdate(room.game.referee, player.playerIndex, player.lastAccepted);
    update.localOutcome = null;
    sendEvent(conn, 'game_update', [update]);
    sendEvent(conn, 'game_control', [controlState(room)]);
    events.emit('reconnect', { room: room.id, playerIndex: player.playerIndex });
    cfg.logger.info('player reconnected', { room: room.id, playerIndex: player.playerIndex });
  }

  function unbindIdentity(conn) {
    if (!conn.identity) return;
    const entry = state.identities.get(conn.identity);
    if (entry && entry.socket === conn) state.identities.delete(conn.identity);
    conn.identity = null;
  }

  function bindIdentity(conn, privateId) {
    if (conn.identity && conn.identity !== privateId) return { ok: false, message: '连接已绑定其他身份' };
    const existing = state.identities.get(privateId);
    if (existing && existing.socket !== conn && existing.socket?.ws.readyState === WebSocket.OPEN) {
      return { ok: false, message: '该身份已在其他连接使用' };
    }
    const entry = existing ?? { socket: conn, username: '', roomId: null };
    entry.socket = conn;
    state.identities.set(privateId, entry);
    conn.identity = privateId;
    return { ok: true, entry };
  }

  function leaveRoom(conn) {
    const { room, player } = playerFor(conn);
    if (!room || !player) {
      sendQueueLeft(conn);
      conn.roomId = null;
      unbindIdentity(conn);
      return;
    }
    if (room.phase === 'lobby') {
      removePlayer(room, player);
      sendQueueLeft(conn);
      conn.roomId = null;
      unbindIdentity(conn);
      return;
    }
    if (room.phase === 'playing') {
      if (!player.resultSent && !player.surrendered) {
        sendEvent(conn, 'game_lost', [{ killer: null, surrendered: true }]);
        player.resultSent = true;
      }
      sendQueueLeft(conn);
      detachDuringGame(room, player);
      conn.roomId = null;
      unbindIdentity(conn);
      return;
    }
    markLeftInEnded(room, player);
    sendQueueLeft(conn);
    conn.roomId = null;
    unbindIdentity(conn);
  }

  function playerListForStart(room) {
    return room.players.map((player, index) => {
      if (!player.dead && !player.username) player.username = `玩家 ${index + 1}`;
      return player;
    });
  }

  function startable(room) {
    if (room.phase !== 'lobby' || room.players.length !== room.maxPlayers) return false;
    const seats = liveSeats(room);
    if (seats.length < MIN_PLAYERS) return false;
    return seats.every((index) => {
      const player = room.players[index];
      return player && !player.dead && !!player.privateId && player.ready
        && player.socket && player.socket.ws.readyState === WebSocket.OPEN;
    });
  }

  function gameStartPayload(room, game, player) {
    const payload = buildGameStart({
      playerIndex: player.playerIndex,
      players: room.players,
      mapSpec: game.mapSpec,
      replayId: game.replayId,
      tickMs: room.tickMs,
      maxPlayers: room.maxPlayers,
      matchKind: game.matchKind,
      reconnectGraceMs: cfg.reconnectGraceMs,
      scenario: scenarioSummary(room.scenario),
    });
    if (isBranchRoom(room)) payload.turn = game.referee.turn;
    return payload;
  }

  function addReplay(record) {
    state.replays.set(record.id, record);
    while (state.replays.size > cfg.maxReplays) {
      const oldest = state.replays.keys().next().value;
      state.replays.delete(oldest);
    }
  }

  function startGame(room) {
    if (!startable(room)) return false;
    const branch = isBranchRoom(room);
    const players = playerListForStart(room);
    let mapSpec;
    let referee;
    try {
      if (branch) {
        mapSpec = structuredClone(room.branchSeed.mapSpec);
        referee = createRefereeFromBranchSeed(room.branchSeed);
      } else {
        mapSpec = room.scenario ? structuredClone(room.scenario.map)
          : createMapSpec(cfg.mapFactory, { seed: room.seed, players: room.maxPlayers, width: room.width, height: room.height, mode: room.mode, terrain: room.terrain, teams: room.teams });
        if (room.teams) mapSpec = normalizeMapSpec({ ...mapSpec, teams: room.teams }, room.maxPlayers);
        referee = new Referee(mapSpec);
      }
    } catch (error) {
      cfg.logger.error('map creation failed', { error: String(error), room: room.id });
      broadcastEvent(room, 'gio_error', [`无法开始对局：${String(error)}`]);
      return false;
    }
    const replayId = randomUUID();
    const game = {
      mapSpec,
      referee,
      replayId,
      matchKind: branch ? room.branchSeed.matchKind : matchKind(room.maxPlayers, mapSpec.teams),
      branch,
      surrenderSeats: new Set(),
      tickTimer: null,
      tickCount: 0,
      ended: false,
      paused: branch,
      replay: {
        id: replayId,
        roomId: room.id,
        createdAt: Date.now(),
        mapSpec,
        tickMs: room.tickMs,
        matchKind: branch ? room.branchSeed.matchKind : matchKind(room.maxPlayers, mapSpec.teams),
        players: players.map((player, index) => ({ name: playerDisplayName(player, index), color: index, team: mapSpec.teams?.[index] ?? index })),
        frames: [],
        result: null,
        participants: players.flatMap((player, index) => player.privateId && !player.dead
          ? [{ privateId: player.privateId, playerIndex: index }] : []),
        truncated: false,
        ...(branch ? { branchSeed: room.branchSeed } : {}),
      },
    };
    room.phase = 'playing';
    room.game = game;
    room.result = null;
    clearBranchCleanup(room);
    clearBranchReservation(room);
    if (archive) {
      try { archive.begin(game.replay, { seed: room.seed, scenario: scenarioSummary(room.scenario),
        ...(branch ? { branch: room.branch } : {}) }); }
      catch (error) {
        room.phase = 'lobby'; room.game = null;
        cfg.logger.error('replay creation failed', { error: String(error) });
        broadcastEvent(room, 'gio_error', ['无法创建复盘日志，对局未开始']);
        return false;
      }
    }
    rotateEditToken(room);
    players.forEach((player, index) => {
      player.playerIndex = index;
      player.ready = false;
      player.queue = [];
      player.lastAccepted = 0;
      player.lastConsumed = 0;
      player.displaySelected = null;
      player.resultSent = false;
      player.surrendered = false;
      player.connected = !player.dead && !!player.socket;
      player.disconnectedAt = null;
      clearReconnectTimer(player);
    });
    addReplay(game.replay);
    for (const player of players) {
      if (!player.socket) continue;
      sendEvent(player.socket, 'game_start', [gameStartPayload(room, game, player)]);
    }
    for (const player of players) {
      if (!player.socket) continue;
      sendEvent(player.socket, 'game_update', [buildGameUpdate(referee, player.playerIndex, 0)]);
    }
    events.emit('gameStart', {
      room: room.id, replayId, players: players.map((player, index) => ({ index, name: playerDisplayName(player, index) })),
      width: mapSpec.width, height: mapSpec.height, seed: room.seed,
    });
    cfg.logger.info('game started', { room: room.id, players: room.maxPlayers, seed: room.seed, branch });
    broadcastControl(room);
    scheduleRoomTick(room);
    return true;
  }

  function maybeStart(room) {
    if (startable(room)) startGame(room);
  }

  function recordReplayFrame(room, moves, surrenders, attackIndices, outcomes) {
    const replay = room.game?.replay;
    if (!replay) return;
    const frame = {
      turnAfter: room.game.referee.turn,
      moves: moves.map((move) => move ? { from: move.from, to: move.to, half: move.half } : null),
      surrenders: [...surrenders], attackIndices: [...attackIndices],
      outcomes: structuredClone(outcomes), stateHash: stateHash(room.game.referee.snapshot()),
    };
    writeJournal(room, { kind: 'tick', frame });
    if (replay.truncated) return;
    if (replay.frames.length >= cfg.maxReplayFrames) {
      replay.truncated = true;
      return;
    }
    replay.frames.push(frame);
  }

  function writeJournal(room, entry) {
    if (!archive || !room.game || room.game.archiveError) return;
    try { archive.append(room.game.replayId, { turn: room.game.referee.turn, ...entry }); }
    catch (error) {
      room.game.archiveError = String(error);
      cfg.logger.error('replay write failed', { room: room.id, error: String(error) });
      broadcastEvent(room, 'gio_error', ['复盘写入失败']);
      if (entry.kind !== 'result' && !room.game.ended) abortGame(room, 'archive_error');
    }
  }

  function scheduleRoomTick(room) {
    if (!cfg.autoTick || room.phase !== 'playing' || !room.game || room.game.ended || room.game.paused) return;
    clearRoomTimer(room);
    const timer = setTimeout(() => {
      if (state.stopping || !room.game || room.game.ended) return;
      room.game.tickTimer = null;
      try {
        tickRoom(room);
      } catch (error) {
        cfg.logger.error('tick failed', { error: String(error), room: room.id });
        abortGame(room, 'internal_error');
      }
      if (room.game && !room.game.ended) scheduleRoomTick(room);
    }, room.tickMs);
    timer.unref?.();
    room.game.tickTimer = timer;
  }

  function tickRoom(room, manual = false) {
    if (state.stopping) return false;
    const game = room.game;
    if (!game || game.ended || room.phase !== 'playing') return false;
    if (game.paused && !manual) return false;
    const referee = game.referee;
    if (referee.winner !== null) {
      finishGame(room, referee.winner);
      return true;
    }
    if (referee.censorReason) {
      abortGame(room, referee.censorReason);
      return true;
    }
    const count = referee.playerCount;
    const aliveBefore = [...referee.alive];
    const eventsBefore = referee.events.length;
    const moves = Array(count).fill(null);
    const consumed = Array(count).fill(null);
    for (let index = 0; index < count; index++) {
      const player = room.players[index];
      if (!player) continue;
      if (!aliveBefore[index]) {
        player.queue = [];
        continue;
      }
      if (game.surrenderSeats.has(index) || player.surrendered) {
        player.queue = [];
        continue;
      }
      const action = player.queue.shift();
      if (!action) continue;
      moves[index] = { from: action.from, to: action.to, half: action.half };
      player.lastConsumed = action.attackIndex;
      consumed[index] = action.attackIndex;
    }
    const surrenders = [...game.surrenderSeats].sort((a, b) => a - b);
    let outcomes;
    try {
      outcomes = referee.step(moves, surrenders);
    } catch (error) {
      cfg.logger.error('referee rejected tick', { error: String(error), room: room.id });
      abortGame(room, 'referee_error');
      return true;
    }
    game.surrenderSeats.clear();
    game.tickCount++;
    const attackIndices = room.players.map((player) => player?.lastConsumed ?? 0);
    recordReplayFrame(room, moves, surrenders, attackIndices, outcomes ?? []);
    if (game.archiveError) { abortGame(room, 'archive_error'); return true; }
    const newEvents = referee.events.slice(eventsBefore);
    const killers = new Map();
    for (const entry of newEvents) {
      if (entry?.type === 'capture' && Number.isInteger(entry.deadPlayerIndex)) {
        killers.set(entry.deadPlayerIndex, Number.isInteger(entry.capturedByPlayerIndex) ? entry.capturedByPlayerIndex : null);
      }
    }
    for (let index = 0; index < count; index++) {
      const player = room.players[index];
      if (!player) continue;
      const update = buildGameUpdate(referee, index, player.lastConsumed);
      update.localOutcome = outcomes?.[index] ?? null;
      if (player.socket) sendEvent(player.socket, 'game_update', [update]);
      const died = aliveBefore[index] && !referee.alive[index];
      if (died && !player.resultSent) {
        sendEvent(player.socket, 'game_lost', [{
          killer: killers.get(index) ?? null,
          finished: referee.winner !== null || referee.censorReason !== null,
          ...(player.surrendered ? { surrendered: true } : {}),
        }]);
        player.resultSent = true;
      }
      if (!referee.alive[index]) player.queue = [];
    }
    if (aliveBefore.some((alive, index) => alive && !referee.alive[index])) broadcastControl(room);
    events.emit('tick', {
      room: room.id, turn: referee.turn, outcomes: outcomes ?? [], alive: [...referee.alive],
      winner: referee.winner, censorReason: referee.censorReason,
    });
    if (referee.winner !== null) {
      finishGame(room, referee.winner);
      return true;
    }
    if (referee.censorReason) {
      abortGame(room, referee.censorReason);
      return true;
    }
    return false;
  }

  function controlState(room) {
    return { paused: room.game?.paused ?? false, tickMs: room.tickMs,
      archiveError: !!room.game?.archiveError,
      turn: room.game?.referee.turn ?? null, owner: ownerIndex(room),
      matchKind: room.matchKind ?? matchKindForPlayers(room.maxPlayers),
      gameId: room.game?.replayId ?? null };
  }

  function broadcastControl(room) {
    broadcastEvent(room, 'game_control', [controlState(room)]);
  }

  function applyControl(room, body) {
    const game = room.game;
    if (!['pause', 'resume', 'step', 'speed', 'abort'].includes(body.action)) throw new Error('unknown control action');
    if (body.action === 'abort' && !['operator', 'turn_cap', 'adapter_failure'].includes(body.reason)) throw new Error('invalid abort reason');
    if (body.action === 'speed' && !isSafeInteger(body.tickMs, 100, 5000)) throw new Error('tickMs must be 100–5000');
    if (body.action === 'step' && !game.paused) throw new Error('pause before stepping');
    if (body.action === 'step' && body.count !== undefined && !isSafeInteger(body.count, 1, 100)) throw new Error('step count must be 1–100');
    if (body.action === 'pause') { game.paused = true; clearRoomTimer(room); }
    if (body.action === 'resume' && game.paused) { game.paused = false; scheduleRoomTick(room); }
    if (body.action === 'speed') {
      room.tickMs = body.tickMs;
      clearRoomTimer(room);
      scheduleRoomTick(room);
    }
    let advanced = 0;
    if (body.action === 'abort') abortGame(room, body.reason);
    if (body.action === 'step') {
      while (advanced < (body.count ?? 1) && !game.ended) { tickRoom(room, true); advanced++; }
    }
    broadcastControl(room);
    writeJournal(room, { kind: 'control', action: body.action, advanced, tickMs: room.tickMs, paused: game.paused });
    events.emit('control', { room: room.id, action: body.action, advanced, ...controlState(room) });
    return { ok: true, advanced, phase: room.phase, control: controlState(room) };
  }

  function finishGame(room, winner) {
    const game = room.game;
    if (!game || game.ended) return;
    game.ended = true;
    clearRoomTimer(room);
    clearReconnectTimers(room);
    room.phase = 'ended';
    const result = {
      winner,
      winnerName: room.players[winner]?.username ?? null,
      reason: 'winner',
      censorReason: null,
      turn: game.referee.turn,
      endedAt: Date.now(),
    };
    const winningSeats = hasAllies(game.mapSpec.teams) ? game.referee.winners : [winner];
    if (hasAllies(game.mapSpec.teams)) Object.assign(result, { winningTeam: game.referee.winningTeam, winners: winningSeats });
    room.result = result;
    game.replay.result = result;
    writeJournal(room, { kind: 'result', result });
    for (const seat of winningSeats) {
      const player = room.players[seat];
      if (player?.socket && (!player.resultSent || hasAllies(game.mapSpec.teams))) {
        sendEvent(player.socket, 'game_won', [hasAllies(game.mapSpec.teams) ? { winningTeam: result.winningTeam, winners: winningSeats } : {}]);
        player.resultSent = true;
      }
    }
    for (const entry of room.players) {
      if (entry.socket) sendEvent(entry.socket, 'game_over', [{
        winner,
        winnerName: result.winnerName,
        ...(hasAllies(game.mapSpec.teams) ? { winningTeam: result.winningTeam, winners: result.winners } : {}),
        replay_id: game.replayId,
        turn: result.turn,
        owner: ownerIndex(room),
      }]);
    }
    events.emit('gameEnd', { room: room.id, ...publicResult(room) });
    cfg.logger.info('game ended', { room: room.id, winner, turn: result.turn });
    if (room.players.every((entry) => !entry.socket)) deleteRoom(room);
  }

  function abortGame(room, reason) {
    const game = room.game;
    if (!game || game.ended) return;
    game.ended = true;
    clearRoomTimer(room);
    clearReconnectTimers(room);
    room.phase = 'ended';
    const result = {
      winner: null,
      winnerName: null,
      reason: 'aborted',
      censorReason: reason,
      turn: game.referee.turn,
      endedAt: Date.now(),
    };
    room.result = result;
    game.replay.result = result;
    writeJournal(room, { kind: 'result', result });
    const label = censorLabel(reason);
    const owner = ownerIndex(room);
    for (const player of room.players) {
      if (!player.socket) continue;
      sendGioError(player.socket, `对局中止：${label}`, { event: 'game_aborted', reason, turn: result.turn });
      sendEvent(player.socket, 'game_aborted', [{
        reason,
        turn: result.turn,
        owner,
        replay_id: game.replayId,
      }]);
    }
    events.emit('gameAborted', { room: room.id, reason, turn: result.turn });
    cfg.logger.info('game aborted', { room: room.id, reason, turn: result.turn });
    if (room.players.every((entry) => !entry.socket)) deleteRoom(room);
  }

  function joinRoom(conn, args) {
    if (args.length < 2 || typeof args[0] !== 'string' || typeof args[1] !== 'string') {
      sendGioError(conn, 'join_private 需要房间名和本机身份');
      return;
    }
    const roomId = args[0];
    const privateId = args[1];
    if (!validRoomName(roomId)) {
      sendGioError(conn, '房间名只能是 1-32 位字母、数字、下划线或连字符');
      return;
    }
    if (!validPrivateId(privateId)) {
      sendGioError(conn, '本机身份格式无效');
      return;
    }
    if (conn.roomId) {
      const current = state.rooms.get(conn.roomId);
      const existing = current?.players.find((player) => player.socket === conn);
      if (current && current.id === roomId && existing) {
        const seat = current.players.indexOf(existing);
        sendJoined(conn, current, seat);
        sendEvent(conn, 'queue_update', [queuePayload(current, seat)]);
        return;
      }
      if (current) {
        sendGioError(conn, '请先离开当前房间');
        return;
      }
      conn.roomId = null;
    }
    const held = state.identities.get(privateId);
    if (held?.roomId && held.roomId !== roomId && (!held.socket || held.socket.ws.readyState !== WebSocket.OPEN)) {
      sendGioError(conn, '该身份仍在其他房间的重连宽限期内', { reason: 'reconnect_other_room' });
      return;
    }
    const bound = bindIdentity(conn, privateId);
    if (!bound.ok) {
      sendGioError(conn, bound.message);
      return;
    }
    let room = state.rooms.get(roomId);
    if (!room) {
      if (state.rooms.size >= cfg.maxRooms) {
        sendGioError(conn, '房间数量已达到上限');
        return;
      }
      room = createRoom(roomId);
    }
    if (room.phase !== 'lobby') {
      const seated = room.players.find((player) => player.privateId === privateId);
      if (seated && (!seated.socket || seated.socket.ws.readyState !== WebSocket.OPEN) && room.phase === 'playing') {
        claimReconnect(conn, room, seated, privateId);
        return;
      }
      sendGioError(conn, room.phase === 'playing' ? '对局进行中，不能加入' : '对局已结束，请等待房间清空后重新加入',
        { reason: 'reconnect_expired' });
      return;
    }
    const seated = room.players.find((player) => player.privateId === privateId && !player.dead);
    if (seated) {
      if (seated.socket && seated.socket.ws.readyState === WebSocket.OPEN) {
        sendGioError(conn, '该身份已在房间中');
        return;
      }
      claimReconnect(conn, room, seated, privateId);
      return;
    }
    if (isBranchRoom(room)) {
      const seat = room.players.findIndex((player) => !player.dead && !player.privateId && !player.socket);
      if (seat < 0) {
        sendGioError(conn, '分支房间没有可用的存活席位');
        unbindIdentity(conn);
        return;
      }
      const username = bound.entry.username;
      if (username && room.players.some((player, index) => player.privateId && index !== seat
        && player.username.toLowerCase() === username.toLowerCase())) {
        sendGioError(conn, '用户名已被使用');
        unbindIdentity(conn);
        return;
      }
      const player = room.players[seat];
      player.privateId = privateId;
      player.username = username;
      player.socket = conn;
      player.connected = true;
      player.ready = false;
      player.reserved = false;
      player.dead = false;
      player.playerIndex = seat;
      player.queue = [];
      player.lastAccepted = 0;
      player.lastConsumed = 0;
      player.resultSent = false;
      player.surrendered = false;
      player.disconnectedAt = null;
      clearReconnectTimer(player);
      clearBranchCleanup(room);
      conn.roomId = room.id;
      bound.entry.roomId = room.id;
      broadcastLobby(room);
      events.emit('join', { room: room.id, players: room.players.filter((entry) => entry.socket).length });
      cfg.logger.info('player joined branch seat', { room: room.id, seat });
      return;
    }
    if (room.players.length >= room.maxPlayers) {
      sendGioError(conn, '房间已满');
      return;
    }
    const username = bound.entry.username;
    if (username && room.players.some((player) => player.username && player.username.toLowerCase() === username.toLowerCase())) {
      sendGioError(conn, '用户名已被使用');
      return;
    }
    const player = {
      privateId,
      username,
      ready: false,
      socket: conn,
      connected: true,
      playerIndex: null,
      queue: [],
      lastAccepted: 0,
      lastConsumed: 0,
      resultSent: false,
      surrendered: false,
      disconnectedAt: null,
      reconnectTimer: null,
    };
    conn.roomId = room.id;
    bound.entry.roomId = room.id;
    room.players.push(player);
    broadcastLobby(room);
    events.emit('join', { room: room.id, players: room.players.length });
    cfg.logger.info('player joined', { room: room.id, players: room.players.length });
  }

  function setUsername(conn, args) {
    if (args.length < 2 || typeof args[0] !== 'string' || typeof args[1] !== 'string') {
      sendUsernameError(conn, 'set_username 需要本机身份和名字');
      return;
    }
    const privateId = args[0];
    const username = normalizeUsername(args[1], cfg.maxUsername);
    if (!validPrivateId(privateId)) {
      sendUsernameError(conn, '本机身份格式无效');
      return;
    }
    if (!username) {
      sendUsernameError(conn, `名字需要 1-${cfg.maxUsername} 个字符，且不能包含控制字符`);
      return;
    }
    if (conn.identity && conn.identity !== privateId) {
      sendUsernameError(conn, '本机身份与当前连接不一致');
      return;
    }
    const bound = bindIdentity(conn, privateId);
    if (!bound.ok) {
      sendUsernameError(conn, bound.message);
      return;
    }
    const room = conn.roomId ? state.rooms.get(conn.roomId) : null;
    const player = room?.players.find((entry) => entry.socket === conn) ?? null;
    if (room && room.phase !== 'lobby') {
      sendUsernameError(conn, '对局开始后不能改名');
      return;
    }
    if (room && room.players.some((entry) => entry !== player && entry.username
      && entry.username.toLowerCase() === username.toLowerCase())) {
      sendUsernameError(conn, '用户名已被使用');
      return;
    }
    bound.entry.username = username;
    if (player) player.username = username;
    if (room) broadcastLobby(room);
    sendUsernameError(conn, '');
  }

  function setForceStart(conn, args) {
    if (args.length < 2 || typeof args[0] !== 'string' || typeof args[1] !== 'boolean') {
      sendGioError(conn, 'set_force_start 需要房间名和布尔值');
      return;
    }
    const room = conn.roomId ? state.rooms.get(conn.roomId) : null;
    const player = room?.players.find((entry) => entry.socket === conn);
    if (!room || !player || room.phase !== 'lobby') {
      sendGioError(conn, '当前不在可准备的大厅');
      return;
    }
    if (player.dead) {
      sendGioError(conn, '已淘汰席位不能准备');
      return;
    }
    if (args[0] !== room.id) {
      sendGioError(conn, '房间名与当前房间不一致');
      return;
    }
    player.ready = args[1];
    broadcastLobby(room);
    maybeStart(room);
  }

  function attack(conn, args) {
    const { room, player } = playerFor(conn);
    if (!room || !player || room.phase !== 'playing' || !room.game || room.game.ended) {
      sendGioError(conn, '当前没有进行中的对局');
      return;
    }
    if (player.surrendered || !room.game.referee.alive[player.playerIndex]) {
      sendGioError(conn, '你已不在对局中');
      return;
    }
    const [from, to, half, attackIndex] = args;
    const detail = { event: 'attack', attackIndex: Number.isSafeInteger(attackIndex) ? attackIndex : null,
      from: Number.isSafeInteger(from) ? from : null, to: Number.isSafeInteger(to) ? to : null,
      half: typeof half === 'boolean' ? half : null };
    if (!isSafeInteger(attackIndex, 1, Number.MAX_SAFE_INTEGER)) {
      sendGioError(conn, 'attackIndex 必须是正整数', { ...detail, reason: 'invalid_attack_index' });
      return;
    }
    if (attackIndex <= player.lastAccepted) {
      sendGioError(conn, 'attackIndex 必须递增', { ...detail, reason: 'stale_attack_index' });
      return;
    }
    const width = room.game.mapSpec.width;
    const height = room.game.mapSpec.height;
    const error = computeMoveError(width, height, from, to, half);
    if (error) {
      sendGioError(conn, `无效动作：${error}`, { ...detail, reason: 'invalid_move' });
      return;
    }
    if (player.queue.length >= cfg.maxQueue) {
      sendGioError(conn, '动作队列已满', { ...detail, reason: 'queue_full' });
      return;
    }
    player.lastAccepted = attackIndex;
    player.displaySelected = to;
    player.queue.push({ from, to, half, attackIndex });
    writeJournal(room, { kind: 'command', playerIndex: player.playerIndex, action: 'attack', status: 'queued',
      from, to, half, attackIndex });
  }

  function clearMoves(conn) {
    const { room, player } = playerFor(conn);
    if (!room || !player || room.phase !== 'playing' || !room.game || room.game.ended) {
      sendGioError(conn, '当前没有进行中的对局');
      return;
    }
    writeJournal(room, { kind: 'command', playerIndex: player.playerIndex, action: 'clear_moves',
      status: 'cleared', count: player.queue.length });
    player.queue = [];
    player.displaySelected = null;
  }

  function dispatchEvent(conn, name, args) {
    try {
      if (!conn.namespace) {
        sendGioError(conn, '请先连接 Socket.IO 默认命名空间');
        return;
      }
      switch (name) {
        case 'join_private': joinRoom(conn, args); break;
        case 'set_username': setUsername(conn, args); break;
        case 'set_force_start': setForceStart(conn, args); break;
        case 'attack': attack(conn, args); break;
        case 'clear_moves': clearMoves(conn); break;
        case 'leave_game':
        case 'cancel': leaveRoom(conn); break;
        default: sendGioError(conn, `未知事件：${name}`);
      }
    } catch (error) {
      cfg.logger.warn('event failed', { event: name, error: String(error) });
      sendGioError(conn, `请求处理失败：${String(error?.message ?? error)}`);
    } finally {
      events.emit('command', { socketId: conn.id, name, roomId: conn.roomId, at: Date.now() });
    }
  }

  function handleMessage(conn, data, isBinary) {
    conn.lastSeen = Date.now();
    if (isBinary) {
      conn.ws.close(1003, 'text packets only');
      return;
    }
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
      sendGioError(conn, '消息过大');
      return;
    }
    let engine;
    try {
      engine = parseEnginePacket(text);
    } catch {
      sendGioError(conn, '消息格式错误');
      return;
    }
    if (engine.type === 2) {
      conn.ws.send(encodePong());
      return;
    }
    if (engine.type === 3) return;
    if (engine.type === 1) {
      conn.ws.close();
      return;
    }
    if (engine.type !== 4) {
      sendGioError(conn, '不支持的 Engine.IO 包');
      return;
    }
    let socketPacket;
    try {
      socketPacket = parseSocketPacket(engine.data);
    } catch (error) {
      sendGioError(conn, `Socket.IO 消息格式错误：${String(error?.message ?? error)}`);
      return;
    }
    if (!conn.namespace) {
      if (socketPacket.type !== 'connect') {
        sendGioError(conn, '请先连接 Socket.IO 默认命名空间');
        return;
      }
      conn.namespace = true;
      conn.lastSeen = Date.now();
      conn.ws.send(encodeConnectAck(conn.id));
      events.emit('namespace', { socketId: conn.id });
      return;
    }
    if (socketPacket.type === 'disconnect') {
      conn.ws.close();
      return;
    }
    if (socketPacket.type === 'connect') {
      conn.ws.send(encodeConnectAck(conn.id));
      return;
    }
    if (socketPacket.type === 'event') {
      dispatchEvent(conn, socketPacket.name, socketPacket.args);
      return;
    }
    if (socketPacket.type === 'connect_error') {
      conn.ws.close();
      return;
    }
    sendGioError(conn, '不支持的 Socket.IO 包');
  }

  function cleanupConnection(conn) {
    if (!conn.alive) return;
    conn.alive = false;
    if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
    conn.heartbeatTimer = null;
    for (const room of [...state.rooms.values()]) {
      const player = room.players.find((entry) => entry.socket === conn);
      if (!player) continue;
      if (room.phase === 'lobby' || room.phase === 'playing') disconnectPlayer(room, player);
      else { markLeftInEnded(room, player); unbindIdentity(conn); }
    }
    releaseIdentity(conn);
    state.sockets.delete(conn);
    events.emit('disconnect', { socketId: conn.id });
  }

  function setupConnection(ws, request) {
    const conn = {
      id: randomUUID(),
      ws,
      identity: null,
      roomId: null,
      namespace: false,
      alive: true,
      lastSeen: Date.now(),
      heartbeatTimer: null,
    };
    state.sockets.add(conn);
    try {
      ws.send(encodeOpen({
        sid: conn.id,
        pingInterval: cfg.pingInterval,
        pingTimeout: cfg.pingTimeout,
        maxPayload: MAX_MESSAGE_BYTES,
      }));
    } catch (error) {
      cfg.logger.warn('open packet failed', { error: String(error) });
    }
    conn.heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - conn.lastSeen > cfg.pingInterval + cfg.pingTimeout) {
        ws.close(1001, 'heartbeat timeout');
        return;
      }
      try {
        ws.send(encodePing());
      } catch {
        ws.close();
      }
    }, cfg.pingInterval);
    conn.heartbeatTimer.unref?.();
    ws.on('message', (data, isBinary) => handleMessage(conn, data, isBinary));
    ws.on('close', () => cleanupConnection(conn));
    ws.on('error', (error) => cfg.logger.warn('socket error', { error: String(error) }));
    events.emit('connection', { socketId: conn.id, origin: request?.headers?.origin ?? null });
  }

  function rejectUpgrade(socket, status, message) {
    try {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // The socket is already gone.
    }
    socket.destroy();
  }

  function onUpgrade(request, socket, head) {
    if (!state.wss || !state.http) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    let url;
    try {
      url = new URL(request.url ?? '/', baseUrl());
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (!hostAllowed(request) || !originAllowed(request)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (url.pathname !== '/socket.io/' && url.pathname !== '/socket.io') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (url.searchParams.get('EIO') !== '4' || url.searchParams.get('transport') !== 'websocket') {
      rejectUpgrade(socket, 400, 'Unsupported Transport');
      return;
    }
    state.wss.handleUpgrade(request, socket, head, (ws) => {
      state.wss.emit('connection', ws, request);
    });
  }

  async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error('request body is too large');
        error.statusCode = 413;
        throw error;
      }
      chunks.push(chunk);
    }
    if (size === 0) return {};
    const type = String(request.headers['content-type'] ?? '');
    if (!type.toLowerCase().startsWith('application/json')) {
      const error = new Error('content-type must be application/json');
      error.statusCode = 415;
      throw error;
    }
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      const error = new Error('invalid JSON');
      error.statusCode = 400;
      throw error;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      const error = new Error('JSON body must be an object');
      error.statusCode = 400;
      throw error;
    }
    return value;
  }

  function authorizedOwner(room, privateId, phases) {
    if (!room || !phases.includes(room.phase)) return false;
    const index = ownerIndex(room);
    if (index < 0) return false;
    const owner = room.players[index];
    if (!owner || owner.dead || owner.privateId !== privateId) return false;
    return state.identities.get(privateId)?.socket?.ws.readyState === WebSocket.OPEN;
  }

  function branchErrorStatus(code) {
    if (['invalid_frame_index', 'invalid_record', 'invalid_frame', 'truncated_record'].includes(code)) return 400;
    return 409;
  }

  function participantName(record, participant, privateId) {
    const source = state.rooms.get(record.roomId);
    const seated = source?.players.find((player) => player.privateId === privateId);
    return seated?.username || state.identities.get(privateId)?.username
      || record.players?.[participant.playerIndex]?.name || `玩家 ${participant.playerIndex + 1}`;
  }

  function resetBranchRoom(room) {
    clearRoomTimer(room);
    clearReconnectTimers(room);
    clearBranchCleanup(room);
    clearBranchReservation(room);
    const previous = room.players;
    room.phase = 'lobby';
    room.game = null;
    room.result = null;
    room.seed = 0;
    room.players = room.branchSeed.seats.map((row, index) => {
      const old = previous[index];
      if (!row.alive) return branchSeat(room.branchSeed, index, null, null, '');
      if (old && old.privateId && !old.dead && old.socket?.ws.readyState === WebSocket.OPEN) {
        return {
          ...old, dead: false, reserved: false, ready: false, playerIndex: null, queue: [],
          lastAccepted: 0, lastConsumed: 0, resultSent: false, surrendered: false,
          connected: true, disconnectedAt: null, reconnectTimer: null,
        };
      }
      return branchSeat(room.branchSeed, index, null, null, '');
    });
    const creator = previous[room.branchCreatorSeat];
    if (creator && creator.privateId && creator.socket?.ws.readyState === WebSocket.OPEN) {
      room.branchCreatorPrivateId = creator.privateId;
    } else {
      room.branchCreatorPrivateId = null;
    }
    rotateEditToken(room);
    broadcastLobby(room);
    if (!room.players.some((player) => player.socket)) scheduleBranchCleanup(room);
  }

  async function handleHttp(request, response) {
    try {
      if (!hostAllowed(request)) {
        sendText(response, 403, 'forbidden host');
        return;
      }
      const url = new URL(request.url ?? '/', baseUrl());
      const path = url.pathname;
      if (request.method !== 'GET' && request.method !== 'POST') {
        response.setHeader('Allow', 'GET, POST');
        sendText(response, 405, 'method not allowed');
        return;
      }
      if (path === '/healthz') {
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          sendText(response, 405, 'GET only');
          return;
        }
        sendJson(response, 200, {
          ok: true,
          rooms: state.rooms.size,
          players: [...state.rooms.values()].reduce((sum, room) => sum + room.players.length, 0),
        });
        return;
      }
      if (path === '/') {
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          sendText(response, 405, 'GET only');
          return;
        }
        const body = await readFile(LANDING_FILE);
        sendText(response, 200, body, 'text/html; charset=utf-8', { 'Content-Security-Policy': CSP });
        return;
      }
      const gameMatch = /^\/(?:games|viewer)\/([^/]+)$/.exec(path);
      if (gameMatch) {
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          sendText(response, 405, 'GET only');
          return;
        }
        let roomName;
        try { roomName = decodeURIComponent(gameMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        if (!validRoomName(roomName)) {
          sendText(response, 404, 'room not found');
          return;
        }
        const body = await readFile(INDEX_FILE);
        sendText(response, 200, body, 'text/html; charset=utf-8', { 'Content-Security-Policy': CSP });
        return;
      }
      const assetMatch = /^\/public\/([A-Za-z0-9._-]+)$/.exec(path);
      if (assetMatch) {
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          sendText(response, 405, 'GET only');
          return;
        }
        const asset = STATIC_FILES.get(assetMatch[1]);
        if (!asset) {
          sendText(response, 404, 'not found');
          return;
        }
        const body = await readFile(asset.file);
        sendText(response, 200, body, asset.mime, {
          'Content-Security-Policy': CSP,
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
        return;
      }
      const viewMatch = /^\/api\/rooms\/([^/]+)\/view$/.exec(path);
      if (viewMatch) {
        if (!originAllowed(request)) { sendText(response, 403, 'forbidden origin'); return; }
        if (request.method !== 'GET') { response.setHeader('Allow', 'GET'); sendText(response, 405, 'GET only'); return; }
        let roomName;
        try { roomName = decodeURIComponent(viewMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        const room = state.rooms.get(roomName);
        if (!room) { sendJson(response, 404, { error: 'room not found' }); return; }
        const playerIndex = Number(url.searchParams.get('player') ?? 0);
        if (!Number.isSafeInteger(playerIndex) || playerIndex < 0 || playerIndex >= Math.max(1, room.players.length)) {
          sendJson(response, 400, { error: 'invalid viewpoint' }); return;
        }
        const player = room.players[playerIndex];
        sendJson(response, 200, {
          phase: room.phase,
          playerIndex,
          gameId: room.game?.replayId ?? null,
          control: controlState(room),
          players: room.players.map(publicPlayer),
          frame: room.game ? buildFrame(room.game.referee, playerIndex, player.lastConsumed) : null,
          queuedMoves: player?.queue ?? [],
          selected: player?.displaySelected ?? null,
          acceptedAttackIndex: player?.lastAccepted ?? 0,
        });
        return;
      }
      const apiRoom = /^\/api\/rooms\/([^/]+)$/.exec(path);
      if (apiRoom) {
        let roomName;
        try { roomName = decodeURIComponent(apiRoom[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        if (!validRoomName(roomName)) {
          sendText(response, 404, 'room not found');
          return;
        }
        const room = state.rooms.get(roomName);
        if (!room) {
          sendJson(response, 404, { error: 'room not found' });
          return;
        }
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          sendText(response, 405, 'GET only');
          return;
        }
        sendJson(response, 200, publicRoom(room));
        return;
      }
      if (path === '/api/scenarios') {
        if (request.method !== 'GET') { sendText(response, 405, 'GET only'); return; }
        sendJson(response, 200, { presets: scenarioPresets() });
        return;
      }
      const controlMatch = /^\/api\/rooms\/([^/]+)\/control$/.exec(path);
      if (controlMatch) {
        if (request.method !== 'POST') { sendText(response, 405, 'POST only'); return; }
        if (!originAllowed(request)) { sendText(response, 403, 'forbidden origin'); return; }
        let roomName;
        try { roomName = decodeURIComponent(controlMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        const room = state.rooms.get(roomName);
        const body = await readJsonBody(request);
        if (!authorizedOwner(room, body.privateId, ['playing'])) {
          sendJson(response, 403, { error: '只有房主可控制进行中的对局' }); return;
        }
        try { sendJson(response, 200, applyControl(room, body)); }
        catch (error) { sendJson(response, 400, { error: String(error.message ?? error) }); }
        return;
      }
      const scenarioMatch = /^\/api\/rooms\/([^/]+)\/scenario(?:\/(export))?$/.exec(path);
      if (scenarioMatch) {
        if (request.method !== 'POST') { sendText(response, 405, 'POST only'); return; }
        if (!originAllowed(request)) { sendText(response, 403, 'forbidden origin'); return; }
        let roomName;
        try { roomName = decodeURIComponent(scenarioMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        const room = state.rooms.get(roomName);
        const body = await readJsonBody(request, MAX_SCENARIO_BYTES);
        if (isBranchRoom(room)) {
          sendJson(response, 409, { error: '分支房间固定使用所选起始状态，不能读取或修改场景' }); return;
        }
        if (!authorizedOwner(room, body.privateId, scenarioMatch[2] ? ['lobby', 'ended'] : ['lobby'])) {
          sendJson(response, 403, { error: '只有房主可在大厅导入场景；导出限大厅或对局结束后' }); return;
        }
        if (scenarioMatch[2]) {
          const scenario = room.scenario ?? normalizeScenario({ version: 1, id: `export-${room.id}`, title: `房间 ${room.id} 地图`,
            map: room.game?.mapSpec ?? createMapSpec(cfg.mapFactory, { seed: room.seed, players: room.maxPlayers, width: room.width, height: room.height, mode: room.mode, terrain: room.terrain, teams: room.teams }) });
          sendJson(response, 200, { scenario, token: room.editToken }); return;
        }
        if (body.expectedToken !== undefined && body.expectedToken !== room.editToken) {
          sendJson(response, 409, { error: '地图已变化，请重新读取最新初始图后再应用' }); return;
        }
        let scenario;
        try {
          if (body.preset !== undefined && body.scenario !== undefined) throw new Error('preset and scenario are mutually exclusive');
          scenario = body.preset !== undefined ? presetScenario(body.preset) : body.scenario === null ? null : normalizeScenario(body.scenario);
          if (scenario && scenario.map.generals.length < room.players.length) throw new Error('场景人数少于当前房间人数');
        } catch (error) { sendJson(response, 400, { error: String(error.message ?? error) }); return; }
        room.scenario = scenario;
        if (scenario) {
          room.maxPlayers = scenario.map.generals.length;
          room.teams = scenario.map.teams ? [...scenario.map.teams] : null;
          room.matchKind = matchKind(room.maxPlayers, room.teams);
          room.width = scenario.map.width; room.height = scenario.map.height;
          room.mode = scenario.map.mode;
          room.terrain = terrainKinds.filter(key => scenario.map[key]?.length);
          room.useDefaultMapSize = false;
        } else {
          room.useDefaultMapSize = true;
          room.width = room.height = mapSizeForPlayers(room.maxPlayers);
        }
        for (const player of room.players) player.ready = false;
        rotateEditToken(room);
        broadcastLobby(room);
        sendJson(response, 200, { ok: true, room: publicRoom(room), token: room.editToken });
        return;
      }
      const optionsMatch = /^\/api\/rooms\/([^/]+)\/options$/.exec(path);
      if (optionsMatch) {
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'POST');
          sendText(response, 405, 'POST only');
          return;
        }
        if (!originAllowed(request)) {
          sendText(response, 403, 'cross-origin request rejected');
          return;
        }
        let roomName;
        try { roomName = decodeURIComponent(optionsMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        const body = await readJsonBody(request);
        const room = state.rooms.get(roomName);
        if (!room) {
          sendJson(response, 404, { error: 'room not found' });
          return;
        }
        if (!authorizedOwner(room, body.privateId, ['lobby'])) {
          sendJson(response, 403, { error: '只有房主可以在大厅修改设置' });
          return;
        }
        if (isBranchRoom(room)) {
          const branchKeys = Object.keys(body).filter((key) => !['privateId', 'tickMs'].includes(key));
          if (branchKeys.length) {
            sendJson(response, 400, { error: '分支房间不能修改地图、种子、人数、规则或场景；只能调整回合间隔' });
            return;
          }
          if (body.tickMs !== undefined && !isSafeInteger(body.tickMs, 100, 5000)) {
            sendJson(response, 400, { error: 'tickMs must be an integer from 100 to 5000' });
            return;
          }
          if (body.tickMs !== undefined) room.tickMs = body.tickMs;
          broadcastLobby(room);
          sendJson(response, 200, { ok: true, room: publicRoom(room) });
          return;
        }
        if (body.players !== undefined && (!Number.isSafeInteger(body.players) || body.players < MIN_PLAYERS || body.players > MAX_ENGINE_PLAYERS)) {
          sendJson(response, 400, { error: `players must be an integer from ${MIN_PLAYERS} to ${MAX_ENGINE_PLAYERS}` });
          return;
        }
        if (body.players !== undefined && body.players < room.players.length) {
          sendJson(response, 400, { error: '不能少于当前房间人数' });
          return;
        }
        if (body.seed !== undefined && !isSafeInteger(body.seed, 1, 2_147_483_647)) {
          sendJson(response, 400, { error: 'seed must be an integer from 1 to 2147483647' });
          return;
        }
        if (body.tickMs !== undefined && !isSafeInteger(body.tickMs, 100, 5000)) {
          sendJson(response, 400, { error: 'tickMs must be an integer from 100 to 5000' });
          return;
        }
        let teams;
        try {
          const input = body.teams !== undefined ? body.teams : body.players !== undefined && body.players !== room.maxPlayers ? null : room.teams;
          teams = normalizeTeams(input, body.players ?? room.maxPlayers);
          if (room.scenario && body.teams !== undefined && JSON.stringify(teams) !== JSON.stringify(normalizeTeams(room.scenario.map.teams, room.maxPlayers)))
            throw new Error('固定场景的分队由场景文件决定');
        } catch (error) { sendJson(response, 400, { error: error.message }); return; }
        const mode = body.mode ?? room.mode, terrain = body.terrain ?? room.terrain;
        if (!ruleModes.includes(mode) || !Array.isArray(terrain) || terrain.some(key => !terrainKinds.includes(key))
          || new Set(terrain).size !== terrain.length || (mode !== 'standard' && terrain.length)) {
          sendJson(response, 400, { error: '不支持的规则组合：模式单独启用，特殊地形仅用于标准模式' }); return;
        }
        if (room.scenario && ((body.mode !== undefined && mode !== room.mode)
          || (body.terrain !== undefined && JSON.stringify(terrain) !== JSON.stringify(room.terrain))
          || (body.players !== undefined && body.players !== room.maxPlayers)
          || (body.width !== undefined && body.width !== room.width) || (body.height !== undefined && body.height !== room.height)
          || (body.seed !== undefined && body.seed !== room.seed))) {
          sendJson(response, 400, { error: '固定场景的布局、人数与尺寸由场景文件决定；请先恢复随机地图' }); return;
        }
        for (const key of ['width', 'height']) {
          if (!room.scenario && body[key] !== undefined && body[key] !== null && !isSafeInteger(body[key], MIN_MAP_SIDE, MAX_MAP_SIDE)) {
            sendJson(response, 400, { error: `${key} 必须是 ${MIN_MAP_SIDE}–${MAX_MAP_SIDE} 的整数` });
            return;
          }
        }
        if ((body.width === null || body.height === null) && !(body.width === null && body.height === null)) {
          sendJson(response, 400, { error: '恢复默认尺寸时 width 和 height 均须为 null' });
          return;
        }
        if (!room.scenario) {
          const players = body.players ?? room.maxPlayers;
          const useDefault = body.width === null && body.height === null ? true
            : body.width !== undefined || body.height !== undefined ? false : room.useDefaultMapSize;
          try {
            createMapSpec(cfg.mapFactory, { seed: body.seed ?? room.seed, players, mode, terrain,
              width: useDefault ? mapSizeForPlayers(players) : body.width ?? room.width,
              height: useDefault ? mapSizeForPlayers(players) : body.height ?? room.height });
          } catch (error) { sendJson(response, 400, { error: error.message }); return; }
        }
        room.mode = mode; room.terrain = [...terrain];
        if (body.players !== undefined) room.maxPlayers = body.players;
        if (JSON.stringify(room.teams ?? null) !== JSON.stringify(hasAllies(teams) ? teams : null)) for (const player of room.players) player.ready = false;
        room.teams = hasAllies(teams) ? teams : null;
        room.matchKind = matchKind(room.maxPlayers, room.teams);
        if (body.width === null && body.height === null) room.useDefaultMapSize = true;
        else if (body.width !== undefined || body.height !== undefined) room.useDefaultMapSize = false;
        if (room.useDefaultMapSize) {
          room.width = room.height = mapSizeForPlayers(room.maxPlayers);
        } else {
          if (body.width !== undefined) room.width = body.width;
          if (body.height !== undefined) room.height = body.height;
        }
        if (body.seed !== undefined) room.seed = body.seed;
        if (body.tickMs !== undefined) room.tickMs = body.tickMs;
        rotateEditToken(room);
        broadcastLobby(room);
        maybeStart(room);
        sendJson(response, 200, { ok: true, room: publicRoom(room) });
        return;
      }
      const resetMatch = /^\/api\/rooms\/([^/]+)\/reset$/.exec(path);
      if (resetMatch) {
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'POST');
          sendText(response, 405, 'POST only');
          return;
        }
        if (!originAllowed(request)) {
          sendText(response, 403, 'cross-origin request rejected');
          return;
        }
        let roomName;
        try { roomName = decodeURIComponent(resetMatch[1]); } catch { sendText(response, 400, 'bad room name'); return; }
        const body = await readJsonBody(request);
        const room = state.rooms.get(roomName);
        if (!room) {
          sendJson(response, 404, { error: 'room not found' });
          return;
        }
        if (room.phase !== 'ended') {
          sendJson(response, 409, { error: '对局尚未结束' });
          return;
        }
        if (!authorizedOwner(room, body.privateId, ['ended'])) {
          sendJson(response, 403, { error: '只有房主可以重开' });
          return;
        }
        if (isBranchRoom(room)) {
          if (body.seed !== undefined) {
            sendJson(response, 400, { error: '分支房间重开沿用固定起始状态，不能修改种子' });
            return;
          }
          resetBranchRoom(room);
          room.players.forEach((player, index) => {
            if (player.socket) {
              sendEvent(player.socket, 'room_reset', [{
                room: room.id,
                roomNumber: room.lobbyIndex,
                lobbyVersion: room.lobbyRevision,
                lobby: queuePayload(room, index),
              }]);
            }
          });
          events.emit('roomReset', { room: room.id });
          sendJson(response, 200, {
            ok: true,
            room: publicRoom(room),
            roomNumber: room.lobbyIndex,
            lobbyVersion: room.lobbyRevision,
            lobby: queuePayload(room, ownerIndex(room)),
          });
          return;
        }
        if (body.seed !== undefined && !isSafeInteger(body.seed, 1, 2_147_483_647)) {
          sendJson(response, 400, { error: 'seed must be an integer from 1 to 2147483647' });
          return;
        }
        clearRoomTimer(room);
        clearReconnectTimers(room);
        const previousSeats = room.players.length;
        room.players = room.players.filter((player) => player.socket?.ws.readyState === WebSocket.OPEN);
        if (room.players.length !== previousSeats) { room.teams = room.scenario?.map.teams ? [...room.scenario.map.teams] : null; room.matchKind = matchKind(room.maxPlayers, room.teams); }
        if (room.players.length === 0) {
          deleteRoom(room);
          sendJson(response, 409, { error: '房间已没有在线玩家' });
          return;
        }
        room.phase = 'lobby';
        room.game = null;
        room.result = null;
        if (body.seed !== undefined) room.seed = body.seed;
        for (const player of room.players) {
          player.ready = false;
          player.playerIndex = null;
          player.queue = [];
          player.lastAccepted = 0;
          player.lastConsumed = 0;
          player.resultSent = false;
          player.surrendered = false;
        }
        rotateEditToken(room);
        broadcastLobby(room);
        room.players.forEach((player, index) => {
          if (player.socket) {
            sendEvent(player.socket, 'room_reset', [{
              room: room.id,
              roomNumber: room.lobbyIndex,
              lobbyVersion: room.lobbyRevision,
              lobby: queuePayload(room, index),
            }]);
          }
        });
        events.emit('roomReset', { room: room.id });
        sendJson(response, 200, {
          ok: true,
          room: publicRoom(room),
          roomNumber: room.lobbyIndex,
          lobbyVersion: room.lobbyRevision,
          lobby: queuePayload(room, ownerIndex(room)),
        });
        return;
      }
      if (path === '/api/replays') {
        if (request.method !== 'POST') { sendText(response, 405, 'POST only'); return; }
        if (!originAllowed(request)) { sendText(response, 403, 'forbidden origin'); return; }
        const body = await readJsonBody(request);
        if (!validPrivateId(body.privateId)) { sendJson(response, 400, { error: 'invalid identity' }); return; }
        const records = new Map(archive?.index ?? []);
        for (const [id, record] of state.replays) if (!records.has(id)) records.set(id, record);
        const replays = [...records.values()].flatMap((record) => {
          const participant = record.participants.find((p) => p.privateId === body.privateId) ?? archive?.participant(record, body.privateId);
          return participant && record.result ? [{ id: record.id, room: record.roomId, createdAt: record.createdAt,
            result: record.result, playerIndex: participant.playerIndex }] : [];
        }).sort((a, b) => b.createdAt - a.createdAt);
        sendJson(response, 200, { replays }); return;
      }
      const branchMatch = /^\/api\/replays\/([^/]+)\/branch$/.exec(path);
      if (branchMatch) {
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'POST');
          sendText(response, 405, 'POST only');
          return;
        }
        if (!originAllowed(request)) { sendText(response, 403, 'cross-origin request rejected'); return; }
        const body = await readJsonBody(request);
        const allowed = new Set(['privateId', 'frameIndex', 'room', 'seat']);
        if (Object.keys(body).some((key) => !allowed.has(key))) {
          sendJson(response, 400, { error: 'branch body accepts only privateId, frameIndex, room and seat' }); return;
        }
        if (!validPrivateId(body.privateId)) { sendJson(response, 400, { error: 'invalid identity' }); return; }
        if (!isSafeInteger(body.frameIndex, 0, Number.MAX_SAFE_INTEGER)) {
          sendJson(response, 400, { error: 'frameIndex must be a non-negative integer' }); return;
        }
        if (body.room !== undefined && !validRoomName(body.room)) {
          sendJson(response, 400, { error: 'invalid room name' }); return;
        }
        if (body.seat !== undefined && !isSafeInteger(body.seat, 0, MAX_ENGINE_PLAYERS - 1)) {
          sendJson(response, 400, { error: 'invalid branch seat' }); return;
        }
        const record = archive?.load(branchMatch[1]) ?? state.replays.get(branchMatch[1]);
        if (!record) { sendJson(response, 404, { error: 'replay not found' }); return; }
        if (!record.result) { sendJson(response, 409, { error: 'source game has not ended' }); return; }
        const sourceRoom = state.rooms.get(record.roomId);
        if (sourceRoom?.phase === 'playing' && sourceRoom.game?.replayId === record.id) {
          sendJson(response, 409, { error: 'source game is still active' }); return;
        }
        const participant = record.participants.find((entry) => entry.privateId === body.privateId)
          ?? archive?.participant(record, body.privateId);
        if (!participant) { sendJson(response, 403, { error: 'replay is only available to its players' }); return; }
        let seed;
        try {
          seed = buildBranchSeed(record, body.frameIndex);
        } catch (error) {
          const code = error instanceof ReplayBranchError ? error.code : 'invalid_record';
          cfg.logger.warn('branch seed rejected', { replay: record.id, code, error: String(error.message ?? error) });
          sendJson(response, branchErrorStatus(code), { error: String(error.message ?? error), code }); return;
        }
        let seat = body.seat;
        if (seat !== undefined) {
          if (!seed.liveSeats.includes(seat)) { sendJson(response, 400, { error: 'the selected seat is not alive' }); return; }
        } else {
          seat = seed.liveSeats.includes(participant.playerIndex) ? participant.playerIndex : seed.liveSeats[0];
        }
        let roomName = body.room;
        if (roomName === undefined) {
          do { roomName = `branch-${randomUUID().slice(0, 8)}`; } while (state.rooms.has(roomName) || roomName === record.roomId);
        } else if (roomName === record.roomId || state.rooms.has(roomName)) {
          sendJson(response, 409, { error: 'branch room name already exists' }); return;
        }
        if (state.rooms.size >= cfg.maxRooms) {
          sendJson(response, 409, { error: 'room limit reached' }); return;
        }
        const creator = { privateId: body.privateId, name: participantName(record, participant, body.privateId) };
        let room;
        try {
          room = createBranchRoom(roomName, seed, creator, seat);
        } catch (error) {
          if (room) deleteRoom(room);
          cfg.logger.error('branch room creation failed', { error: String(error), source: record.id });
          sendJson(response, 500, { error: 'branch room creation failed' }); return;
        }
        cfg.logger.info('branch room created', { source: record.id, frameIndex: body.frameIndex, room: room.id, seat });
        sendJson(response, 200, { room: room.id, url: `/games/${encodeURIComponent(room.id)}`, branch: branchMetadata(seed) });
        return;
      }
      const replayMatch = /^\/api\/replays\/([^/]+)(?:\/(analysis))?$/.exec(path);
      if (replayMatch) {
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'POST');
          sendText(response, 405, 'POST only');
          return;
        }
        if (!originAllowed(request)) {
          sendText(response, 403, 'cross-origin request rejected');
          return;
        }
        const body = await readJsonBody(request);
        const record = archive?.load(replayMatch[1]) ?? state.replays.get(replayMatch[1]);
        if (!record) {
          sendJson(response, 404, { error: 'replay not found' });
          return;
        }
        if (!record.result) {
          sendJson(response, 409, { error: 'replay is only available after the game ends' });
          return;
        }
        const participant = record.participants.find((entry) => entry.privateId === body.privateId) ?? archive?.participant(record, body.privateId);
        if (!participant) {
          sendJson(response, 403, { error: 'replay is only available to its players' });
          return;
        }
        try {
          if (replayMatch[2]) {
            const offset = body.offset ?? 0, limit = body.limit ?? 500;
            if (!isSafeInteger(offset, 0, Number.MAX_SAFE_INTEGER) || !isSafeInteger(limit, 1, 2000)) {
              sendJson(response, 400, { error: 'invalid analysis page' }); return;
            }
            const journal = record.journal ?? record.frames.map((frame) => ({ kind: 'tick', frame }));
            const records = journal.flatMap((entry) => {
              if (entry.kind === 'tick') {
                const frame = entry.frame;
                return [{ kind: 'settlement', at: entry.at, turn: frame.turnAfter,
                  move: frame.moves[participant.playerIndex], outcome: frame.outcomes[participant.playerIndex],
                  attackIndex: frame.attackIndices[participant.playerIndex] }];
              }
              return entry.kind === 'control' || (entry.kind === 'command' && entry.playerIndex === participant.playerIndex) ? [entry] : [];
            });
            sendJson(response, 200, { id: record.id, records: records.slice(offset, offset + limit),
              nextOffset: offset + limit < records.length ? offset + limit : null }); return;
          }
          const fromFrame = body.fromFrame ?? 0, maxFrames = body.maxFrames ?? 4001;
          if (!isSafeInteger(fromFrame, 0, record.frames.length) || !isSafeInteger(maxFrames, 1, 5000)) {
            sendJson(response, 400, { error: 'invalid replay page' }); return;
          }
          const referee = initialRefereeForReplay(record);
          const frames = fromFrame === 0 ? [buildFrame(referee, participant.playerIndex, 0)] : [];
          let frameIndex = 0;
          for (const frame of record.frames) {
            if (frameIndex + 1 >= fromFrame + maxFrames) break;
            if (referee.winner !== null || referee.censorReason) break;
            referee.step(frame.moves, frame.surrenders);
            if (frame.stateHash && stateHash(referee.snapshot()) !== frame.stateHash) throw new Error('replay state mismatch');
            frameIndex++;
            if (frameIndex >= fromFrame) frames.push(buildFrame(referee, participant.playerIndex,
              Number.isSafeInteger(frame.attackIndices?.[participant.playerIndex])
                ? frame.attackIndices[participant.playerIndex]
                : 0));
          }
          sendJson(response, 200, {
            id: record.id,
            room: record.roomId,
            tickMs: record.tickMs,
            players: record.players,
            result: record.result,
            frames,
            playerIndex: participant.playerIndex,
            fromFrame, totalFrames: record.frames.length + 1,
            nextFrame: fromFrame + frames.length < record.frames.length + 1 ? fromFrame + frames.length : null,
            truncated: record.truncated,
            ...(record.branchSeed ? { branch: branchMetadata(record.branchSeed) } : {}),
          });
        } catch (error) {
          cfg.logger.warn('replay reconstruction failed', { error: String(error) });
          sendJson(response, 503, { error: 'replay reconstruction failed' });
        }
        return;
      }
      if (path === '/socket.io/' || path === '/socket.io') {
        sendJson(response, 400, { code: 0, message: 'Transport unknown' });
        return;
      }
      sendText(response, 404, 'not found');
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, error.statusCode ?? 500, { error: String(error?.message ?? error) });
      } else {
        response.destroy();
      }
    }
  }

  async function start() {
    if (!state.http && cfg.replayDir) archive = new ReplayStore(cfg.replayDir);
    if (state.http) return address();
    state.stopping = false;
    const http = createHttpServer((request, response) => { void handleHttp(request, response); });
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
    wss.on('connection', (ws, request) => setupConnection(ws, request));
    http.on('upgrade', (request, socket, head) => onUpgrade(request, socket, head));
    http.on('clientError', (_error, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* closed */ }
    });
    state.http = http;
    state.wss = wss;
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          http.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          http.removeListener('error', onError);
          resolve();
        };
        http.once('error', onError);
        http.once('listening', onListening);
        http.listen(cfg.port, cfg.host);
      });
      const addressInfo = http.address();
      if (!addressInfo || typeof addressInfo === 'string') throw new Error('server did not bind a TCP port');
      state.port = addressInfo.port;
    } catch (error) {
      archive?.close(); archive = null;
      state.http = null;
      state.wss = null;
      try { wss.close(); } catch { /* not open */ }
      try { http.close(); } catch { /* not open */ }
      throw error;
    }
    cfg.logger.info('local Generals server listening', { url: baseUrl() });
    events.emit('start', address());
    return address();
  }

  function address() {
    if (!state.http || !state.port) return null;
    return { host: state.host, port: state.port, url: `${baseUrl()}/` };
  }

  function urlFor(room) {
    return `${baseUrl()}/games/${encodeURIComponent(room)}`;
  }

  async function stop() {
    if (state.stopping) return;
    state.stopping = true;
    for (const room of state.rooms.values()) if (room.phase === 'playing') abortGame(room, 'server_shutdown');
    for (const room of state.rooms.values()) { clearRoomTimer(room); clearBranchCleanup(room); clearBranchReservation(room); }
    for (const conn of [...state.sockets]) {
      if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = null;
      try { conn.ws.terminate(); } catch { /* closed */ }
    }
    state.sockets.clear();
    state.identities.clear();
    state.rooms.clear();
    state.replays.clear();
    archive?.close(); archive = null;
    const http = state.http;
    const wss = state.wss;
    state.http = null;
    state.wss = null;
    state.port = null;
    if (wss) {
      await new Promise((resolve) => {
        try { wss.close(() => resolve()); } catch { resolve(); }
      });
    }
    if (http) {
      await new Promise((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections?.();
      });
    }
    events.emit('stop');
  }

  function tick() {
    let count = 0;
    for (const room of [...state.rooms.values()]) {
      if (room.phase === 'playing' && room.game && !room.game.ended && !room.game.paused) {
        tickRoom(room);
        count++;
      }
    }
    return count;
  }

  return { events, start, stop, tick, address, urlFor, config: { ...cfg }, state };
}

export async function startLocalServer(options = {}) {
  const server = createLocalServer(options);
  await server.start();
  return server;
}

export async function stopLocalServer(server) {
  if (server) await server.stop();
}

export default { createLocalServer, startLocalServer, stopLocalServer };
