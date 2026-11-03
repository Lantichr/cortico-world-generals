/** Bounded JSON scenarios: fixed maps, scripted opponent actions and mechanical success conditions. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMapSpec } from '../referee-adapter.mjs';
import { hashValue } from './canonical.mjs';

export const MAX_DEADLINE_TURN = 200;
export const CONDITION_KINDS = Object.freeze([
  'tile-owner', 'tile-armies-at-least', 'general-alive', 'general-eliminated',
  'illegal-actions-zero', 'reversal-with-progress',
]);
export const PRECONDITION_KINDS = Object.freeze([
  'seat-alive', 'tile-owner', 'tile-owner-not', 'tile-armies-at-least', 'tile-armies-below',
]);
const scenarioDir = fileURLToPath(new URL('./scenarios/', import.meta.url));

function invalid(message) { throw new Error(message); }
function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
}
function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${name} must be an object`);
  return value;
}
function normalizeRequirement(value, size, players) {
  object(value, 'script requirement');
  if (!PRECONDITION_KINDS.includes(value.kind)) invalid('unknown script requirement');
  switch (value.kind) {
    case 'seat-alive':
      return { kind: 'seat-alive', seat: integer(value.seat, 0, players - 1, 'requirement seat') };
    case 'tile-owner':
    case 'tile-owner-not':
      return { kind: value.kind, index: integer(value.index, 0, size - 1, 'requirement index'),
        owner: integer(value.owner, -1, players - 1, 'requirement owner') };
    case 'tile-armies-at-least':
      return { kind: value.kind, index: integer(value.index, 0, size - 1, 'requirement index'),
        min: integer(value.min, 0, 1_000_000, 'requirement minimum') };
    case 'tile-armies-below':
      return { kind: value.kind, index: integer(value.index, 0, size - 1, 'requirement index'),
        max: integer(value.max, 1, 1_000_000, 'requirement maximum') };
  }
}
function adjacent(width, height, from, to) {
  const fromX = from % width, fromY = Math.floor(from / width), toX = to % width, toY = Math.floor(to / width);
  return Math.abs(fromX - toX) + Math.abs(fromY - toY) === 1;
}
function normalizeAction(value, seat, map) {
  object(value, 'script action');
  const turn = integer(value.turn, 1, map.deadlineTurn ?? 0, 'script turn');
  let move = value.move === undefined ? null : value.move;
  if (move !== null) {
    object(move, 'script move');
    const { from, to, half } = move;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || typeof half !== 'boolean') invalid('script move must carry from, to and half');
    if (from < 0 || to < 0 || from >= map.width * map.height || to >= map.width * map.height) invalid('script move is outside the map');
    if (from === to || !adjacent(map.width, map.height, from, to)) invalid('script move must join adjacent tiles');
    if (map.mountains.includes(to)) invalid('script move enters a mountain');
    move = { from, to, half };
  }
  const requirements = (value.requires ?? []);
  if (!Array.isArray(requirements)) invalid('script requirements must be an array');
  const normalized = requirements.map((entry) => normalizeRequirement(entry, map.width * map.height, map.players));
  if (normalized.length && (typeof value.skipReason !== 'string' || !value.skipReason.trim() || value.skipReason.length > 120))
    invalid('script action with requirements needs a skipReason');
  return { turn, move, ...(normalized.length ? { requires: normalized, skipReason: value.skipReason.trim() } : {}) };
}

function conditionKey(condition) {
  if (condition.kind === 'tile-owner' || condition.kind === 'tile-armies-at-least') return `${condition.kind}:${condition.index}`;
  if (condition.kind === 'general-alive' || condition.kind === 'general-eliminated') return `${condition.kind}:${condition.seat}`;
  if (condition.kind === 'illegal-actions-zero') return `${condition.kind}:${condition.seat}`;
  return condition.kind;
}
function normalizeCondition(value, { players, size, testedSeat }) {
  object(value, 'success condition');
  if (!CONDITION_KINDS.includes(value.kind)) invalid('unknown success condition');
  switch (value.kind) {
    case 'tile-owner':
      return { kind: 'tile-owner', index: integer(value.index, 0, size - 1, 'condition index'),
        owner: integer(value.owner, -1, players - 1, 'condition owner') };
    case 'tile-armies-at-least':
      return { kind: 'tile-armies-at-least', index: integer(value.index, 0, size - 1, 'condition index'),
        min: integer(value.min, 0, 1_000_000, 'condition minimum') };
    case 'general-alive':
    case 'general-eliminated':
      return { kind: value.kind, seat: integer(value.seat ?? testedSeat, 0, players - 1, 'condition seat') };
    case 'illegal-actions-zero': {
      const seat = integer(value.seat ?? testedSeat, 0, players - 1, 'condition seat');
      if (seat !== testedSeat) invalid('illegal-actions-zero applies to the tested seat');
      return { kind: value.kind, seat };
    }
    case 'reversal-with-progress':
      return { kind: value.kind, maxReversals: integer(value.maxReversals ?? 1, 0, 1000, 'maximum reversals') };
  }
}

/** Validates and freezes a scenario; hashes are computed over this normalized object. */
export function normalizeScenario(value) {
  object(value, 'scenario');
  if (value.version !== 1) invalid('scenario version must be 1');
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.id)) invalid('scenario id is invalid');
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 120) invalid('scenario title is invalid');
  const players = value.map?.generals?.length;
  if (!Number.isSafeInteger(players) || players < 2 || players > 32) invalid('scenario requires 2-32 generals');
  const map = normalizeMapSpec(value.map, players);
  if (map.mode !== 'standard') invalid('acceptance scenarios support standard mode only');
  const deadlineTurn = integer(value.deadlineTurn ?? 20, 1, MAX_DEADLINE_TURN, 'deadlineTurn');
  map.deadlineTurn = deadlineTurn;
  const testedSeat = integer(value.testedSeat ?? 0, 0, players - 1, 'testedSeat');
  if (!Array.isArray(value.opponents)) invalid('opponents must be an array');
  const seats = new Set();
  const opponents = value.opponents.map((entry) => {
    object(entry, 'opponent');
    const seat = integer(entry.seat, 0, players - 1, 'opponent seat');
    if (seat === testedSeat) invalid('the tested seat cannot be scripted');
    if (seats.has(seat)) invalid('opponent seats must be unique');
    seats.add(seat);
    if (!Array.isArray(entry.actions)) invalid('opponent actions must be an array');
    const turns = new Set();
    const actions = entry.actions.map((action) => normalizeAction(action, seat, { ...map, players }))
      .sort((left, right) => left.turn - right.turn);
    for (const action of actions) {
      if (turns.has(action.turn)) invalid('opponent actions repeat a turn');
      turns.add(action.turn);
    }
    return { seat, actions };
  });
  if (!Array.isArray(value.success) || !value.success.length) invalid('success conditions are required');
  const success = value.success.map((condition) => normalizeCondition(condition, { players, size: map.width * map.height, testedSeat }));
  const keys = new Set();
  for (const condition of success) {
    const key = conditionKey(condition);
    if (keys.has(key)) invalid(`duplicate success condition ${key}`);
    keys.add(key);
  }
  let watch = [];
  if (value.watch !== undefined) {
    if (!Array.isArray(value.watch)) invalid('watch must be an array');
    watch = value.watch.map((index) => integer(index, 0, map.width * map.height - 1, 'watch index'));
    if (new Set(watch).size !== watch.length) invalid('watch indices must be unique');
  }
  return { version: 1, id: value.id, title: value.title.trim(), testedSeat, deadlineTurn, map, opponents, success, ...(watch.length ? { watch } : {}) };
}

export { conditionKey };
export const scenarioHash = (scenario) => hashValue(normalizeScenario(scenario));
export const scriptHash = (scenario) => hashValue(normalizeScenario(scenario).opponents);

export function scenarioSummaries() {
  return fs.readdirSync(scenarioDir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const scenario = normalizeScenario(JSON.parse(fs.readFileSync(path.join(scenarioDir, name), 'utf8')));
    return { id: scenario.id, title: scenario.title, players: scenario.map.generals.length,
      testedSeat: scenario.testedSeat, deadlineTurn: scenario.deadlineTurn, hash: hashValue(scenario),
      file: path.join(scenarioDir, name) };
  });
}

export function loadScenario(value) {
  if (typeof value !== 'string' || !value) invalid('scenario must be a preset id or a JSON path');
  const file = value.endsWith('.json') || fs.existsSync(value) ? path.resolve(value) : path.join(scenarioDir, `${value}.json`);
  if (!fs.existsSync(file)) invalid(`unknown scenario ${value}`);
  return normalizeScenario(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function scenarioName(value) {
  return typeof value === 'string' ? value.replace(/\.json$/, '').split(/[\\/]/).pop() : 'scenario';
}
