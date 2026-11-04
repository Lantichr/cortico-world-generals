/** Adapts the frozen standard Referee to the local server's room game. */

import { Referee as StandardReferee } from './referee/referee.mjs';
import { generateLocalMap, generateMultiMap } from './maps.mjs';
import { citiesDiff, frameFromObservation, isSafeInteger, mapDiff } from './protocol.mjs';
import { RulesEngine, VisionMap, replayForRules, modeModifiers, ruleModes, terrainKinds } from './rules-engine.mjs';
import { hasAllies, normalizeTeams, matchKind } from '../../src/teams.ts';

export class Referee extends StandardReferee {
  constructor(spec) {
    super(spec);
    this.specialRules = hasAllies(spec.teams) || spec.mode !== 'standard' && spec.mode !== undefined || terrainKinds.some(key => spec[key]?.length);
    if (this.specialRules) {
      const replay = replayForRules(spec);
      this.engine = new RulesEngine(replay, { createMap: () => new VisionMap(spec.width, spec.height, replay.teams, replay.modifiers) });
      this.engine.turn = 1;
      this.engine.onReplaySystemMessage = (_text, event) => {
        const entry = { turn: this.turn, ...event }; this.events.push(entry);
        if (event?.type === 'capture') this.deaths.push(entry);
      };
    }
    for (const tile of spec.initialTiles ?? []) {
      this.engine.map.setTile(tile.index, tile.owner);
      this.engine.map.setArmy(tile.index, tile.armies);
    }
    this.engine.recalculateScores();
  }
  get winningTeam() {
    if (!hasAllies(this.spec.teams)) return null;
    const alive = this.alive.flatMap((live, i) => live ? [i] : []);
    return alive.length && new Set(alive.map(i => this.spec.teams[i])).size === 1 ? this.spec.teams[alive[0]] : null;
  }
  get winner() {
    if (!hasAllies(this.spec.teams)) return super.winner;
    return this.winningTeam === null ? null : this.alive.findIndex((live, i) => live && this.spec.teams[i] === this.winningTeam);
  }
  get winners() {
    if (!hasAllies(this.spec.teams)) return this.winner === null ? [] : [this.winner];
    return this.winningTeam === null ? [] : this.spec.teams.flatMap((team, i) => team === this.winningTeam ? [i] : []);
  }
  observe(player) {
    if (!this.specialRules) return super.observe(player);
    const e = this.engine, size = this.width * this.height;
    const visibility = e.map.computeVisibility([], e.cities, e.generals, e.turn);
    const visible = index => !!(visibility[index] & (1 << player));
    const serialized = e.map.serialized(player, e.cities, visibility, this.width, this.height, Array.from({ length: size }, (_, i) => i));
    return { width: this.width, height: this.height, playerIndex: player, playerCount: this.playerCount, turn: this.turn,
      armies: Array.from(serialized.slice(2, 2 + size)), terrain: Array.from(serialized.slice(2 + size, 2 + 2 * size)),
      cities: Array.from(e.cities).filter(visible), generals: Array.from(e.generals, i => i >= 0 && visible(i) ? i : -1),
      scores: Array.from(e.leaderboardScores, s => ({ i: s.i, total: s.total, tiles: s.tiles, dead: !!s.dead })),
      teams: this.spec.teams ?? Array.from({ length: this.playerCount }, (_, i) => i), modifiers: modeModifiers(this.spec.mode ?? 'standard'),
      ...Object.fromEntries(terrainKinds.map(key => [key, [...(this.spec[key] ?? [])]])) };
  }
}

export const MIN_PLAYERS = 2;
// The official engine packs visibility and team membership into 1 << playerIndex; index 32 wraps.
export const MAX_ENGINE_PLAYERS = 32;

/** Pure game-type classifier: any safe integer >= 2; no engine/platform cap. */
export function matchKindForPlayers(players) {
  if (!Number.isSafeInteger(players) || players < MIN_PLAYERS)
    throw new Error('players must be a safe integer >= 2');
  return players === 2 ? 'duel' : 'ffa';
}
export function matchKindForFormat(format, players) {
  const kind = matchKindForPlayers(players);
  if (format !== kind) throw new Error(`format ${format} does not match ${kind}`);
  return kind;
}
export function assertEnginePlayers(players) {
  if (!Number.isSafeInteger(players) || players < MIN_PLAYERS || players > MAX_ENGINE_PLAYERS)
    throw new Error(`engine supports ${MIN_PLAYERS}-${MAX_ENGINE_PLAYERS} seats (1 << playerIndex is 32-bit)`);
  return players;
}

export function mapSizeForPlayers(players) {
  if (players === 2) return 15;
  if (players === 4) return 17;
  return Math.min(64, Math.max(15, 2 * players + 7));
}

/** Deterministic paired or multi-seat layouts; 2/4 maps keep the frozen benchmark generator. */
export function defaultMapFactory({ seed, players = 2, width = mapSizeForPlayers(players), height = mapSizeForPlayers(players), mode = 'standard', terrain = [] }) {
  if (players === 2 || players === 4) return generateLocalMap(seed, width, height, players, mode, terrain);
  return generateMultiMap(seed, width, height, players, mode, terrain);
}

function validIndex(value, size) {
  return isSafeInteger(value, 0, size - 1);
}

/** Rejects a malformed injected map before it reaches the referee. */
export function normalizeMapSpec(value, players) {
  assertEnginePlayers(players);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('map factory must return an object');
  const width = value.width, height = value.height;
  if (!isSafeInteger(width, 2, 64) || !isSafeInteger(height, 2, 64)) throw new Error('map width and height must be integers from 2 to 64');
  const size = width * height;
  const mode = value.mode ?? 'standard';
  if (!ruleModes.includes(mode)) throw new Error('unsupported rule mode');
  const teams = normalizeTeams(value.teams, players);
  for (const key of ['modifiers', 'tunnels', 'strongholds', 'lights'])
    if (value[key] != null) throw new Error(`unsupported map field ${key}`);
  if (size > 4096) throw new Error('map is too large');
  if (!Array.isArray(value.generals) || value.generals.length !== players) throw new Error('map must contain one general per player');
  const generals = value.generals.map((index) => {
    if (!validIndex(index, size)) throw new Error('general is outside the map');
    return index;
  });
  if (new Set(generals).size !== generals.length) throw new Error('generals must occupy distinct tiles');
  const mountains = (value.mountains ?? []).map((index) => {
    if (!validIndex(index, size)) throw new Error('mountain is outside the map');
    return index;
  });
  const cities = (value.cities ?? []).map((city) => {
    if (!city || typeof city !== 'object' || !validIndex(city.index, size) || !isSafeInteger(city.armies, mode === 'city-state' ? -1 : 0, 10_000)) {
      throw new Error('city is invalid');
    }
    return { index: city.index, armies: city.armies };
  });
  if (new Set(cities.map((city) => city.index)).size !== cities.length) throw new Error('cities must occupy distinct tiles');
  const special = Object.fromEntries(terrainKinds.map(key => {
    const indices = value[key] ?? [];
    if (!Array.isArray(indices) || indices.some(i => !validIndex(i, size)) || new Set(indices).size !== indices.length)
      throw new Error(`invalid ${key}`);
    return [key, [...indices]];
  }));
  if (mode !== 'standard' && terrainKinds.some(key => special[key].length)) throw new Error('rule modifiers cannot combine with special terrain');
  const objects = [...generals, ...mountains, ...cities.map(c => c.index), ...special.lookouts, ...special.observatories];
  if (new Set(objects).size !== objects.length) throw new Error('map objects overlap');
  const ground = [...special.swamps, ...special.deserts];
  if (new Set(ground).size !== ground.length || ground.some(i => mountains.includes(i) || special.lookouts.includes(i) || special.observatories.includes(i)))
    throw new Error('ground terrain overlaps');
  const initialTiles = (value.initialTiles ?? []).map((tile) => {
    if (!tile || !validIndex(tile.index, size) || !isSafeInteger(tile.owner, 0, players - 1)
      || !isSafeInteger(tile.armies, 0, 1_000_000) || mountains.includes(tile.index)
      || special.lookouts.includes(tile.index) || special.observatories.includes(tile.index)) throw new Error('invalid initial tile');
    const generalOwner = generals.indexOf(tile.index);
    if (generalOwner >= 0 && tile.owner !== generalOwner) throw new Error('initial general ownership cannot change');
    return { index: tile.index, owner: tile.owner, armies: tile.armies };
  });
  if (new Set(initialTiles.map((tile) => tile.index)).size !== initialTiles.length) throw new Error('initial tiles must be distinct');
  return {
    id: typeof value.id === 'string' ? value.id : `local-${players}p-${width}x${height}`,
    width, height, generals, mountains, cities, mode, ...(hasAllies(teams) ? { teams } : {}), ...(initialTiles.length ? { initialTiles } : {}),
    ...Object.fromEntries(terrainKinds.filter(key => special[key].length).map(key => [key, special[key]])),
  };
}

export function createMapSpec(mapFactory, { seed, players, width = mapSizeForPlayers(players), height = mapSizeForPlayers(players), mode = 'standard', terrain = [], teams }) {
  return normalizeMapSpec({ ...mapFactory({ seed, players, width, height, size: width, mode, terrain }), ...(teams ? { teams } : {}) }, players);
}

export function buildGameStart({ playerIndex, players, mapSpec, replayId, tickMs, maxPlayers, matchKind = null, reconnectGraceMs = null, scenario = null }) {
  const width = mapSpec.width, height = mapSpec.height;
  return {
    playerIndex,
    game_type: 'custom',
    replay_id: replayId,
    usernames: players.map((player) => player.username),
    playerColors: players.map((_, index) => index),
    teams: mapSpec.teams ?? players.map((_, index) => index),
    width,
    height,
    turn: 1,
    ...Object.fromEntries(terrainKinds.map(key => [key, [...(mapSpec[key] ?? [])]])),
    options: {
      map: null,
      width,
      height,
      game_speed: tickMs / 1000,
      modifiers: modeModifiers(mapSpec.mode),
      matchKind: matchKind ?? (hasAllies(mapSpec.teams) ? 'team' : matchKindForPlayers(maxPlayers)),
      mountain_density: 0.3,
      public: false,
      players: maxPlayers,
      tickMs,
      ...(reconnectGraceMs === null ? {} : { reconnectGraceMs }),
      localScenario: scenario,
    },
  };
}

export function buildGameUpdate(referee, playerIndex, attackIndex) {
  const observation = referee.observe(playerIndex);
  return {
    turn: observation.turn,
    map_diff: mapDiff(observation),
    cities_diff: citiesDiff(observation.cities),
    generals: observation.generals,
    scores: observation.scores.map((score) => ({ ...score })),
    matchKind: matchKind(referee.playerCount, referee.spec.teams),
    attackIndex,
    ...Object.fromEntries(['swamps', 'deserts', 'lookouts', 'observatories', 'modifiers']
      .filter(key => observation[key] !== undefined).map(key => [key, [...observation[key]]])),
  };
}

export function buildFrame(referee, playerIndex, attackIndex) {
  return frameFromObservation(referee.observe(playerIndex), attackIndex);
}
