/** Engine.IO 4 / Socket.IO default-namespace framing and the full-replacement map diff. */

export const ENGINE_IO_VERSION = 4;
export const DEFAULT_PING_INTERVAL = 25_000;
export const DEFAULT_PING_TIMEOUT = 20_000;
export const MAX_MESSAGE_BYTES = 64 * 1024;

export function encodeOpen({ sid, pingInterval, pingTimeout, maxPayload }) {
  return '0' + JSON.stringify({ sid, upgrades: [], pingInterval, pingTimeout, maxPayload });
}

export function encodeConnectAck(sid) {
  return '40' + JSON.stringify({ sid });
}

export function encodeEvent(name, args) {
  return '42' + JSON.stringify([name, ...args]);
}

export function encodePing() { return '2'; }
export function encodePong() { return '3'; }
export function encodeDisconnect() { return '41'; }

/** Splits one Engine.IO packet into its type and the remaining text. */
export function parseEnginePacket(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('Empty Engine.IO packet');
  const type = text.charCodeAt(0) - 48;
  if (!Number.isInteger(type) || type < 0 || type > 6) throw new Error('Unknown Engine.IO packet');
  return { type, data: text.slice(1) };
}

/** Parses the Socket.IO packet carried inside an Engine.IO message packet. */
export function parseSocketPacket(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('Empty Socket.IO packet');
  const type = text.charCodeAt(0) - 48;
  if (!Number.isInteger(type) || type < 0 || type > 6) throw new Error('Unknown Socket.IO packet');
  if (type === 0) {
    if (text.length > 1 && text[1] === '/') throw new Error('Only the default Socket.IO namespace is supported');
    return { type: 'connect', data: text.slice(1) };
  }
  if (type === 1) return { type: 'disconnect' };
  if (type === 2) {
    const body = JSON.parse(text.slice(1));
    if (!Array.isArray(body) || typeof body[0] !== 'string') throw new Error('Invalid Socket.IO event');
    return { type: 'event', name: body[0], args: body.slice(1) };
  }
  if (type === 4) return { type: 'connect_error', data: text.slice(1) };
  throw new Error('Unsupported Socket.IO packet');
}

function integers(value) {
  if (!Array.isArray(value) || !value.every(Number.isSafeInteger)) throw new Error('Expected an integer array');
  return value;
}

/**
 * Applies the alternating matching/replacement runs used by game_update. A final matching run may stand alone.
 * The server sends a full replacement ([0, length, ...values]) each frame; this decoder also accepts compact diffs.
 */
export function patch(previous, diff) {
  const runs = integers(diff);
  const result = [];
  for (let i = 0; i < runs.length;) {
    const matching = runs[i++];
    if (matching < 0 || result.length + matching > previous.length) throw new Error('Invalid matching run');
    const offset = result.length;
    for (let j = offset; j < offset + matching; j++) result.push(previous[j]);
    if (i === runs.length) break;
    const count = runs[i++];
    if (count < 0 || i + count > runs.length) throw new Error('Invalid replacement run');
    for (const end = i + count; i < end; i++) result.push(runs[i]);
    if (result.length > 1_000_000) throw new Error('Map exceeds the supported size');
  }
  return result;
}

export function fullDiff(values) {
  return [0, values.length, ...values];
}

export function observationMap(observation) {
  const size = observation.width * observation.height;
  if (observation.armies.length !== size || observation.terrain.length !== size) throw new Error('Observation size mismatch');
  return [observation.width, observation.height, ...observation.armies, ...observation.terrain];
}

export function mapDiff(observation) {
  return fullDiff(observationMap(observation));
}

export function citiesDiff(cities) {
  return fullDiff(cities);
}

/** A decoded frame used by the replay endpoint and by tests. Never call this on an opponent's observation. */
export function frameFromObservation(observation, attackIndex) {
  return {
    turn: observation.turn,
    width: observation.width,
    height: observation.height,
    armies: [...observation.armies],
    terrain: [...observation.terrain],
    cities: [...observation.cities],
    generals: [...observation.generals],
    scores: observation.scores.map((score) => ({ ...score })),
    attackIndex,
    ...Object.fromEntries(['swamps', 'deserts', 'lookouts', 'observatories', 'modifiers']
      .filter(key => observation[key] !== undefined).map(key => [key, [...observation[key]]])),
  };
}

export function isSafeInteger(value, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isAdjacent(width, from, to) {
  if (!isSafeInteger(from, 0, Number.MAX_SAFE_INTEGER) || !isSafeInteger(to, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (from === to) return false;
  const fromX = from % width, toX = to % width;
  const fromY = Math.floor(from / width), toY = Math.floor(to / width);
  return Math.abs(fromX - toX) + Math.abs(fromY - toY) === 1;
}

export const ROOM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const PRIVATE_ID_PATTERN = /^[A-Za-z0-9_.:=\-]{1,128}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export function validRoomName(value) {
  return typeof value === 'string' && ROOM_PATTERN.test(value);
}

export function validPrivateId(value) {
  return typeof value === 'string' && PRIVATE_ID_PATTERN.test(value);
}

export function normalizeUsername(value, maxLength = 24) {
  if (typeof value !== 'string') return null;
  const username = value.trim();
  if (username.length < 1 || username.length > maxLength) return null;
  if (CONTROL_PATTERN.test(username)) return null;
  return username;
}

export function parseTile(value, width, height) {
  if (!isSafeInteger(value, 0, width * height - 1)) return null;
  return value;
}

export function computeMoveError(width, height, from, to, half) {
  if (!isSafeInteger(from, 0, width * height - 1) || !isSafeInteger(to, 0, width * height - 1)) return '越界';
  if (typeof half !== 'boolean') return 'half 必须是布尔值';
  if (!isAdjacent(width, from, to)) return '只能移动到相邻格';
  return null;
}
