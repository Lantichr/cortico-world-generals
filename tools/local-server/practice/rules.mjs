/** Mechanical rule calculations for the companion planning view. Server frames remain authoritative. */
export const RULE_COMPATIBILITY = 'local-rules/1';
export const hasSpecialRules = o => ['leapfrog', 'defection'].includes(o.mode) || (o.modifiers ?? []).some(id => id !== 1)
  || ['lookouts', 'observatories', 'swamps', 'deserts'].some(key => o[key]?.length);

export function ruleProduction(tile, start, end) {
  const even = Math.floor(end / 2) - Math.floor(start / 2);
  return (tile.desert ? 0 : Math.floor(end / 50) - Math.floor(start / 50))
    + (tile.city || tile.general ? even : 0) - (tile.swamp ? even : 0);
}

export function ruleKnownWall(observation, index) {
  return [-2, -5, -6].includes(observation.tiles[index].terrain)
    || [-2, -5, -6].includes(observation.history[index]?.terrain);
}

export function ruleTiles(o) {
  const cities = new Set(o.cities), generals = new Set(o.generals.filter(i => i >= 0));
  const swamps = new Set(o.swamps ?? []), deserts = new Set(o.deserts ?? []);
  return o.terrain.map((_, index) => ({ city: cities.has(index), general: generals.has(index),
    swamp: swamps.has(index), desert: deserts.has(index) }));
}

/** A confirmed new general position invalidates its former historical landmark. */
export function refreshGeneralHistory(history, generals) {
  for (const seen of history) if (seen?.general && seen.owner !== null
    && generals[seen.owner] >= 0 && generals[seen.owner] !== seen.index) seen.general = false;
}
